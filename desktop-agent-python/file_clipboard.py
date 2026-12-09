"""Chunked binary file transfer with SHA-256 integrity, backpressure, path safety,
and hash-deduplicated shared clipboard synchronization.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import re
import struct
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, Optional

try:
    import pyperclip  # type: ignore
except ImportError:  # pragma: no cover - fallback when pyperclip is not yet installed
    pyperclip = None  # type: ignore

logger = logging.getLogger("remote_d2d.file_clipboard")

CHUNK_SIZE_BYTES = 32 * 1024  # 32 KB binary chunks
HIGH_WATER_MARK_BYTES = 1 * 1024 * 1024  # Pause sending above 1 MB bufferedAmount
LOW_WATER_MARK_BYTES = 256 * 1024  # Resume threshold (256 KB)
BINARY_HEADER_FMT = "!36sI"  # 36-char ASCII UUID fileId + uint32 chunkIndex
BINARY_HEADER_SIZE = struct.calcsize(BINARY_HEADER_FMT)


class UnsafePathError(ValueError):
    """Raised when an incoming filename attempts directory traversal or escape."""


def sanitize_and_resolve_destination(download_root: Path, untrusted_filename: str) -> Path:
    """Validate and resolve a safe destination path inside `download_root`.

    Rejects `../`, drive prefixes, null bytes, and path separators, and verifies
    canonical containment via `Path.resolve().is_relative_to(...)`.
    """
    if not untrusted_filename or "\x00" in untrusted_filename:
        raise UnsafePathError("Empty or null-byte filename rejected")

    if ".." in untrusted_filename or "/" in untrusted_filename or "\\" in untrusted_filename:
        raise UnsafePathError(f"Path traversal or directory separator rejected: {untrusted_filename!r}")

    # Strip Windows/POSIX reserved characters while preserving readable filename & extension.
    cleaned = re.sub(r'[<>:"|?*]', "_", untrusted_filename).strip().lstrip(".")
    if not cleaned:
        raise UnsafePathError("Filename resolved to empty string after sanitization")

    root_resolved = download_root.resolve()
    root_resolved.mkdir(parents=True, exist_ok=True)
    candidate = (root_resolved / cleaned).resolve()

    if not candidate.is_relative_to(root_resolved) or candidate == root_resolved:
        raise UnsafePathError(f"Resolved path escapes download directory: {candidate}")

    # Avoid silently clobbering existing files by appending a numeric suffix.
    if candidate.exists():
        stem = candidate.stem
        suffix = candidate.suffix
        for counter in range(1, 1000):
            alt = (root_resolved / f"{stem} ({counter}){suffix}").resolve()
            if not alt.exists() and alt.is_relative_to(root_resolved):
                return alt
    return candidate


def compute_sha256_file(path: Path) -> str:
    """Compute hex SHA-256 digest of a file in streaming 64 KB blocks."""
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            block = fh.read(65536)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def compute_sha256_text(text: str) -> str:
    """Compute hex SHA-256 digest for clipboard deduplication."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def pack_chunk_frame(file_id: str, chunk_index: int, payload: bytes) -> bytes:
    """Encode a binary chunk frame with a fixed 40-byte `(fileId, chunkIndex)` header."""
    padded_id = file_id.encode("ascii")[:36].ljust(36, b" ")
    return struct.pack(BINARY_HEADER_FMT, padded_id, chunk_index) + payload


def unpack_chunk_frame(frame: bytes) -> tuple[str, int, bytes]:
    """Decode a binary chunk frame back into `(fileId, chunkIndex, payload)`."""
    if len(frame) < BINARY_HEADER_SIZE:
        raise ValueError("Truncated binary file chunk frame")
    raw_id, chunk_index = struct.unpack(BINARY_HEADER_FMT, frame[:BINARY_HEADER_SIZE])
    file_id = raw_id.decode("ascii").strip()
    return file_id, chunk_index, frame[BINARY_HEADER_SIZE:]


@dataclass
class TransferProgress:
    """Live progress snapshot for UI reporting."""

    file_id: str
    file_name: str
    direction: str  # 'send' | 'receive'
    bytes_transferred: int
    total_bytes: int
    percent: float
    bytes_per_sec: float
    status: str  # 'in_progress' | 'completed' | 'cancelled' | 'error'
    detail: str = ""


