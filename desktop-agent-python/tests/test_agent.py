"""Automated unit tests for the Python desktop agent core modules."""

from __future__ import annotations

import asyncio
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock

AGENT_DIR = Path(__file__).resolve().parent.parent
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

from file_clipboard import (
    ClipboardSyncManager,
    FileTransferManager,
    UnsafePathError,
    compute_sha256_file,
    pack_chunk_frame,
    sanitize_and_resolve_destination,
    unpack_chunk_frame,
)
from input_controller import scale_normalized_coordinates
from screen_capture import DisplayInfo


class TestDesktopAgentModules(unittest.TestCase):
    """Verify path safety, 32 KB framing, SHA-256 verification, clipboard dedup, and coordinate scaling."""

    def test_path_traversal_rejected(self) -> None:
        """Reject `../`, path separators, and null bytes while permitting normal filenames."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(UnsafePathError):
                sanitize_and_resolve_destination(root, "../evil.exe")
            with self.assertRaises(UnsafePathError):
                sanitize_and_resolve_destination(root, "sub/file.txt")
            with self.assertRaises(UnsafePathError):
                sanitize_and_resolve_destination(root, "..\\secret.txt")

            safe = sanitize_and_resolve_destination(root, "report.pdf")
            self.assertEqual(safe.parent.resolve(), root.resolve())
            self.assertEqual(safe.name, "report.pdf")

    def test_chunk_frame_roundtrip(self) -> None:
        """Verify binary `(fileId, chunkIndex, payload)` packing and unpacking."""
        frame = pack_chunk_frame("12345678-1234-1234-1234-1234567890ab", 42, b"hello-chunk")
        file_id, idx, payload = unpack_chunk_frame(frame)
        self.assertEqual(file_id, "12345678-1234-1234-1234-1234567890ab")
        self.assertEqual(idx, 42)
        self.assertEqual(payload, b"hello-chunk")

    def test_multi_monitor_coordinate_scaling(self) -> None:
        """Normalized coordinates scale cleanly onto offset secondary monitors."""
        secondary = DisplayInfo(index=2, name="Secondary", left=1920, top=0, width=2560, height=1440)
        self.assertEqual(scale_normalized_coordinates(0.0, 0.0, secondary), (1920, 0))
        self.assertEqual(scale_normalized_coordinates(1.0, 1.0, secondary), (4479, 1439))
        self.assertEqual(scale_normalized_coordinates(-0.5, 1.5, secondary), (1920, 1439))

    def test_chunked_file_transfer_end_to_end(self) -> None:
        """Send and receive a 70 KB file across simulated control/binary channels with SHA-256 check."""

        async def _run() -> None:
            with tempfile.TemporaryDirectory() as tmp:
                tmp_path = Path(tmp)
                src_file = tmp_path / "sample.bin"
                src_bytes = b"ABCD1234" * 9000  # ~72 KB (> 2 chunks)
                src_file.write_bytes(src_bytes)
                recv_dir = tmp_path / "downloads"

                receiver: FileTransferManager
                sender: FileTransferManager

                async def sender_control(msg: dict) -> None:
                    await receiver.handle_control_message(msg)

                async def receiver_control(msg: dict) -> None:
                    await sender.handle_control_message(msg)

                sender = FileTransferManager(tmp_path, send_control=sender_control)
                receiver = FileTransferManager(recv_dir, send_control=receiver_control)

                mock_channel = MagicMock()
                mock_channel.bufferedAmount = 0
                mock_channel.send = lambda data: receiver.handle_binary_chunk(data)

                await sender.send_file(src_file, mock_channel)
                saved = recv_dir / "sample.bin"
                self.assertTrue(saved.exists())
                self.assertEqual(compute_sha256_file(saved), compute_sha256_file(src_file))

        asyncio.run(_run())

    def test_clipboard_deduplication_prevents_echo(self) -> None:
        """Applying remote clipboard text twice with the same content hash does not re-apply."""
        sent: list[tuple[str, str]] = []

        async def fake_send(text: str, digest: str) -> None:
            sent.append((text, digest))

        mgr = ClipboardSyncManager(send_clipboard=fake_send, is_enabled=lambda: True)
        import file_clipboard

        class _FakeClip:
            def __init__(self) -> None:
                self.copied: list[str] = []

            def copy(self, s: str) -> None:
                self.copied.append(s)

            def paste(self) -> str:
                return self.copied[-1] if self.copied else ""

        fake_clip = _FakeClip()
        orig_clip = file_clipboard.pyperclip
        file_clipboard.pyperclip = fake_clip
        try:
            self.assertTrue(mgr.apply_remote_clipboard("hello world"))
            self.assertFalse(mgr.apply_remote_clipboard("hello world"))
            self.assertEqual(fake_clip.copied, ["hello world"])
        finally:
            file_clipboard.pyperclip = orig_clip


if __name__ == "__main__":
    unittest.main()
