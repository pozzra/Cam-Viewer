"""OS-level mouse, keyboard, and media/presentation input injection controller.

Translates normalized remote coordinates (`0.0 <= x <= 1.0`, `0.0 <= y <= 1.0`)
and touch/trackpad gestures into accurate host OS pointer and keyboard events
scaled to the currently active monitor's bounds.
"""

from __future__ import annotations

import ctypes
import logging
import os
import platform
from dataclasses import dataclass
from typing import Any, Dict, Tuple

from screen_capture import DisplayInfo, PermissionCheckResult

try:
    from pynput.keyboard import Controller as KeyboardController
    from pynput.keyboard import Key
    from pynput.mouse import Button
    from pynput.mouse import Controller as MouseController
except Exception:  # pragma: no cover - headless Linux without X DISPLAY
    KeyboardController = None  # type: ignore
    MouseController = None  # type: ignore
    Key = None  # type: ignore
    Button = None  # type: ignore

logger = logging.getLogger("remote_d2d.input_controller")


def check_input_permission() -> PermissionCheckResult:
    """Verify OS input-injection privileges and return actionable instructions."""
    sys_name = platform.system().lower()
    if sys_name == "darwin":
        # macOS Accessibility trust check via ApplicationServices AXIsProcessTrusted.
        try:
            app_services = ctypes.CDLL(
                "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
            )
            trusted = bool(app_services.AXIsProcessTrusted())
        except Exception:
            trusted = False
        return PermissionCheckResult(
            granted=trusted,
            platform="macos",
            instructions=(
                "macOS Accessibility: Open System Settings -> Privacy & Security -> Accessibility, "
                "and grant permission to Terminal / Python / RemoteD2D for remote mouse & keyboard control."
            ),
        )

    if sys_name == "windows":
        return PermissionCheckResult(
            granted=True,
            platform="windows",
            instructions=(
                "Windows: Standard input injection is active. Elevated windows (Task Manager, UAC) "
                "ignore non-elevated SendInput unless the agent is run as Administrator."
            ),
        )

    session_type = os.environ.get("XDG_SESSION_TYPE", "x11").lower()
    if session_type == "wayland":
        return PermissionCheckResult(
            granted=False,
            platform="linux",
            instructions=(
                "Linux Wayland: `pynput` relies on X11/XTest. Run under an X11 session or configure "
                "a uinput/libei helper for Wayland-native input injection."
            ),
        )

    return PermissionCheckResult(
        granted=MouseController is not None,
        platform="linux",
        instructions="Linux X11: Input injection ready via XTest.",
    )


def scale_normalized_coordinates(x_norm: float, y_norm: float, display: DisplayInfo) -> Tuple[int, int]:
    """Map normalized `[0.0, 1.0]` coordinates onto absolute multi-monitor pixel coordinates."""
    clamped_x = min(max(float(x_norm), 0.0), 1.0)
    clamped_y = min(max(float(y_norm), 0.0), 1.0)

    abs_x = display.left + int(round(clamped_x * max(display.width - 1, 1)))
    abs_y = display.top + int(round(clamped_y * max(display.height - 1, 1)))
    return abs_x, abs_y


