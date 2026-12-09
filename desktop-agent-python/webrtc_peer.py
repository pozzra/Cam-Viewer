"""WebRTC peer connection manager, 3 dedicated DataChannels, and ICE path reporting.

Bridges `aiortc` (`RTCPeerConnection` + `RTCDataChannel`) with:
- Dynamic STUN + time-limited HMAC-SHA1 TURN credentials from `/api/turn-credentials`
- Three dedicated channels:
    1. `control-reliable` (`ordered=True`): JSON RPC commands, display selection,
       file metadata, clipboard sync, capability notices, PC-to-Phone companion triggers.
    2. `input-realtime` (`ordered=False, maxRetransmits=0`): low-latency mouse/keyboard events.
    3. `file-transfer` (`ordered=True`): 32 KB binary chunk streaming with backpressure.
- Live ICE candidate pair inspection (`host`, `srflx`, `relay`) via `getStats()`.

Bridge / fallback note:
  If `aiortc` + `av` video codecs cannot be negotiated on a restricted host,
  `ScreenCaptureEngine.capture_jpeg_bytes()` can be transmitted as base64/binary
  frames over `control-reliable` as a low-FPS compatibility fallback.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Callable, Dict, Optional

from aiortc import RTCConfiguration, RTCIceCandidate, RTCIceServer, RTCPeerConnection, RTCSessionDescription
from aiortc.sdp import candidate_from_sdp

from file_clipboard import ClipboardSyncManager, FileTransferManager
from input_controller import InputController
from screen_capture import ScreenCaptureEngine, ScreenVideoTrack
from signaling import DeviceIdentity, SignalingClient, derive_http_base_url, fetch_turn_credentials

logger = logging.getLogger("remote_d2d.webrtc_peer")


class WebRTCPeerManager:
    """Manages one active WebRTC P2P/TURN session for the Python desktop agent."""

    def __init__(
        self,
        identity: DeviceIdentity,
        signaling: SignalingClient,
        screen_engine: ScreenCaptureEngine,
        input_controller: InputController,
        on_ice_path_change: Optional[Callable[[str], None]] = None,
        on_session_state_change: Optional[Callable[[str, str], None]] = None,
        on_transfer_progress: Optional[Callable[[Any], None]] = None,
        on_remote_event: Optional[Callable[[str, Dict[str, Any]], None]] = None,
        verify_tls: bool = True,
    ) -> None:
        """Initialize peer manager dependencies without opening an RTCPeerConnection yet."""
        self.identity = identity
        self.signaling = signaling
        self.screen_engine = screen_engine
        self.input_controller = input_controller
        self.on_ice_path_change = on_ice_path_change
        self.on_session_state_change = on_session_state_change
        self.on_remote_event = on_remote_event
        self.verify_tls = verify_tls

        self.pc: Optional[RTCPeerConnection] = None
        self.session_id: str = ""
        self.peer_device_id: str = ""
        self.role: str = ""  # 'offerer' | 'answerer'
        self.active_ice_path: str = "disconnected"

        self.control_channel: Any = None
        self.input_channel: Any = None
        self.file_channel: Any = None

        self._stats_task: Optional[asyncio.Task[None]] = None
        self._video_track: Optional[ScreenVideoTrack] = None

        self.file_manager = FileTransferManager(
            download_dir=PathFromStr(identity.download_dir),
            send_control=self.send_control_json,
            on_progress=on_transfer_progress,
        )
        self.clipboard_manager = ClipboardSyncManager(
            send_clipboard=self._send_clipboard_sync,
            is_enabled=lambda: self.identity.capabilities.allow_clipboard_sync,
        )

    async def start_session_as_offerer(self, session_id: str, peer_device_id: str) -> None:
        """Create `RTCPeerConnection`, open the 3 DataChannels, attach video, and send `sdp-offer`."""
        await self.close_session(notify_peer=False)
        self.session_id = session_id
        self.peer_device_id = peer_device_id
        self.role = "offerer"

        await self._create_peer_connection()
        assert self.pc is not None

        # 1. Reliable control RPC channel
        self.control_channel = self.pc.createDataChannel("control-reliable", ordered=True)
        self._wire_control_channel(self.control_channel)

        # 2. Unreliable/unordered realtime input channel
        self.input_channel = self.pc.createDataChannel("input-realtime", ordered=False, maxRetransmits=0)
        self._wire_input_channel(self.input_channel)

        # 3. Reliable binary chunked file-transfer channel
        self.file_channel = self.pc.createDataChannel("file-transfer", ordered=True)
        self._wire_file_channel(self.file_channel)

        # Attach desktop screen track if screen viewing is allowed.
        self._attach_screen_track()

        offer = await self.pc.createOffer()
        await self.pc.setLocalDescription(offer)
        await self.signaling.send_envelope(
            "sdp-offer",
            to_device_id=peer_device_id,
            session_id=session_id,
            payload={
                "type": self.pc.localDescription.type,
                "sdp": self.pc.localDescription.sdp,
            },
        )
        self._emit_state("connecting", f"Sent SDP offer to {peer_device_id}")

    async def handle_sdp_offer(self, session_id: str, from_device_id: str, payload: Dict[str, Any]) -> None:
        """Accept an incoming `sdp-offer`, create `RTCPeerConnection`, and reply with `sdp-answer`."""
        await self.close_session(notify_peer=False)
        self.session_id = session_id
        self.peer_device_id = from_device_id
        self.role = "answerer"

        await self._create_peer_connection()
        assert self.pc is not None

        self._attach_screen_track()

        remote_desc = RTCSessionDescription(sdp=str(payload["sdp"]), type=str(payload["type"]))
        await self.pc.setRemoteDescription(remote_desc)

        answer = await self.pc.createAnswer()
        await self.pc.setLocalDescription(answer)

        await self.signaling.send_envelope(
            "sdp-answer",
            to_device_id=from_device_id,
            session_id=session_id,
            payload={
                "type": self.pc.localDescription.type,
                "sdp": self.pc.localDescription.sdp,
            },
        )
        self._emit_state("connecting", f"Sent SDP answer to {from_device_id}")

    async def handle_sdp_answer(self, payload: Dict[str, Any]) -> None:
        """Apply the remote peer's `sdp-answer` to complete negotiation."""
        if not self.pc:
            return
        remote_desc = RTCSessionDescription(sdp=str(payload["sdp"]), type=str(payload["type"]))
        await self.pc.setRemoteDescription(remote_desc)

    async def handle_ice_candidate(self, payload: Dict[str, Any]) -> None:
        """Parse and apply an incoming trickle ICE candidate from the remote peer."""
        if not self.pc:
            return
        cand_str = payload.get("candidate")
        if not cand_str:
            return
        try:
            # Strip optional `candidate:` prefix if sent by browser/RN WebRTC.
            raw = str(cand_str)
            if raw.startswith("candidate:"):
                raw = raw[len("candidate:") :]
            candidate: RTCIceCandidate = candidate_from_sdp(raw)
            candidate.sdpMid = payload.get("sdpMid")
            candidate.sdpMLineIndex = payload.get("sdpMLineIndex")
            await self.pc.addIceCandidate(candidate)
        except Exception as exc:
            logger.debug("Ignoring unparseable ICE candidate (%s): %s", cand_str, exc)

    async def close_session(self, notify_peer: bool = True) -> None:
        """Tear down WebRTC peer connection, clipboard watcher, input state, and notify peer."""
        if notify_peer and self.peer_device_id and self.session_id:
            try:
                await self.signaling.send_envelope(
                    "session-end",
                    to_device_id=self.peer_device_id,
                    session_id=self.session_id,
                    payload={"reason": "Session closed"},
                )
            except Exception:
                pass

        await self.clipboard_manager.stop()
        self.input_controller.release_stuck_buttons()

        if self._stats_task:
            self._stats_task.cancel()
            try:
                await self._stats_task
            except asyncio.CancelledError:
                pass
            self._stats_task = None

        if self._video_track:
            self._video_track.stop()
            self._video_track = None

        if self.pc:
            try:
                await self.pc.close()
            except Exception:
                pass
            self.pc = None

        self.control_channel = None
        self.input_channel = None
        self.file_channel = None
        self.session_id = ""
        self.peer_device_id = ""
        self.active_ice_path = "disconnected"
        if self.on_ice_path_change:
            self.on_ice_path_change("disconnected")
        self._emit_state("idle", "No active session")

    async def send_control_json(self, message: Dict[str, Any]) -> None:
        """Send a JSON control RPC message over `control-reliable`."""
        if self.control_channel and getattr(self.control_channel, "readyState", "") == "open":
            self.control_channel.send(json.dumps(message))

    async def send_file(self, file_path: Any) -> str:
        """Push a local file to the connected peer if `allow_file_transfer` is enabled."""
        if not self.identity.capabilities.allow_file_transfer:
            raise PermissionError("File transfer is disabled by host capability toggle")
        if not self.file_channel or getattr(self.file_channel, "readyState", "") != "open":
            raise ConnectionError("file-transfer DataChannel is not open")
        return await self.file_manager.send_file(file_path, self.file_channel)

    async def send_pc_to_phone_action(self, action: str, data: Dict[str, Any]) -> None:
        """Send a sandbox-aware PC-to-Phone companion action (open URL, notification, command)."""
        await self.send_control_json(
            {
                "type": "companion-action",
                "action": action,
                "data": data,
            }
        )

    async def _create_peer_connection(self) -> None:
        """Fetch ephemeral STUN/TURN credentials and configure a fresh `RTCPeerConnection`."""
        http_url = self.identity.signaling_http_url or derive_http_base_url(self.identity.signaling_ws_url)
        ice_servers = [RTCIceServer(urls=["stun:stun.l.google.com:19302"])]
        try:
            creds = await fetch_turn_credentials(
                http_url,
                device_id=self.identity.device_id,
                api_key=self.identity.api_key,
                verify_tls=self.verify_tls,
            )
            ice_servers = [
                RTCIceServer(
                    urls=creds["uris"],
                    username=creds["username"],
                    credential=creds["credential"],
                )
            ]
        except Exception as exc:
            logger.warning("Falling back to public STUN because TURN credential fetch failed: %s", exc)

        self.pc = RTCPeerConnection(configuration=RTCConfiguration(iceServers=ice_servers))

        @self.pc.on("datachannel")
        def on_datachannel(channel: Any) -> None:
            label = getattr(channel, "label", "")
            if label == "control-reliable":
                self.control_channel = channel
                self._wire_control_channel(channel)
            elif label == "input-realtime":
                self.input_channel = channel
                self._wire_input_channel(channel)
            elif label == "file-transfer":
                self.file_channel = channel
                self._wire_file_channel(channel)

        @self.pc.on("iceconnectionstatechange")
        async def on_ice_state() -> None:
            if not self.pc:
                return
            state = self.pc.iceConnectionState
            logger.info("ICE connection state -> %s", state)
            if state in {"connected", "completed"}:
                self._emit_state("connected", f"Connected to {self.peer_device_id}")
                self.clipboard_manager.start()
                if not self._stats_task:
                    self._stats_task = asyncio.create_task(self._poll_ice_stats_loop(), name="ice-stats-poll")
            elif state in {"failed", "closed"}:
                self._emit_state("disconnected", f"ICE state: {state}")
                await self.close_session(notify_peer=False)

        @self.pc.on("icecandidate")
        async def on_ice_candidate(candidate: Any) -> None:
            if candidate is None or not self.peer_device_id:
                return
            await self.signaling.send_envelope(
                "ice-candidate",
                to_device_id=self.peer_device_id,
                session_id=self.session_id,
                payload={
                    "candidate": f"candidate:{candidate.to_sdp()}",
                    "sdpMid": candidate.sdpMid,
                    "sdpMLineIndex": candidate.sdpMLineIndex,
                },
            )

        @self.pc.on("track")
        def on_track(track: Any) -> None:
            logger.info("Received remote WebRTC media track: kind=%s", getattr(track, "kind", "unknown"))
            if self.on_remote_event:
                self.on_remote_event("remote-track", {"kind": getattr(track, "kind", "video")})

    def _attach_screen_track(self) -> None:
        """Add the `ScreenVideoTrack` to the peer connection for desktop streaming."""
        if not self.pc:
            return
        try:
            self._video_track = ScreenVideoTrack(
                self.screen_engine,
                enabled_check=lambda: self.identity.capabilities.allow_screen_view,
            )
            self.pc.addTrack(self._video_track)
        except Exception as exc:
            logger.warning("Could not attach ScreenVideoTrack (%s); DataChannel fallback remains available.", exc)

    def _wire_control_channel(self, channel: Any) -> None:
        """Bind handlers for reliable JSON RPC commands, display switching, clipboard, and file metadata."""

        @channel.on("open")
        def on_open() -> None:
            asyncio.create_task(
                self.send_control_json(
                    {
                        "type": "host-info",
                        "capabilities": self.identity.capabilities.to_dict(),
                        "displays": [d.__dict__ for d in self.screen_engine.list_displays()],
                        "activeDisplay": self.screen_engine.display_index,
                    }
                )
            )

        @channel.on("message")
        def on_message(raw: Any) -> None:
            if not isinstance(raw, str):
                return
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                return
            asyncio.create_task(self._handle_control_message(msg))

    def _wire_input_channel(self, channel: Any) -> None:
        """Bind handlers for low-latency remote pointer/keyboard events."""

        @channel.on("message")
        def on_message(raw: Any) -> None:
            if not self.identity.capabilities.allow_remote_input:
                return
            try:
                event = json.loads(raw) if isinstance(raw, str) else json.loads(raw.decode("utf-8"))
                display = self.screen_engine.get_active_display()
                self.input_controller.handle_realtime_event(event, display)
            except Exception as exc:
                logger.debug("Dropped malformed input event: %s", exc)

    def _wire_file_channel(self, channel: Any) -> None:
        """Bind handlers for 32 KB binary file chunks and backpressure drain events."""

        @channel.on("bufferedamountlow")
        def on_low() -> None:
            self.file_manager.notify_buffered_amount_low()

        @channel.on("message")
        def on_message(raw: Any) -> None:
            if not self.identity.capabilities.allow_file_transfer:
                return
            if isinstance(raw, (bytes, bytearray)):
                self.file_manager.handle_binary_chunk(bytes(raw))

    async def _handle_control_message(self, msg: Dict[str, Any]) -> None:
        """Route reliable JSON RPC messages on `control-reliable`."""
        msg_type = str(msg.get("type", ""))

        if msg_type.startswith("file-"):
            if not self.identity.capabilities.allow_file_transfer:
                return
            await self.file_manager.handle_control_message(msg)
            return

        if msg_type == "clipboard-sync":
            if not self.identity.capabilities.allow_clipboard_sync:
                return
            text = str(msg.get("text", ""))
            content_hash = msg.get("sha256")
            applied = self.clipboard_manager.apply_remote_clipboard(text, content_hash)
            if applied and self.on_remote_event:
                self.on_remote_event("clipboard", {"text": text})
            return

        if msg_type == "select-display":
            if not self.identity.capabilities.allow_screen_view:
                return
            idx = int(msg.get("displayIndex", 1))
            active = self.screen_engine.set_display(idx)
            await self.send_control_json({"type": "display-selected", "display": active.__dict__})
            return

        if msg_type == "rpc-command":
            if not self.identity.capabilities.allow_remote_input:
                return
            action = str(msg.get("action", ""))
            params = msg.get("params", {}) or {}
            ok = self.input_controller.handle_control_command(action, params)
            await self.send_control_json({"type": "rpc-ack", "action": action, "ok": ok})
            return

        if msg_type == "companion-action" and self.on_remote_event:
            self.on_remote_event("companion-action", msg)

    async def _send_clipboard_sync(self, text: str, content_hash: str) -> None:
        """Transmit local clipboard updates over `control-reliable`."""
        await self.send_control_json(
            {
                "type": "clipboard-sync",
                "text": text,
                "sha256": content_hash,
            }
        )

    async def _poll_ice_stats_loop(self) -> None:
        """Inspect `pc.getStats()` every 3 seconds to expose active ICE path (`host`, `srflx`, `relay`)."""
        while self.pc is not None:
            try:
                stats = await self.pc.getStats()
                selected_pair = None
                candidates: Dict[str, Any] = {}
                for stat in stats.values():
                    stat_type = getattr(stat, "type", "")
                    if stat_type in {"local-candidate", "remote-candidate"}:
                        candidates[stat.id] = stat
                    elif stat_type == "candidate-pair" and getattr(stat, "state", "") == "succeeded":
                        if getattr(stat, "nominated", False) or selected_pair is None:
                            selected_pair = stat

                if selected_pair is not None:
                    local = candidates.get(getattr(selected_pair, "localCandidateId", ""))
                    remote = candidates.get(getattr(selected_pair, "remoteCandidateId", ""))
                    local_type = getattr(local, "candidateType", "unknown")
                    remote_type = getattr(remote, "candidateType", "unknown")
                    path = "relay" if "relay" in (local_type, remote_type) else local_type
                    if path != self.active_ice_path:
                        self.active_ice_path = path
                        if self.on_ice_path_change:
                            self.on_ice_path_change(path)
            except Exception as exc:
                logger.debug("ICE stats poll skipped: %s", exc)
            await asyncio.sleep(3.0)

    def _emit_state(self, state: str, detail: str) -> None:
        """Notify UI listeners of session lifecycle changes."""
        if self.on_session_state_change:
            self.on_session_state_change(state, detail)


def PathFromStr(raw: str) -> Any:
    """Resolve `Path` safely from string path."""
    from pathlib import Path

    return Path(raw)
