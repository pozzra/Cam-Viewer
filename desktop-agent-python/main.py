"""Remote D2D Python Desktop Agent Entrypoint & Control Window.

Provides:
- Background asyncio runtime coordinating SignalingClient + WebRTCPeerManager.
- Lightweight `tkinter` GUI (plus optional `pystray` tray integration) showing:
    * Persistent Device ID, platform, and signaling connection state
    * 6-digit pairing code + QR code image for mobile pairing
    * Connect-by-code / online peer list (supports PC-to-PC and PC-to-Phone)
    * Explicit incoming session consent prompt (requester info & requested capabilities)
    * Live capability toggles (`allow_screen_view`, `allow_remote_input`,
      `allow_file_transfer`, `allow_clipboard_sync`)
    * Display selector and active WebRTC ICE path indicator (`host`, `srflx`, `relay`)
    * PC-to-Phone companion actions (push file, push clipboard, open URL on mobile)
    * Startup OS permission diagnostics for macOS, Windows, and Linux
"""

from __future__ import annotations

import argparse
import asyncio
import io
import logging
import threading
import tkinter as tk
import uuid
from pathlib import Path
from tkinter import filedialog, messagebox, simpledialog, ttk
from typing import Any, Dict, List, Optional

from PIL import Image, ImageDraw, ImageTk

try:
    import qrcode
except ImportError:  # pragma: no cover
    qrcode = None

try:
    import pystray
except Exception:  # pragma: no cover
    pystray = None

from file_clipboard import TransferProgress
from input_controller import InputController, check_input_permission
from screen_capture import ScreenCaptureEngine, check_screen_capture_permission
from signaling import (
    DeviceIdentity,
    SignalingClient,
    derive_http_base_url,
    load_or_create_identity,
    save_identity,
)
from webrtc_peer import WebRTCPeerManager

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("remote_d2d.main")