@dataclass
class InputController:
    """Executes pointer, scroll, drag, keyboard, and RPC media/presentation actions."""

    def __post_init__(self) -> None:
        self._mouse = MouseController() if MouseController else None
        self._keyboard = KeyboardController() if KeyboardController else None
        self._dragging = False

    def handle_realtime_event(self, event: Dict[str, Any], display: DisplayInfo) -> None:
        """Dispatch a low-latency event received over the `input-realtime` DataChannel."""
        if not self._mouse or not self._keyboard or not Button or not Key:
            logger.debug("Input controllers unavailable in current environment.")
            return

        kind = str(event.get("kind", "")).lower()

        if kind in {"move", "pointer_move"}:
            x, y = scale_normalized_coordinates(event.get("x", 0.5), event.get("y", 0.5), display)
            self._mouse.position = (x, y)
            return

        if kind in {"tap", "left_click", "click"}:
            if "x" in event and "y" in event:
                self._mouse.position = scale_normalized_coordinates(event["x"], event["y"], display)
            btn = self._resolve_button(event.get("button", "left"))
            count = int(event.get("count", 1))
            self._mouse.click(btn, max(1, min(count, 3)))
            return

        if kind in {"right_click", "two_finger_tap"}:
            if "x" in event and "y" in event:
                self._mouse.position = scale_normalized_coordinates(event["x"], event["y"], display)
            self._mouse.click(Button.right, 1)
            return

        if kind == "double_click":
            if "x" in event and "y" in event:
                self._mouse.position = scale_normalized_coordinates(event["x"], event["y"], display)
            self._mouse.click(Button.left, 2)
            return

        if kind == "mouse_down":
            if "x" in event and "y" in event:
                self._mouse.position = scale_normalized_coordinates(event["x"], event["y"], display)
            self._mouse.press(self._resolve_button(event.get("button", "left")))
            self._dragging = True
            return

        if kind == "mouse_up":
            if "x" in event and "y" in event:
                self._mouse.position = scale_normalized_coordinates(event["x"], event["y"], display)
            self._mouse.release(self._resolve_button(event.get("button", "left")))
            self._dragging = False
            return

        if kind == "scroll":
            dx = float(event.get("dx", 0.0))
            dy = float(event.get("dy", 0.0))
            self._mouse.scroll(dx, dy)
            return

        if kind == "text":
            text = str(event.get("text", ""))
            if text:
                self._keyboard.type(text)
            return

        if kind in {"key_tap", "key_down", "key_up"}:
            key_obj = self._resolve_key(str(event.get("key", "")))
            if key_obj is None:
                return
            if kind == "key_tap":
                self._keyboard.press(key_obj)
                self._keyboard.release(key_obj)
            elif kind == "key_down":
                self._keyboard.press(key_obj)
            else:
                self._keyboard.release(key_obj)

    def handle_control_command(self, action: str, params: Dict[str, Any]) -> bool:
        """Handle high-level remote media/presentation commands from `control-reliable`."""
        if not self._keyboard or not Key:
            return False

        mapping = {
            "media_play_pause": getattr(Key, "media_play_pause", Key.space),
            "media_next": getattr(Key, "media_next", Key.right),
            "media_prev": getattr(Key, "media_previous", Key.left),
            "volume_up": getattr(Key, "media_volume_up", None),
            "volume_down": getattr(Key, "media_volume_down", None),
            "volume_mute": getattr(Key, "media_volume_mute", None),
            "slide_next": Key.right,
            "slide_prev": Key.left,
            "escape": Key.esc,
            "enter": Key.enter,
        }

        if action == "hotkey":
            keys = [self._resolve_key(str(k)) for k in params.get("keys", [])]
            valid = [k for k in keys if k is not None]
            if not valid:
                return False
            for k in valid:
                self._keyboard.press(k)
            for k in reversed(valid):
                self._keyboard.release(k)
            return True

        target_key = mapping.get(action)
        if target_key is None:
            return False
        self._keyboard.press(target_key)
        self._keyboard.release(target_key)
        return True

    def release_stuck_buttons(self) -> None:
        """Ensure held mouse buttons are released when a remote session terminates."""
        if self._dragging and self._mouse and Button:
            try:
                self._mouse.release(Button.left)
            except Exception:
                pass
            self._dragging = False

    def _resolve_button(self, name: Any) -> Any:
        """Map string button names (`left`, `right`, `middle`) to `pynput.mouse.Button`."""
        normalized = str(name).lower()
        if normalized == "right":
            return Button.right
        if normalized == "middle":
            return Button.middle
        return Button.left

    def _resolve_key(self, raw_key: str) -> Any:
        """Resolve a key name (e.g. `enter`, `ctrl`, `a`) to a `pynput.keyboard.Key` or char."""
        if not raw_key or not Key:
            return None
        lowered = raw_key.strip().lower()
        special_keys = {
            "enter": Key.enter,
            "return": Key.enter,
            "backspace": Key.backspace,
            "tab": Key.tab,
            "space": Key.space,
            "esc": Key.esc,
            "escape": Key.esc,
            "up": Key.up,
            "down": Key.down,
            "left": Key.left,
            "right": Key.right,
            "home": Key.home,
            "end": Key.end,
            "page_up": Key.page_up,
            "page_down": Key.page_down,
            "delete": Key.delete,
            "shift": Key.shift,
            "ctrl": Key.ctrl,
            "control": Key.ctrl,
            "alt": Key.alt,
            "cmd": Key.cmd,
            "meta": Key.cmd,
            "super": Key.cmd,
        }
        if lowered in special_keys:
            return special_keys[lowered]
        if len(raw_key) == 1:
            return raw_key
        return getattr(Key, lowered, None)