@dataclass
class _InboundTransfer:
    """State for an in-flight incoming chunked file transfer."""

    file_id: str
    file_name: str
    final_path: Path
    temp_path: Path
    file_size: int
    total_chunks: int
    expected_sha256: str
    received_bytes: int
    received_chunks: int
    started_at: float
    hasher: Any
    handle: Any


class FileTransferManager:
    """Coordinates 32 KB chunked binary file transfers with SHA-256 verification and backpressure."""

    def __init__(
        self,
        download_dir: Path,
        send_control: Callable[[Dict[str, Any]], Awaitable[None]],
        on_progress: Optional[Callable[[TransferProgress], None]] = None,
    ) -> None:
        """Initialize transfer state, download root, and control/progress callbacks."""
        self.download_dir = download_dir
        self.send_control = send_control
        self.on_progress = on_progress
        self._inbound: Dict[str, _InboundTransfer] = {}
        self._cancelled_ids: set[str] = set()
        self._ack_waiters: Dict[str, asyncio.Future[Dict[str, Any]]] = {}
        self._low_buffer_event = asyncio.Event()
        self._low_buffer_event.set()

    def notify_buffered_amount_low(self) -> None:
        """Wake paused outbound senders when the WebRTC `file-transfer` buffer drains."""
        self._low_buffer_event.set()

    def cancel_transfer(self, file_id: str) -> None:
        """Mark a transfer as cancelled and clean up any partial inbound file."""
        self._cancelled_ids.add(file_id)
        inbound = self._inbound.pop(file_id, None)
        if inbound:
            try:
                inbound.handle.close()
            except Exception:
                pass
            if inbound.temp_path.exists():
                inbound.temp_path.unlink(missing_ok=True)
            self._emit_progress(
                TransferProgress(
                    file_id=file_id,
                    file_name=inbound.file_name,
                    direction="receive",
                    bytes_transferred=inbound.received_bytes,
                    total_bytes=inbound.file_size,
                    percent=0.0,
                    bytes_per_sec=0.0,
                    status="cancelled",
                )
            )

    async def send_file(self, source_path: Path, data_channel: Any) -> str:
        """Stream a local file in 32 KB chunks over `file-transfer` with backpressure control."""
        if not source_path.is_file():
            raise FileNotFoundError(f"Cannot send missing file: {source_path}")

        file_id = str(uuid.uuid4())
        file_size = source_path.stat().st_size
        total_chunks = max(1, (file_size + CHUNK_SIZE_BYTES - 1) // CHUNK_SIZE_BYTES) if file_size > 0 else 0
        sha256_hex = await asyncio.to_thread(compute_sha256_file, source_path)

        # Configure low-water threshold if supported by the DataChannel implementation.
        if hasattr(data_channel, "bufferedAmountLowThreshold"):
            data_channel.bufferedAmountLowThreshold = LOW_WATER_MARK_BYTES

        ack_future: asyncio.Future[Dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._ack_waiters[file_id] = ack_future

        await self.send_control(
            {
                "type": "file-manifest",
                "fileId": file_id,
                "fileName": source_path.name,
                "fileSize": file_size,
                "totalChunks": total_chunks,
                "sha256": sha256_hex,
            }
        )

        started_at = time.monotonic()
        bytes_sent = 0
        try:
            with source_path.open("rb") as fh:
                chunk_index = 0
                while True:
                    if file_id in self._cancelled_ids:
                        await self.send_control({"type": "file-cancel", "fileId": file_id})
                        self._emit_progress(
                            TransferProgress(
                                file_id=file_id,
                                file_name=source_path.name,
                                direction="send",
                                bytes_transferred=bytes_sent,
                                total_bytes=file_size,
                                percent=0.0,
                                bytes_per_sec=0.0,
                                status="cancelled",
                            )
                        )
                        return file_id

                    chunk = fh.read(CHUNK_SIZE_BYTES)
                    if not chunk:
                        break

                    # Backpressure gate: pause if bufferedAmount exceeds 1 MB.
                    while getattr(data_channel, "bufferedAmount", 0) > HIGH_WATER_MARK_BYTES:
                        self._low_buffer_event.clear()
                        try:
                            await asyncio.wait_for(self._low_buffer_event.wait(), timeout=0.25)
                        except asyncio.TimeoutError:
                            # Re-check bufferedAmount in case bufferedamountlow is not emitted by mock/transport.
                            if getattr(data_channel, "bufferedAmount", 0) <= HIGH_WATER_MARK_BYTES:
                                break

                    frame = pack_chunk_frame(file_id, chunk_index, chunk)
                    data_channel.send(frame)
                    chunk_index += 1
                    bytes_sent += len(chunk)

                    elapsed = max(time.monotonic() - started_at, 0.001)
                    pct = (bytes_sent / file_size * 100.0) if file_size > 0 else 100.0
                    self._emit_progress(
                        TransferProgress(
                            file_id=file_id,
                            file_name=source_path.name,
                            direction="send",
                            bytes_transferred=bytes_sent,
                            total_bytes=file_size,
                            percent=min(pct, 100.0),
                            bytes_per_sec=bytes_sent / elapsed,
                            status="in_progress",
                        )
                    )

            await self.send_control({"type": "file-complete", "fileId": file_id, "sha256": sha256_hex})
            ack = await asyncio.wait_for(ack_future, timeout=30.0)
            if not ack.get("ok", False):
                raise RuntimeError(ack.get("error", "Peer reported file verification failure"))

            elapsed = max(time.monotonic() - started_at, 0.001)
            self._emit_progress(
                TransferProgress(
                    file_id=file_id,
                    file_name=source_path.name,
                    direction="send",
                    bytes_transferred=file_size,
                    total_bytes=file_size,
                    percent=100.0,
                    bytes_per_sec=file_size / elapsed,
                    status="completed",
                )
            )
            return file_id
        finally:
            self._ack_waiters.pop(file_id, None)

    async def handle_control_message(self, msg: Dict[str, Any]) -> None:
        """Process file-transfer JSON metadata messages (`file-manifest`, `file-complete`, `file-ack`, `file-cancel`)."""
        msg_type = msg.get("type")
        file_id = str(msg.get("fileId", ""))

        if msg_type == "file-manifest":
            raw_name = str(msg.get("fileName", ""))
            try:
                dest_path = sanitize_and_resolve_destination(self.download_dir, raw_name)
            except UnsafePathError as exc:
                logger.warning("Rejected unsafe inbound file path: %s", exc)
                await self.send_control({"type": "file-ack", "fileId": file_id, "ok": False, "error": str(exc)})
                return

            temp_path = dest_path.with_name(f".{dest_path.name}.{file_id[:8]}.part")
            handle = temp_path.open("wb")
            self._inbound[file_id] = _InboundTransfer(
                file_id=file_id,
                file_name=dest_path.name,
                final_path=dest_path,
                temp_path=temp_path,
                file_size=int(msg.get("fileSize", 0)),
                total_chunks=int(msg.get("totalChunks", 0)),
                expected_sha256=str(msg.get("sha256", "")).lower(),
                received_bytes=0,
                received_chunks=0,
                started_at=time.monotonic(),
                hasher=hashlib.sha256(),
                handle=handle,
            )
            return

        if msg_type == "file-cancel":
            self.cancel_transfer(file_id)
            return

        if msg_type == "file-complete":
            inbound = self._inbound.pop(file_id, None)
            if not inbound:
                return
            inbound.handle.close()
            actual_sha256 = inbound.hasher.hexdigest().lower()
            if actual_sha256 != inbound.expected_sha256:
                inbound.temp_path.unlink(missing_ok=True)
                err = f"SHA-256 mismatch (expected {inbound.expected_sha256[:12]}, got {actual_sha256[:12]})"
                await self.send_control({"type": "file-ack", "fileId": file_id, "ok": False, "error": err})
                self._emit_progress(
                    TransferProgress(
                        file_id=file_id,
                        file_name=inbound.file_name,
                        direction="receive",
                        bytes_transferred=inbound.received_bytes,
                        total_bytes=inbound.file_size,
                        percent=0.0,
                        bytes_per_sec=0.0,
                        status="error",
                        detail=err,
                    )
                )
                return

            inbound.temp_path.replace(inbound.final_path)
            elapsed = max(time.monotonic() - inbound.started_at, 0.001)
            await self.send_control(
                {
                    "type": "file-ack",
                    "fileId": file_id,
                    "ok": True,
                    "savedPath": str(inbound.final_path),
                }
            )
            self._emit_progress(
                TransferProgress(
                    file_id=file_id,
                    file_name=inbound.file_name,
                    direction="receive",
                    bytes_transferred=inbound.received_bytes,
                    total_bytes=inbound.file_size,
                    percent=100.0,
                    bytes_per_sec=inbound.received_bytes / elapsed,
                    status="completed",
                    detail=str(inbound.final_path),
                )
            )
            return

        if msg_type == "file-ack":
            waiter = self._ack_waiters.get(file_id)
            if waiter and not waiter.done():
                waiter.set_result(msg)

    def handle_binary_chunk(self, frame: bytes) -> None:
        """Write an incoming 32 KB binary chunk frame to its `.part` file and update SHA-256."""
        file_id, _chunk_index, payload = unpack_chunk_frame(frame)
        if file_id in self._cancelled_ids:
            return
        inbound = self._inbound.get(file_id)
        if not inbound:
            return

        inbound.handle.write(payload)
        inbound.hasher.update(payload)
        inbound.received_bytes += len(payload)
        inbound.received_chunks += 1

        elapsed = max(time.monotonic() - inbound.started_at, 0.001)
        pct = (inbound.received_bytes / inbound.file_size * 100.0) if inbound.file_size > 0 else 100.0
        self._emit_progress(
            TransferProgress(
                file_id=file_id,
                file_name=inbound.file_name,
                direction="receive",
                bytes_transferred=inbound.received_bytes,
                total_bytes=inbound.file_size,
                percent=min(pct, 100.0),
                bytes_per_sec=inbound.received_bytes / elapsed,
                status="in_progress",
            )
        )

    def _emit_progress(self, progress: TransferProgress) -> None:
        """Forward progress snapshot to UI callback if registered."""
        if self.on_progress:
            self.on_progress(progress)


class ClipboardSyncManager:
    """Shared text clipboard synchronizer with SHA-256 loop deduplication."""

    def __init__(
        self,
        send_clipboard: Callable[[str, str], Awaitable[None]],
        is_enabled: Callable[[], bool],
        poll_interval_seconds: float = 0.75,
    ) -> None:
        """Initialize clipboard watcher with hash-based bounce prevention."""
        self.send_clipboard = send_clipboard
        self.is_enabled = is_enabled
        self.poll_interval_seconds = poll_interval_seconds
        self._last_hash: str = ""
        self._task: Optional[asyncio.Task[None]] = None
        self._running = False

    def start(self) -> None:
        """Begin watching local OS clipboard changes."""
        if self._running:
            return
        self._running = True
        try:
            initial = pyperclip.paste() if pyperclip else ""
            if initial:
                self._last_hash = compute_sha256_text(initial)
        except Exception:
            self._last_hash = ""
        self._task = asyncio.create_task(self._watch_loop(), name="clipboard-watch")

    async def stop(self) -> None:
        """Stop the clipboard watcher task cleanly."""
        self._running = False
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    def apply_remote_clipboard(self, text: str, remote_hash: Optional[str] = None) -> bool:
        """Apply incoming remote clipboard text only if its content hash differs from local state."""
        if not self.is_enabled():
            return False
        content_hash = remote_hash or compute_sha256_text(text)
        if content_hash == self._last_hash:
            return False

        # Record hash before writing to system clipboard so the watcher ignores our own write.
        self._last_hash = content_hash
        if not pyperclip:
            logger.warning("pyperclip unavailable; clipboard text updated in memory only.")
            return True
        try:
            pyperclip.copy(text)
            return True
        except Exception as exc:
            logger.warning("Unable to write to system clipboard: %s", exc)
            return False

    async def push_text(self, text: str) -> None:
        """Explicitly push clipboard text to the connected peer and record its hash."""
        if not self.is_enabled() or not text:
            return
        content_hash = compute_sha256_text(text)
        self._last_hash = content_hash
        await self.send_clipboard(text, content_hash)

    async def _watch_loop(self) -> None:
        """Poll local clipboard and forward new text changes to the connected peer."""
        while self._running:
            await asyncio.sleep(self.poll_interval_seconds)
            if not self.is_enabled():
                continue
            try:
                if not pyperclip:
                    continue
                current = await asyncio.to_thread(pyperclip.paste)
                if not isinstance(current, str) or not current:
                    continue
                content_hash = compute_sha256_text(current)
                if content_hash != self._last_hash:
                    self._last_hash = content_hash
                    await self.send_clipboard(current, content_hash)
            except Exception as exc:
                logger.debug("Clipboard poll skipped: %s", exc)