class AgentRuntime:
    """Bridges the background `asyncio` networking loop with the UI callbacks."""

    def __init__(self, identity: DeviceIdentity, verify_tls: bool = True) -> None:
        """Create signaling, screen capture, input, and WebRTC managers."""
        self.identity = identity
        self.verify_tls = verify_tls
        self.loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._run_loop, daemon=True, name="agent-asyncio")

        self.screen_engine = ScreenCaptureEngine()
        self.input_controller = InputController()
        self.peers: List[Dict[str, Any]] = []

        # UI hooks assigned by DesktopAgentGUI when GUI mode is active.
        self.ui_dispatch: Optional[Any] = None
        self.on_status_ui: Optional[Any] = None
        self.on_peers_ui: Optional[Any] = None
        self.on_pairing_code_ui: Optional[Any] = None
        self.on_pair_request_ui: Optional[Any] = None
        self.on_ice_path_ui: Optional[Any] = None
        self.on_session_ui: Optional[Any] = None
        self.on_log_ui: Optional[Any] = None

        self.signaling = SignalingClient(
            identity=self.identity,
            on_message=self._on_signaling_message,
            on_connection_change=self._on_signaling_connection_change,
            verify_tls=self.verify_tls,
        )
        self.peer = WebRTCPeerManager(
            identity=self.identity,
            signaling=self.signaling,
            screen_engine=self.screen_engine,
            input_controller=self.input_controller,
            on_ice_path_change=self._on_ice_path_change,
            on_session_state_change=self._on_session_state_change,
            on_transfer_progress=self._on_transfer_progress,
            on_remote_event=self._on_remote_event,
            verify_tls=self.verify_tls,
        )

    def start(self) -> None:
        """Start the dedicated asyncio worker thread and begin connecting to signaling."""
        self._thread.start()
        self.submit(self._async_start())

    def stop(self) -> None:
        """Gracefully close active WebRTC and signaling sessions and stop the loop."""
        if self.loop.is_running():
            fut = asyncio.run_coroutine_threadsafe(self._async_stop(), self.loop)
            try:
                fut.result(timeout=5)
            except Exception:
                pass
            self.loop.call_soon_threadsafe(self.loop.stop)
        if self._thread.is_alive():
            self._thread.join(timeout=3)

    def submit(self, coro: Any) -> Any:
        """Schedule an async coroutine on the background event loop from any thread."""
        return asyncio.run_coroutine_threadsafe(coro, self.loop)

    def _run_loop(self) -> None:
        """Entry point for the background asyncio event loop thread."""
        asyncio.set_event_loop(self.loop)
        self.loop.run_forever()

    async def _async_start(self) -> None:
        """Start signaling reconnection loop."""
        self.signaling.start()

    async def _async_stop(self) -> None:
        """Tear down WebRTC session and signaling socket."""
        await self.peer.close_session(notify_peer=True)
        await self.signaling.stop()

    async def _on_signaling_connection_change(self, connected: bool, detail: str) -> None:
        """Forward signaling status updates to the GUI."""
        self._call_ui(self.on_status_ui, connected, detail)
        self._log(detail)

    async def _on_signaling_message(self, msg: Dict[str, Any]) -> None:
        """Dispatch incoming signaling messages from the WebSocket server."""
        msg_type = str(msg.get("type", ""))
        from_id = str(msg.get("fromDeviceId", ""))
        session_id = str(msg.get("sessionId", ""))
        payload = msg.get("payload", {}) or {}

        if msg_type == "registered":
            self.peers = list(payload.get("peers", []))
            self._call_ui(self.on_peers_ui, self.peers)
            await self.signaling.request_pairing_code()
            return

        if msg_type == "peers-update":
            self.peers = list(payload.get("peers", []))
            self._call_ui(self.on_peers_ui, self.peers)
            return

        if msg_type == "pair-code-created":
            self._call_ui(
                self.on_pairing_code_ui,
                str(payload.get("code", "")),
                str(payload.get("qrPayload", "")),
                int(payload.get("expiresAt", 0)),
            )
            return

        if msg_type == "pair-request":
            requester = payload.get("requester", {}) or {
                "deviceId": from_id,
                "deviceName": from_id,
                "platform": "unknown",
            }
            requested_caps = payload.get("requestedCapabilities", [])
            self._call_ui(self.on_pair_request_ui, session_id, requester, requested_caps)
            return

        if msg_type == "pair-approve":
            self._log(f"Peer {from_id} approved session {session_id}. Establishing WebRTC...")
            await self.peer.start_session_as_offerer(session_id, from_id)
            return

        if msg_type == "pair-reject":
            reason = payload.get("reason", "Rejected")
            self._log(f"Pair request rejected by {from_id}: {reason}")
            self._call_ui(self.on_session_ui, "rejected", f"Rejected: {reason}")
            return

        if msg_type == "sdp-offer":
            await self.peer.handle_sdp_offer(session_id, from_id, payload)
            return

        if msg_type == "sdp-answer":
            await self.peer.handle_sdp_answer(payload)
            return

        if msg_type == "ice-candidate":
            await self.peer.handle_ice_candidate(payload)
            return

        if msg_type == "session-end":
            self._log(f"Session {session_id} ended by remote peer {from_id}")
            await self.peer.close_session(notify_peer=False)
            return

        if msg_type == "error":
            err_msg = f"Signaling error [{payload.get('code')}]: {payload.get('message')}"
            self._log(err_msg)

    def _on_ice_path_change(self, path: str) -> None:
        """Relay active ICE candidate type (`host`, `srflx`, `relay`) to UI."""
        self._call_ui(self.on_ice_path_ui, path)
        self._log(f"Active ICE path: {path}")

    def _on_session_state_change(self, state: str, detail: str) -> None:
        """Relay WebRTC session lifecycle changes to UI."""
        self._call_ui(self.on_session_ui, state, detail)
        self._log(f"Session [{state}]: {detail}")

    def _on_transfer_progress(self, progress: TransferProgress) -> None:
        """Log completed or failed chunked file transfers."""
        if progress.status in {"completed", "error", "cancelled"}:
            speed_kb = progress.bytes_per_sec / 1024.0
            self._log(
                f"File {progress.direction} {progress.status}: {progress.file_name} "
                f"({progress.percent:.0f}% @ {speed_kb:.1f} KB/s) {progress.detail}"
            )

    def _on_remote_event(self, kind: str, data: Dict[str, Any]) -> None:
        """Handle incoming clipboard or companion notifications for UI logging."""
        if kind == "clipboard":
            self._log(f"Synced clipboard from peer ({len(data.get('text', ''))} chars)")
        elif kind == "companion-action":
            self._log(f"Companion action received: {data}")

    def _log(self, text: str) -> None:
        """Emit a log line to logger and GUI activity feed."""
        logger.info(text)
        self._call_ui(self.on_log_ui, text)

    def _call_ui(self, fn: Any, *args: Any) -> None:
        """Marshal UI callbacks safely onto the tkinter main thread if GUI is active."""
        if fn and self.ui_dispatch:
            self.ui_dispatch(lambda: fn(*args))


