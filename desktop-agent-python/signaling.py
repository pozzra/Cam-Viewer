"""Signaling client, persistent device identity, and OS permission diagnostics.

Manages:
1. Persistent local identity (`deviceId`, `deviceName`, `platform`) in `~/.remote-d2d/device.json`.
2. TLS/plain WebSocket connection to the Node.js signaling server with exponential backoff.
3. 15-second heartbeat loop with capability synchronization.
4. Canonical signaling envelopes `{ fromDeviceId, toDeviceId, sessionId, type, payload }`.
5. REST client for `/api/turn-credentials` returning short-lived HMAC-SHA1 TURN credentials.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import platform as py_platform
import socket
import ssl
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, List, Optional

import aiohttp
import websockets
from websockets.asyncio.client import ClientConnection

logger = logging.getLogger("remote_d2d.signaling")

DEFAULT_STATE_DIR = Path.home() / ".remote-d2d"
DEFAULT_CONFIG_PATH = DEFAULT_STATE_DIR / "device.json"
HEARTBEAT_INTERVAL_SECONDS = 15.0


@dataclass
class Capabilities:
    """Live capability switches enforced by the desktop host."""

    allow_screen_view: bool = True
    allow_remote_input: bool = False
    allow_file_transfer: bool = True
    allow_clipboard_sync: bool = True

    def to_dict(self) -> Dict[str, bool]:
        """Serialize capability flags to a JSON-compatible dictionary."""
        return asdict(self)


@dataclass
class DeviceIdentity:
    """Persistent device identity stored locally across agent restarts."""

    device_id: str
    device_name: str
    platform: str
    signaling_ws_url: str = "ws://127.0.0.1:8443"
    signaling_http_url: str = "http://127.0.0.1:8443"
    api_key: str = ""
    download_dir: str = str(Path.home() / "Downloads" / "RemoteD2D")
    capabilities: Capabilities = field(default_factory=Capabilities)


def detect_platform_tag() -> str:
    """Return normalized platform tag (`windows`, `macos`, or `linux`)."""
    sys_name = py_platform.system().lower()
    if sys_name == "darwin":
        return "macos"
    if sys_name == "windows":
        return "windows"
    return "linux"


def load_or_create_identity(config_path: Path = DEFAULT_CONFIG_PATH) -> DeviceIdentity:
    """Load persistent device identity from disk, or create and save one on first launch."""
    config_path.parent.mkdir(parents=True, exist_ok=True)
    if config_path.exists():
        try:
            raw = json.loads(config_path.read_text(encoding="utf-8"))
            caps_raw = raw.get("capabilities", {})
            caps = Capabilities(
                allow_screen_view=bool(caps_raw.get("allow_screen_view", True)),
                allow_remote_input=bool(caps_raw.get("allow_remote_input", False)),
                allow_file_transfer=bool(caps_raw.get("allow_file_transfer", True)),
                allow_clipboard_sync=bool(caps_raw.get("allow_clipboard_sync", True)),
            )
            return DeviceIdentity(
                device_id=str(raw["device_id"]),
                device_name=str(raw.get("device_name") or socket.gethostname()),
                platform=detect_platform_tag(),
                signaling_ws_url=str(raw.get("signaling_ws_url") or "ws://127.0.0.1:8443"),
                signaling_http_url=str(raw.get("signaling_http_url") or "http://127.0.0.1:8443"),
                api_key=str(raw.get("api_key") or ""),
                download_dir=str(raw.get("download_dir") or (Path.home() / "Downloads" / "RemoteD2D")),
                capabilities=caps,
            )
        except Exception as exc:
            logger.warning("Failed to parse %s (%s); regenerating identity.", config_path, exc)

    identity = DeviceIdentity(
        device_id=f"{detect_platform_tag()}-{uuid.uuid4().hex[:12]}",
        device_name=socket.gethostname() or "Desktop-Host",
        platform=detect_platform_tag(),
    )
    save_identity(identity, config_path)
    return identity


def save_identity(identity: DeviceIdentity, config_path: Path = DEFAULT_CONFIG_PATH) -> None:
    """Persist device identity and capability preferences atomically to disk."""
    config_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "device_id": identity.device_id,
        "device_name": identity.device_name,
        "platform": identity.platform,
        "signaling_ws_url": identity.signaling_ws_url,
        "signaling_http_url": identity.signaling_http_url,
        "api_key": identity.api_key,
        "download_dir": identity.download_dir,
        "capabilities": identity.capabilities.to_dict(),
    }
    tmp_path = config_path.with_suffix(".tmp")
    tmp_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    tmp_path.replace(config_path)


def derive_http_base_url(ws_url: str) -> str:
    """Convert a `ws://` or `wss://` signaling URL into its corresponding HTTP(S) base URL."""
    trimmed = ws_url.strip().rstrip("/")
    if trimmed.startswith("wss://"):
        return "https://" + trimmed[len("wss://") :]
    if trimmed.startswith("ws://"):
        return "http://" + trimmed[len("ws://") :]
    return trimmed


async def fetch_turn_credentials(
    http_base_url: str,
    device_id: str,
    api_key: str = "",
    verify_tls: bool = True,
) -> Dict[str, Any]:
    """Fetch time-limited HMAC-SHA1 TURN credentials from `GET /api/turn-credentials`."""
    url = f"{http_base_url.rstrip('/')}/api/turn-credentials?deviceId={device_id}"
    headers: Dict[str, str] = {}
    if api_key:
        headers["X-API-Key"] = api_key

    ssl_context: Any = None if verify_tls else False
    timeout = aiohttp.ClientTimeout(total=10)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        async with session.get(url, headers=headers, ssl=ssl_context) as resp:
            if resp.status != 200:
                body = await resp.text()
                raise RuntimeError(f"TURN credential endpoint returned HTTP {resp.status}: {body}")
            return await resp.json()


class SignalingClient:
    """Async WebSocket signaling client with heartbeat pings and exponential backoff."""

    def __init__(
        self,
        identity: DeviceIdentity,
        on_message: Callable[[Dict[str, Any]], Awaitable[None]],
        on_connection_change: Optional[Callable[[bool, str], Awaitable[None]]] = None,
        verify_tls: bool = True,
    ) -> None:
        """Initialize the signaling client without opening the socket yet."""
        self.identity = identity
        self.on_message = on_message
        self.on_connection_change = on_connection_change
        self.verify_tls = verify_tls

        self._ws: Optional[ClientConnection] = None
        self._running = False
        self._runner_task: Optional[asyncio.Task[None]] = None
        self._heartbeat_task: Optional[asyncio.Task[None]] = None
        self._send_lock = asyncio.Lock()

    @property
    def is_connected(self) -> bool:
        """Return True when the signaling WebSocket is open."""
        return self._ws is not None and self._ws.state.name == "OPEN"

    def start(self) -> None:
        """Start the background connection and exponential-backoff reconnect loop."""
        if self._running:
            return
        self._running = True
        self._runner_task = asyncio.create_task(self._connect_loop(), name="signaling-connect-loop")

    async def stop(self) -> None:
        """Gracefully shut down heartbeats, close the WebSocket, and cancel tasks."""
        self._running = False
        if self._heartbeat_task:
            self._heartbeat_task.cancel()
            try:
                await self._heartbeat_task
            except asyncio.CancelledError:
                pass
            self._heartbeat_task = None

        if self._ws:
            try:
                await self._ws.close(code=1000, reason="Agent shutting down")
            except Exception:
                pass
            self._ws = None

        if self._runner_task:
            self._runner_task.cancel()
            try:
                await self._runner_task
            except asyncio.CancelledError:
                pass
            self._runner_task = None

    async def send_envelope(
        self,
        msg_type: str,
        to_device_id: str,
        session_id: str = "",
        payload: Optional[Dict[str, Any]] = None,
    ) -> None:
        """Send a canonical `{ fromDeviceId, toDeviceId, sessionId, type, payload }` frame."""
        if not self._ws:
            raise ConnectionError("Cannot send signaling message: WebSocket is disconnected")

        envelope = {
            "fromDeviceId": self.identity.device_id,
            "toDeviceId": to_device_id,
            "sessionId": session_id,
            "type": msg_type,
            "payload": payload or {},
        }
        encoded = json.dumps(envelope)
        async with self._send_lock:
            await self._ws.send(encoded)

    async def request_pairing_code(self) -> None:
        """Ask the signaling server for a one-time 6-digit pairing code and QR payload."""
        await self.send_envelope("pair-code-create", "server", payload={})

    async def send_pair_request(
        self,
        session_id: str,
        to_device_id: str = "",
        pairing_code: str = "",
        requested_capabilities: Optional[List[str]] = None,
    ) -> None:
        """Initiate a remote session either by target deviceId or 6-digit pairing code."""
        payload: Dict[str, Any] = {
            "requestedCapabilities": requested_capabilities
            or ["screen_view", "remote_input", "file_transfer", "clipboard_sync"]
        }
        if pairing_code:
            payload["pairingCode"] = pairing_code.strip()
        await self.send_envelope("pair-request", to_device_id, session_id=session_id, payload=payload)

    async def send_pair_decision(self, to_device_id: str, session_id: str, approved: bool, reason: str = "") -> None:
        """Approve or reject an incoming pairing request after explicit host consent."""
        if approved:
            await self.send_envelope(
                "pair-approve",
                to_device_id,
                session_id=session_id,
                payload={"capabilities": self.identity.capabilities.to_dict()},
            )
        else:
            await self.send_envelope(
                "pair-reject",
                to_device_id,
                session_id=session_id,
                payload={"reason": reason or "Rejected by host user"},
            )

    async def sync_capabilities(self) -> None:
        """Push updated live capability flags to the server via an immediate heartbeat."""
        if self.is_connected:
            await self.send_envelope(
                "heartbeat",
                "server",
                payload={"capabilities": self.identity.capabilities.to_dict()},
            )

    async def _connect_loop(self) -> None:
        """Maintain the WebSocket connection with capped exponential backoff (1s -> 30s)."""
        backoff = 1.0
        while self._running:
            try:
                ssl_ctx = None
                if self.identity.signaling_ws_url.startswith("wss://"):
                    ssl_ctx = ssl.create_default_context()
                    if not self.verify_tls:
                        ssl_ctx.check_hostname = False
                        ssl_ctx.verify_mode = ssl.CERT_NONE

                async with websockets.connect(
                    self.identity.signaling_ws_url,
                    ssl=ssl_ctx,
                    ping_interval=None,  # Managed explicitly via 15s application heartbeat.
                    max_size=512 * 1024,
                ) as ws:
                    self._ws = ws
                    backoff = 1.0
                    await self._notify_status(True, "Connected to signaling server")

                    await self.send_envelope(
                        "register",
                        "server",
                        payload={
                            "deviceName": self.identity.device_name,
                            "platform": self.identity.platform,
                            "capabilities": self.identity.capabilities.to_dict(),
                        },
                    )

                    self._heartbeat_task = asyncio.create_task(self._heartbeat_loop(), name="signaling-heartbeat")
                    try:
                        async for raw in ws:
                            try:
                                data = json.loads(raw)
                                await self.on_message(data)
                            except Exception as exc:
                                logger.exception("Error handling signaling frame: %s", exc)
                    finally:
                        if self._heartbeat_task:
                            self._heartbeat_task.cancel()
                            self._heartbeat_task = None
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("Signaling disconnected (%s). Reconnecting in %.1fs...", exc, backoff)
                await self._notify_status(False, f"Disconnected: {exc}. Retrying in {backoff:.0f}s")
            finally:
                self._ws = None

            if not self._running:
                break
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2.0, 30.0)

        await self._notify_status(False, "Signaling stopped")

    async def _heartbeat_loop(self) -> None:
        """Send presence heartbeats every 15 seconds while connected."""
        while self._running and self._ws is not None:
            await asyncio.sleep(HEARTBEAT_INTERVAL_SECONDS)
            try:
                await self.send_envelope(
                    "heartbeat",
                    "server",
                    payload={"capabilities": self.identity.capabilities.to_dict()},
                )
            except Exception as exc:
                logger.debug("Heartbeat send failed: %s", exc)
                break

    async def _notify_status(self, connected: bool, detail: str) -> None:
        """Invoke the optional connection-state callback."""
        if self.on_connection_change:
            try:
                await self.on_connection_change(connected, detail)
            except Exception:
                logger.exception("Connection status callback failed")
