"""Cross-platform screen capture, display enumeration, and WebRTC video track.

Uses `mss` for low-overhead display capture and `Pillow` / `numpy` (or optional
`opencv-python` if installed) for scaling and JPEG encoding. Also provides an
`aiortc.MediaStreamTrack` implementation (`ScreenVideoTrack`) that emits `av.VideoFrame`
objects at a configurable resolution and frame rate.
"""

from __future__ import annotations

import asyncio
import ctypes
import io
import logging
import os
import platform
import time
from dataclasses import dataclass
from fractions import Fraction
from typing import Any, List, Optional, Tuple

import mss
import numpy as np

try:
    from PIL import Image
except ImportError:  # pragma: no cover - cv2 handles scaling/encoding when Pillow is absent
    Image = None  # type: ignore

try:
    import cv2  # type: ignore
except ImportError:  # pragma: no cover - optional acceleration dependency
    cv2 = None

try:
    import av
    from aiortc import MediaStreamTrack
except ImportError:  # pragma: no cover - allows headless unit tests without aiortc
    av = None  # type: ignore

    class MediaStreamTrack:  # type: ignore
        kind = "video"

        def __init__(self) -> None:
            pass

logger = logging.getLogger("remote_d2d.screen_capture")


@dataclass
class DisplayInfo:
    """Metadata describing a physical monitor reported by `mss`."""

    index: int
    name: str
    left: int
    top: int
    width: int
    height: int


@dataclass
class PermissionCheckResult:
    """Result of an OS screen-capture permission probe."""

    granted: bool
    platform: str
    instructions: str


def check_screen_capture_permission() -> PermissionCheckResult:
    """Check whether the host OS grants screen capture permission and return setup guidance."""
    sys_name = platform.system().lower()
    if sys_name == "darwin":
        # macOS Catalina+ exposes CGPreflightScreenCaptureAccess() in CoreGraphics.
        try:
            cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
            has_access = bool(cg.CGPreflightScreenCaptureAccess())
        except Exception:
            has_access = True
        return PermissionCheckResult(
            granted=has_access,
            platform="macos",
            instructions=(
                "macOS Screen Recording: Open System Settings -> Privacy & Security -> Screen Recording, "
                "enable Terminal / Python / RemoteD2D, then restart the agent."
            ),
        )

    if sys_name == "windows":
        return PermissionCheckResult(
            granted=True,
            platform="windows",
            instructions=(
                "Windows: Screen capture works out-of-the-box for standard desktop windows. "
                "To view elevated/UAC prompts, run the agent as Administrator."
            ),
        )

    session_type = os.environ.get("XDG_SESSION_TYPE", "x11").lower()
    if session_type == "wayland":
        return PermissionCheckResult(
            granted=False,
            platform="linux",
            instructions=(
                "Linux Wayland detected: `mss` X11 capture may show a black screen outside XWayland. "
                "Switch to an X11 session or configure PipeWire/xdg-desktop-portal capture."
            ),
        )

    return PermissionCheckResult(
        granted=True,
        platform="linux",
        instructions="Linux X11: Screen capture ready via XShm/X11.",
    )