class DesktopAgentGUI:
    """Lightweight tkinter + optional system-tray control window for Remote D2D."""

    def __init__(self, runtime: AgentRuntime) -> None:
        """Construct the tkinter dashboard and attach runtime callbacks."""
        self.runtime = runtime
        self.root = tk.Tk()
        self.root.title(f"Remote D2D Agent — {runtime.identity.device_name}")
        self.root.geometry("860x720")
        self.root.minsize(780, 660)

        self._qr_photo: Optional[ImageTk.PhotoImage] = None
        self._tray_icon: Any = None

        # Wire UI thread dispatcher into runtime.
        self.runtime.ui_dispatch = lambda cb: self.root.after(0, cb)
        self.runtime.on_status_ui = self._update_signaling_status
        self.runtime.on_peers_ui = self._update_peers_list
        self.runtime.on_pairing_code_ui = self._update_pairing_code
        self.runtime.on_pair_request_ui = self._prompt_incoming_pair
        self.runtime.on_ice_path_ui = self._update_ice_path
        self.runtime.on_session_ui = self._update_session_status
        self.runtime.on_log_ui = self._append_log

        self._build_ui()
        self._run_startup_permission_checks()
        self.root.protocol("WM_DELETE_WINDOW", self._on_close_window)
        self._init_tray_icon()

    def run(self) -> None:
        """Start the asyncio runtime and enter the tkinter main loop."""
        self.runtime.start()
        self.root.mainloop()

    def _build_ui(self) -> None:
        """Lay out device info, pairing card, capability switches, session controls, and log."""
        main = ttk.Frame(self.root, padding=12)
        main.pack(fill=tk.BOTH, expand=True)

        # --- Top: Server & Identity ---
        top_frame = ttk.LabelFrame(main, text="Device Identity & Signaling", padding=10)
        top_frame.pack(fill=tk.X, pady=(0, 8))

        ttk.Label(
            top_frame,
            text=f"Device ID: {self.runtime.identity.device_id}  |  Platform: {self.runtime.identity.platform}",
            font=("TkDefaultFont", 9, "bold"),
        ).grid(row=0, column=0, columnspan=4, sticky="w", pady=(0, 6))

        ttk.Label(top_frame, text="Signaling URL:").grid(row=1, column=0, sticky="w")
        self.ws_url_var = tk.StringVar(value=self.runtime.identity.signaling_ws_url)
        ttk.Entry(top_frame, textvariable=self.ws_url_var, width=42).grid(row=1, column=1, padx=6, sticky="ew")

        ttk.Label(top_frame, text="Device Name:").grid(row=1, column=2, sticky="w")
        self.name_var = tk.StringVar(value=self.runtime.identity.device_name)
        ttk.Entry(top_frame, textvariable=self.name_var, width=20).grid(row=1, column=3, padx=6, sticky="ew")

        ttk.Button(top_frame, text="Save & Reconnect", command=self._save_and_reconnect).grid(row=1, column=4, padx=4)

        self.status_label = ttk.Label(top_frame, text="Signaling: Connecting...", foreground="#b45309")
        self.status_label.grid(row=2, column=0, columnspan=3, sticky="w", pady=(6, 0))

        self.ice_label = ttk.Label(top_frame, text="ICE Path: disconnected", font=("TkDefaultFont", 9, "bold"))
        self.ice_label.grid(row=2, column=3, columnspan=2, sticky="e", pady=(6, 0))
        top_frame.columnconfigure(1, weight=1)

        # --- Middle Row: Pairing Code/QR + Capabilities ---
        mid_frame = ttk.Frame(main)
        mid_frame.pack(fill=tk.X, pady=(0, 8))

        pair_box = ttk.LabelFrame(mid_frame, text="One-Time Pairing (6-Digit & QR)", padding=10)
        pair_box.pack(side=tk.LEFT, fill=tk.BOTH, expand=True, padx=(0, 6))

        self.code_label = ttk.Label(pair_box, text="------", font=("Consolas", 24, "bold"))
        self.code_label.pack(pady=(0, 4))
        self.qr_canvas = tk.Label(pair_box, text="QR waiting for server...")
        self.qr_canvas.pack(pady=4)
        ttk.Button(pair_box, text="Regenerate Code", command=self._regenerate_code).pack(pady=(4, 0))

        right_col = ttk.Frame(mid_frame)
        right_col.pack(side=tk.LEFT, fill=tk.BOTH, expand=True)

        cap_box = ttk.LabelFrame(right_col, text="Live Host Capabilities (Enforced Real-Time)", padding=10)
        cap_box.pack(fill=tk.X, pady=(0, 8))

        caps = self.runtime.identity.capabilities
        self.cap_screen_var = tk.BooleanVar(value=caps.allow_screen_view)
        self.cap_input_var = tk.BooleanVar(value=caps.allow_remote_input)
        self.cap_file_var = tk.BooleanVar(value=caps.allow_file_transfer)
        self.cap_clip_var = tk.BooleanVar(value=caps.allow_clipboard_sync)

        ttk.Checkbutton(cap_box, text="allow_screen_view (Stream screen)", variable=self.cap_screen_var, command=self._on_capability_toggle).pack(anchor="w")
        ttk.Checkbutton(cap_box, text="allow_remote_input (Mouse & Keyboard)", variable=self.cap_input_var, command=self._on_capability_toggle).pack(anchor="w")
        ttk.Checkbutton(cap_box, text="allow_file_transfer (32 KB Chunked Files)", variable=self.cap_file_var, command=self._on_capability_toggle).pack(anchor="w")
        ttk.Checkbutton(cap_box, text="allow_clipboard_sync (Shared Text Clipboard)", variable=self.cap_clip_var, command=self._on_capability_toggle).pack(anchor="w")

        connect_box = ttk.LabelFrame(right_col, text="Connect to Remote Peer (PC or Phone)", padding=10)
        connect_box.pack(fill=tk.BOTH, expand=True)

        code_row = ttk.Frame(connect_box)
        code_row.pack(fill=tk.X, pady=(0, 6))
        ttk.Label(code_row, text="6-Digit Code:").pack(side=tk.LEFT)
        self.remote_code_var = tk.StringVar()
        ttk.Entry(code_row, textvariable=self.remote_code_var, width=10).pack(side=tk.LEFT, padx=6)
        ttk.Button(code_row, text="Pair by Code", command=self._pair_by_code).pack(side=tk.LEFT)

        self.peers_listbox = tk.Listbox(connect_box, height=4)
        self.peers_listbox.pack(fill=tk.BOTH, expand=True, pady=(0, 6))
        btn_row = ttk.Frame(connect_box)
        btn_row.pack(fill=tk.X)
        ttk.Button(btn_row, text="Connect Selected Peer", command=self._pair_selected_peer).pack(side=tk.LEFT)
        ttk.Button(btn_row, text="End Session", command=self._end_session).pack(side=tk.RIGHT)

        # --- Session, Display & PC-to-Phone Actions ---
        ctrl_box = ttk.LabelFrame(main, text="Active Session, Display & PC-to-Phone Actions", padding=10)
        ctrl_box.pack(fill=tk.X, pady=(0, 8))

        self.session_label = ttk.Label(ctrl_box, text="Session: idle")
        self.session_label.pack(anchor="w", pady=(0, 6))

        action_row = ttk.Frame(ctrl_box)
        action_row.pack(fill=tk.X)

        ttk.Label(action_row, text="Display:").pack(side=tk.LEFT)
        displays = self.runtime.screen_engine.list_displays()
        self.display_var = tk.StringVar(value=displays[0].name if displays else "Display 1")
        display_names = [d.name for d in displays] or ["Display 1"]
        self.display_combo = ttk.Combobox(action_row, textvariable=self.display_var, values=display_names, state="readonly", width=22)
        self.display_combo.pack(side=tk.LEFT, padx=6)
        self.display_combo.bind("<<ComboboxSelected>>", self._on_display_selected)

        ttk.Button(action_row, text="Push File", command=self._push_file).pack(side=tk.LEFT, padx=4)
        ttk.Button(action_row, text="Push URL to Phone", command=self._push_url_to_phone).pack(side=tk.LEFT, padx=4)
        ttk.Button(action_row, text="Send Notification to Phone", command=self._push_notice_to_phone).pack(side=tk.LEFT, padx=4)

        # --- Permissions & Log ---
        self.perm_label = ttk.Label(main, text="", foreground="#1d4ed8", wraplength=820, justify="left")
        self.perm_label.pack(fill=tk.X, pady=(0, 6))

        log_box = ttk.LabelFrame(main, text="Activity Log", padding=6)
        log_box.pack(fill=tk.BOTH, expand=True)
        self.log_text = tk.Text(log_box, height=7, state="disabled", wrap="word")
        self.log_text.pack(fill=tk.BOTH, expand=True)

    def _run_startup_permission_checks(self) -> None:
        """Inspect OS screen capture & accessibility permissions and render guidance."""
        screen_perm = check_screen_capture_permission()
        input_perm = check_input_permission()
        notes = []
        if not screen_perm.granted:
            notes.append(f"[WARN] {screen_perm.instructions}")
        else:
            notes.append(f"[OK] {screen_perm.instructions}")

        if not input_perm.granted:
            notes.append(f"[WARN] {input_perm.instructions}")
        else:
            notes.append(f"[OK] {input_perm.instructions}")

        self.perm_label.config(text="\n".join(notes))

    def _init_tray_icon(self) -> None:
        """Create an optional system-tray icon when `pystray` is available."""
        if pystray is None:
            return
        try:
            img = Image.new("RGB", (64, 64), color="#0f172a")
            draw = ImageDraw.Draw(img)
            draw.rectangle((14, 14, 50, 50), outline="#38bdf8", width=4)
            menu = pystray.Menu(
                pystray.MenuItem("Show Window", lambda: self.root.after(0, self.root.deiconify)),
                pystray.MenuItem("Quit Agent", lambda: self.root.after(0, self._quit_completely)),
            )
            self._tray_icon = pystray.Icon("remote_d2d", img, "Remote D2D Agent", menu)
            threading.Thread(target=self._tray_icon.run, daemon=True).start()
        except Exception as exc:
            logger.debug("Tray icon disabled: %s", exc)

    def _on_close_window(self) -> None:
        """Quit cleanly on window close."""
        self._quit_completely()

    def _quit_completely(self) -> None:
        """Stop tray icon, runtime, and exit tkinter mainloop."""
        if self._tray_icon:
            try:
                self._tray_icon.stop()
            except Exception:
                pass
        self.runtime.stop()
        self.root.destroy()

    def _save_and_reconnect(self) -> None:
        """Save signaling URL & device name and restart WebSocket connection."""
        ws_url = self.ws_url_var.get().strip()
        self.runtime.identity.signaling_ws_url = ws_url
        self.runtime.identity.signaling_http_url = derive_http_base_url(ws_url)
        self.runtime.identity.device_name = self.name_var.get().strip() or self.runtime.identity.device_name
        save_identity(self.runtime.identity)

        async def _reconnect() -> None:
            await self.runtime.signaling.stop()
            self.runtime.signaling.start()

        self.runtime.submit(_reconnect())

    def _regenerate_code(self) -> None:
        """Request a fresh 6-digit pairing code from the signaling server."""
        self.runtime.submit(self.runtime.signaling.request_pairing_code())

    def _on_capability_toggle(self) -> None:
        """Persist live capability switch updates and push to signaling server."""
        caps = self.runtime.identity.capabilities
        caps.allow_screen_view = bool(self.cap_screen_var.get())
        caps.allow_remote_input = bool(self.cap_input_var.get())
        caps.allow_file_transfer = bool(self.cap_file_var.get())
        caps.allow_clipboard_sync = bool(self.cap_clip_var.get())
        save_identity(self.runtime.identity)
        self.runtime.submit(self.runtime.signaling.sync_capabilities())

    def _pair_by_code(self) -> None:
        """Initiate pairing using a remote device's 6-digit pairing code."""
        code = self.remote_code_var.get().strip()
        if len(code) != 6 or not code.isdigit():
            messagebox.showwarning("Invalid Code", "Enter a valid 6-digit numeric pairing code.")
            return
        session_id = str(uuid.uuid4())
        self.runtime.submit(self.runtime.signaling.send_pair_request(session_id=session_id, pairing_code=code))

    def _pair_selected_peer(self) -> None:
        """Initiate pairing with the peer selected in the online peers listbox."""
        sel = self.peers_listbox.curselection()
        if not sel:
            messagebox.showinfo("Select Peer", "Select an online device first.")
            return
        peer = self.runtime.peers[sel[0]]
        session_id = str(uuid.uuid4())
        self.runtime.submit(
            self.runtime.signaling.send_pair_request(session_id=session_id, to_device_id=peer["deviceId"])
        )

    def _end_session(self) -> None:
        """Terminate the active WebRTC session."""
        self.runtime.submit(self.runtime.peer.close_session(notify_peer=True))

    def _on_display_selected(self, _event: Any) -> None:
        """Switch active capture monitor."""
        idx = self.display_combo.current() + 1
        self.runtime.screen_engine.set_display(idx)
        self._append_log(f"Switched capture to Display {idx}")

    def _push_file(self) -> None:
        """Choose a local file and stream it to the connected peer over `file-transfer`."""
        chosen = filedialog.askopenfilename(title="Select file to send to paired device")
        if not chosen:
            return
        self.runtime.submit(self.runtime.peer.send_file(Path(chosen)))

    def _push_url_to_phone(self) -> None:
        """Trigger companion URL open on a paired mobile device (PC-to-Phone)."""
        url = simpledialog.askstring("Open URL on Mobile", "Enter HTTPS URL to send to paired phone:")
        if url:
            self.runtime.submit(self.runtime.peer.send_pc_to_phone_action("open-url", {"url": url}))

    def _push_notice_to_phone(self) -> None:
        """Send a companion alert/message trigger to a paired mobile device."""
        msg = simpledialog.askstring("Send Companion Notice", "Message to display on paired phone:")
        if msg:
            self.runtime.submit(
                self.runtime.peer.send_pc_to_phone_action("notification", {"title": "From Desktop", "body": msg})
            )

    def _update_signaling_status(self, connected: bool, detail: str) -> None:
        """Update signaling connection status badge."""
        color = "#15803d" if connected else "#b91c1c"
        self.status_label.config(text=f"Signaling: {detail}", foreground=color)

    def _update_peers_list(self, peers: List[Dict[str, Any]]) -> None:
        """Refresh the online peer directory listbox."""
        self.peers_listbox.delete(0, tk.END)
        for p in peers:
            self.peers_listbox.insert(tk.END, f"{p.get('deviceName')} ({p.get('platform')}) — {p.get('deviceId')}")

    def _update_pairing_code(self, code: str, qr_payload: str, _expires_at: int) -> None:
        """Display the 6-digit pairing code and render its QR code image."""
        self.code_label.config(text=code)
        if qrcode is not None and qr_payload:
            qr_img = qrcode.make(qr_payload).resize((140, 140))
            self._qr_photo = ImageTk.PhotoImage(qr_img)
            self.qr_canvas.config(image=self._qr_photo, text="")
        else:
            self.qr_canvas.config(text=f"QR payload ready for {code}")

    def _prompt_incoming_pair(self, session_id: str, requester: Dict[str, Any], requested_caps: List[str]) -> None:
        """Require explicit host user approval before starting any remote session."""
        caps_str = ", ".join(requested_caps) if requested_caps else "default capabilities"
        approved = messagebox.askyesno(
            "Incoming Remote Session Request",
            f"Device: {requester.get('deviceName')} ({requester.get('platform')})\n"
            f"Device ID: {requester.get('deviceId')}\n"
            f"Requested: {caps_str}\n\n"
            f"Approve remote connection?",
        )
        self.runtime.submit(
            self.runtime.signaling.send_pair_decision(
                to_device_id=str(requester.get("deviceId")),
                session_id=session_id,
                approved=approved,
            )
        )

    def _update_ice_path(self, path: str) -> None:
        """Display active WebRTC ICE path (`host`, `srflx`, `relay`)."""
        color = "#15803d" if path in {"host", "srflx"} else "#1d4ed8" if path == "relay" else "#64748b"
        self.ice_label.config(text=f"ICE Path: {path}", foreground=color)

    def _update_session_status(self, state: str, detail: str) -> None:
        """Update active session summary label."""
        self.session_label.config(text=f"Session [{state}]: {detail}")

    def _append_log(self, text: str) -> None:
        """Append a timestamp-free status line to the scrollable activity log."""
        self.log_text.config(state="normal")
        self.log_text.insert(tk.END, text + "\n")
        self.log_text.see(tk.END)
        self.log_text.config(state="disabled")


def parse_args() -> argparse.Namespace:
    """Parse optional CLI overrides for signaling URL, headless mode, and TLS verification."""
    parser = argparse.ArgumentParser(description="Remote D2D Python Desktop Agent")
    parser.add_argument("--ws-url", help="Override signaling WebSocket URL (ws:// or wss://)")
    parser.add_argument("--insecure", action="store_true", help="Disable TLS verification for self-signed dev certs")
    parser.add_argument("--headless", action="store_true", help="Run without tkinter GUI (auto-prints pairing code)")
    return parser.parse_args()


def main() -> None:
    """Bootstrap identity, apply CLI overrides, and start GUI or headless agent."""
    args = parse_args()
    identity = load_or_create_identity()
    if args.ws_url:
        identity.signaling_ws_url = args.ws_url
        identity.signaling_http_url = derive_http_base_url(args.ws_url)
        save_identity(identity)

    verify_tls = not args.insecure
    runtime = AgentRuntime(identity=identity, verify_tls=verify_tls)

    if args.headless:
        runtime.start()
        try:
            threading.Event().wait()
        except KeyboardInterrupt:
            runtime.stop()
    else:
        gui = DesktopAgentGUI(runtime)
        gui.run()


if __name__ == "__main__":
    main()