class ScreenCaptureEngine:
    """Thread-safe screen capture engine supporting monitor selection and scaling."""

    def __init__(
        self,
        display_index: int = 1,
        max_width: int = 1280,
        max_height: int = 720,
        fps: int = 20,
        jpeg_quality: int = 75,
    ) -> None:
        """Configure default capture monitor, output bounding box, FPS, and JPEG quality."""
        self.display_index = display_index
        self.max_width = max_width
        self.max_height = max_height
        self.fps = max(1, min(fps, 60))
        self.jpeg_quality = max(10, min(jpeg_quality, 95))

    def list_displays(self) -> List[DisplayInfo]:
        """Enumerate connected physical monitors (`index >= 1`, excluding virtual 0)."""
        with mss.mss() as sct:
            displays: List[DisplayInfo] = []
            for idx, mon in enumerate(sct.monitors):
                if idx == 0:
                    continue
                displays.append(
                    DisplayInfo(
                        index=idx,
                        name=f"Display {idx} ({mon['width']}x{mon['height']})",
                        left=int(mon["left"]),
                        top=int(mon["top"]),
                        width=int(mon["width"]),
                        height=int(mon["height"]),
                    )
                )
            return displays

    def get_active_display(self) -> DisplayInfo:
        """Return the currently selected monitor, falling back to primary display 1."""
        displays = self.list_displays()
        if not displays:
            return DisplayInfo(index=1, name="Fallback Display", left=0, top=0, width=1920, height=1080)
        for disp in displays:
            if disp.index == self.display_index:
                return disp
        self.display_index = displays[0].index
        return displays[0]

    def set_display(self, display_index: int) -> DisplayInfo:
        """Switch capture target to the specified monitor index."""
        self.display_index = display_index
        return self.get_active_display()

    def capture_rgb_array(self, region: Optional[Tuple[int, int, int, int]] = None) -> np.ndarray:
        """Capture the selected monitor (or region) and return a scaled RGB numpy array."""
        with mss.mss() as sct:
            if region is not None:
                left, top, width, height = region
                grab_area = {"left": left, "top": top, "width": width, "height": height}
            else:
                monitors = sct.monitors
                idx = self.display_index if 1 <= self.display_index < len(monitors) else 1
                grab_area = monitors[idx]

            shot = sct.grab(grab_area)
            # mss returns BGRA; drop alpha and convert to RGB.
            bgra = np.asarray(shot, dtype=np.uint8)
            rgb = bgra[:, :, [2, 1, 0]]

        return self._scale_rgb(rgb)

    def capture_jpeg_bytes(self) -> bytes:
        """Capture and encode the active monitor as a JPEG frame (fallback transport)."""
        rgb = self.capture_rgb_array()
        if cv2 is not None:
            bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
            ok, encoded = cv2.imencode(".jpg", bgr, [int(cv2.IMWRITE_JPEG_QUALITY), self.jpeg_quality])
            if ok:
                return encoded.tobytes()

        image = Image.fromarray(rgb, mode="RGB")
        buf = io.BytesIO()
        image.save(buf, format="JPEG", quality=self.jpeg_quality, optimize=True)
        return buf.getvalue()

    def _scale_rgb(self, rgb: np.ndarray) -> np.ndarray:
        """Scale RGB image down proportionally to fit within `max_width x max_height`."""
        height, width, _ = rgb.shape
        scale = min(self.max_width / max(width, 1), self.max_height / max(height, 1), 1.0)
        if scale >= 0.999:
            # Ensure even dimensions required by H.264/VP8 yuv420p encoders.
            even_w = width - (width % 2)
            even_h = height - (height % 2)
            return rgb[:even_h, :even_w]

        target_w = max(2, int(width * scale) & ~1)
        target_h = max(2, int(height * scale) & ~1)

        if cv2 is not None:
            return cv2.resize(rgb, (target_w, target_h), interpolation=cv2.INTER_AREA)

        resized = Image.fromarray(rgb, mode="RGB").resize((target_w, target_h), Image.Resampling.BILINEAR)
        return np.asarray(resized, dtype=np.uint8)


class ScreenVideoTrack(MediaStreamTrack):
    """WebRTC `MediaStreamTrack` streaming desktop captures into `aiortc`."""

    kind = "video"

    def __init__(self, engine: ScreenCaptureEngine, enabled_check: Optional[Any] = None) -> None:
        """Initialize the WebRTC video track backed by `ScreenCaptureEngine`."""
        super().__init__()
        self.engine = engine
        self.enabled_check = enabled_check
        self._start_time: Optional[float] = None
        self._timestamp = 0
        self._clock_rate = 90000

    async def recv(self) -> Any:
        """Produce the next paced `av.VideoFrame` for the WebRTC video encoder."""
        if av is None:
            raise RuntimeError("PyAV (`av`) is required to stream WebRTC video tracks")

        fps = max(1, self.engine.fps)
        pts_step = int(self._clock_rate / fps)

        if self._start_time is None:
            self._start_time = time.monotonic()
        else:
            self._timestamp += pts_step
            target_time = self._start_time + (self._timestamp / self._clock_rate)
            delay = target_time - time.monotonic()
            if delay > 0:
                await asyncio.sleep(delay)

        # When screen view is toggled off mid-session, emit a clean privacy-blank frame
        # instead of tearing down the WebRTC transceiver.
        if self.enabled_check is not None and not self.enabled_check():
            blank = np.zeros((360, 640, 3), dtype=np.uint8)
            frame = av.VideoFrame.from_ndarray(blank, format="rgb24")
        else:
            rgb = await asyncio.to_thread(self.engine.capture_rgb_array)
            frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")

        frame.pts = self._timestamp
        frame.time_base = Fraction(1, self._clock_rate)
        return frame
