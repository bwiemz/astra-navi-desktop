#!/usr/bin/env python3
"""AI-chan's hands in other programs.

A small helper the app starts when she needs to work a program the way a person does.
It does three things, each asked for by one line of JSON on standard input and answered
by one line on standard output:

- reads a window's controls (buttons, menus, fields) through the desktop's
  accessibility service, and presses them or fills them in;
- moves a virtual pointer and presses virtual keys, for programs that do not describe
  their controls;
- listens for the window manager telling it which window is in front, so the app can
  follow that without anything being written to the system log.

It decides nothing. Every rule about what she may touch lives in the app; this only
carries out single steps. It uses nothing outside the Python standard library except
the desktop's own accessibility bindings (python-gobject), and works without those,
with the pointer and keyboard only.
"""

# The accessibility bindings (gi) ship no type information, so nearly every value that
# comes back from them is "Any", and the kernel calls below return values there is
# nothing to do with. Those reports would bury the ones worth reading, so they are off
# for this file only; everything else the type checker says still applies.
# pyright: reportAny=false, reportExplicitAny=false, reportUnusedCallResult=false
# pyright: reportUnknownMemberType=false, reportUnknownVariableType=false
# pyright: reportUnknownArgumentType=false

from __future__ import annotations

import contextlib
import fcntl
import hashlib
import importlib
import json
import os
import struct
import sys
import time
import warnings
from collections.abc import Callable, Iterable, Iterator
from typing import Any

# The bindings mark some calls as old; they are the ones every toolkit still answers.
warnings.filterwarnings("ignore", category=DeprecationWarning)

# The desktop's accessibility bindings come without type information and may be missing
# altogether, so they are loaded by name and held as plain objects. A type checker can
# therefore say little about the calls made on them below; what they do is covered by
# the runs in scripts/test-desktop.sh instead.
Atspi: Any = None
Gio: Any = None
GLib: Any = None
gi_problem = ""
try:
    gi = importlib.import_module("gi")
    gi.require_version("Atspi", "2.0")
    Atspi = importlib.import_module("gi.repository.Atspi")
    Gio = importlib.import_module("gi.repository.Gio")
    GLib = importlib.import_module("gi.repository.GLib")
except Exception as error:  # noqa: BLE001 - any failure here just means "no accessibility"
    gi_problem = str(error)
HAVE_GI: bool = GLib is not None
GI_PROBLEM: str = gi_problem


def say(message: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
    sys.stdout.flush()


class Refused(Exception):
    """Something she asked for cannot be done; the message is for her to read."""


# When the app stops waiting for the request being handled (seconds since 1970), or 0.
deadline = 0.0


def still_wanted() -> None:
    """Called just before anything is pressed, typed or clicked. A step the app has
    already given up on (and told her had failed) must not happen late."""
    if deadline and time.time() > deadline:
        raise Refused("LATE")


# ---------------------------------------------------------------- virtual input

EV_SYN, EV_KEY, EV_REL, EV_ABS, EV_MSC = 0, 1, 2, 3, 4
MSC_SCAN = 4
SYN_REPORT = 0
REL_WHEEL = 8
ABS_X, ABS_Y = 0, 1
BTN_LEFT, BTN_RIGHT, BTN_MIDDLE = 0x110, 0x111, 0x112
ABS_MAX = 32767
BUS_VIRTUAL = 0x06

UI_DEV_CREATE = 0x5501
UI_DEV_DESTROY = 0x5502
UI_DEV_SETUP = 0x405C5503
UI_ABS_SETUP = 0x401C5504
UI_SET_EVBIT = 0x40045564
UI_SET_KEYBIT = 0x40045565
UI_SET_RELBIT = 0x40045566
UI_SET_ABSBIT = 0x40045567
UI_SET_MSCBIT = 0x40045568

# Keys by the names she uses. These are positions on the keyboard, so letters assume the
# usual QWERTY arrangement; the named keys (enter, tab, arrows) are the same everywhere.
KEYS: dict[str, int] = {
    "esc": 1, "escape": 1, "1": 2, "2": 3, "3": 4, "4": 5, "5": 6, "6": 7, "7": 8, "8": 9,
    "9": 10, "0": 11, "minus": 12, "-": 12, "equal": 13, "=": 13, "backspace": 14, "tab": 15,
    "q": 16, "w": 17, "e": 18, "r": 19, "t": 20, "y": 21, "u": 22, "i": 23, "o": 24, "p": 25,
    "[": 26, "]": 27, "enter": 28, "return": 28, "ctrl": 29, "control": 29, "a": 30, "s": 31,
    "d": 32, "f": 33, "g": 34, "h": 35, "j": 36, "k": 37, "l": 38, ";": 39, "'": 40, "`": 41,
    "shift": 42, "\\": 43, "z": 44, "x": 45, "c": 46, "v": 47, "b": 48, "n": 49, "m": 50,
    ",": 51, ".": 52, "/": 53, "alt": 56, "space": 57, "f1": 59, "f2": 60, "f3": 61,
    "f4": 62, "f5": 63, "f6": 64, "f7": 65, "f8": 66, "f9": 67, "f10": 68, "f11": 87,
    "f12": 88, "home": 102, "up": 103, "pageup": 104, "left": 105, "right": 106, "end": 107,
    "down": 108, "pagedown": 109, "insert": 110, "delete": 111, "del": 111, "super": 125,
    "meta": 125, "win": 125, "menu": 127,
}  # fmt: skip
MODIFIERS = {"ctrl", "control", "shift", "alt", "super", "meta", "win"}


class VirtualInput:
    """A pointer and a keyboard that exist only while she is working."""

    def __init__(self) -> None:
        self.pointer: int | None = None
        self.keyboard: int | None = None

    @staticmethod
    def _open() -> int:
        # For trying her out on a desktop someone is using: nothing is ever sent.
        if os.environ.get("AI_CHAN_NO_VIRTUAL_INPUT"):
            raise Refused(
                "The virtual pointer and keyboard are switched off for this run."
            )
        try:
            return os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
        except OSError as error:
            raise Refused(
                "This computer does not let her make a virtual pointer or keyboard "
                + f"(/dev/uinput: {error.strerror})."
            ) from error

    @staticmethod
    def _create(fd: int, name: str) -> None:
        setup = struct.pack(
            "HHHH80sI", BUS_VIRTUAL, 0x1209, 0xA1C4, 1, name.encode(), 0
        )
        fcntl.ioctl(fd, UI_DEV_SETUP, setup)
        fcntl.ioctl(fd, UI_DEV_CREATE)

    def _pointer(self) -> int:
        if self.pointer is None:
            fd = self._open()
            # Exactly these kinds of event, and exactly three buttons and two axes: that is
            # the shape the kernel knows as an "absolute mouse". With any other shape it
            # would also be offered to games as a joystick.
            for kind in (EV_KEY, EV_ABS, EV_REL, EV_MSC):
                fcntl.ioctl(fd, UI_SET_EVBIT, kind)
            fcntl.ioctl(fd, UI_SET_MSCBIT, MSC_SCAN)
            for button in (BTN_LEFT, BTN_RIGHT, BTN_MIDDLE):
                fcntl.ioctl(fd, UI_SET_KEYBIT, button)
            fcntl.ioctl(fd, UI_SET_RELBIT, REL_WHEEL)
            for axis in (ABS_X, ABS_Y):
                fcntl.ioctl(fd, UI_SET_ABSBIT, axis)
                # code, padding, then value, minimum, maximum, fuzz, flat, resolution
                fcntl.ioctl(
                    fd,
                    UI_ABS_SETUP,
                    struct.pack("HHiiiiii", axis, 0, 0, 0, ABS_MAX, 0, 0, 0),
                )
            self._create(fd, "AI-chan virtual pointer")
            self.pointer = fd
            time.sleep(0.7)  # the desktop needs a moment to notice a new device
        return self.pointer

    def _keyboard(self) -> int:
        if self.keyboard is None:
            fd = self._open()
            fcntl.ioctl(fd, UI_SET_EVBIT, EV_KEY)
            for code in set(KEYS.values()):
                fcntl.ioctl(fd, UI_SET_KEYBIT, code)
            self._create(fd, "AI-chan virtual keyboard")
            self.keyboard = fd
            time.sleep(0.7)
        return self.keyboard

    def arm(self) -> None:
        """Makes both devices now, so the first real step does not wait for them."""
        self._pointer()
        self._keyboard()

    @staticmethod
    def _send(fd: int, *events: tuple[int, int, int]) -> None:
        for kind, code, value in events:
            os.write(fd, struct.pack("llHHi", 0, 0, kind, code, value))
        os.write(fd, struct.pack("llHHi", 0, 0, EV_SYN, SYN_REPORT, 0))

    def move(self, x: float, y: float) -> None:
        fd = self._pointer()
        px = min(ABS_MAX, max(0, round(x * ABS_MAX)))
        py = min(ABS_MAX, max(0, round(y * ABS_MAX)))
        # Two reports: a device's very first position is sometimes taken as "no movement".
        self._send(fd, (EV_ABS, ABS_X, max(0, px - 1)), (EV_ABS, ABS_Y, py))
        time.sleep(0.02)
        self._send(fd, (EV_ABS, ABS_X, px), (EV_ABS, ABS_Y, py))
        time.sleep(0.05)

    def click(self, button: str, clicks: int) -> None:
        fd = self._pointer()
        code = {"left": BTN_LEFT, "right": BTN_RIGHT, "middle": BTN_MIDDLE}.get(button)
        if code is None:
            raise Refused(f'There is no "{button}" button.')
        for _ in range(max(1, min(3, clicks))):
            self._send(fd, (EV_KEY, code, 1))
            time.sleep(0.04)
            self._send(fd, (EV_KEY, code, 0))
            time.sleep(0.09)

    def scroll(self, notches: int) -> None:
        fd = self._pointer()
        step = -1 if notches > 0 else 1  # the wheel counts upward turns as positive
        for _ in range(min(40, abs(notches))):
            self._send(fd, (EV_REL, REL_WHEEL, step))
            time.sleep(0.02)

    def keys(self, combo: list[str], times: int) -> None:
        names = [name.strip().lower() for name in combo if name.strip()]
        unknown = [name for name in names if name not in KEYS]
        if unknown or not names:
            raise Refused(
                f'She has no key called "{unknown[0] if unknown else ""}". Keys are written '
                + 'like "ctrl+s", "enter", "alt+f4", "down".'
            )
        held = [KEYS[name] for name in names if name in MODIFIERS]
        tapped = [KEYS[name] for name in names if name not in MODIFIERS]
        fd = self._keyboard()
        try:
            for code in held:
                self._send(fd, (EV_KEY, code, 1))
                time.sleep(0.02)
            for _ in range(max(1, min(30, times))):
                # A combination of only modifiers ("super") is itself the key being tapped.
                for code in tapped or held[-1:]:
                    if tapped:
                        self._send(fd, (EV_KEY, code, 1))
                        time.sleep(0.03)
                        self._send(fd, (EV_KEY, code, 0))
                        time.sleep(0.03)
        finally:
            # Whatever happens, no key is left held down.
            for code in reversed(held):
                self._send(fd, (EV_KEY, code, 0))
                time.sleep(0.02)

    def close(self) -> None:
        for fd in (self.pointer, self.keyboard):
            if fd is not None:
                try:
                    fcntl.ioctl(fd, UI_DEV_DESTROY)
                    os.close(fd)
                except OSError:
                    pass
        self.pointer = None
        self.keyboard = None


# ---------------------------------------------------------------- accessibility

MAX_NODES = 4000
MAX_DEPTH = 40
MAX_LISTED = 70
MAX_VALUE_CHARS = 160
MAX_TEXT_CHARS = 1800

if HAVE_GI:
    R = Atspi.Role
    # What counts as a control she can use, and what she calls it.
    CONTROL_ROLES = {
        R.PUSH_BUTTON: "button", R.TOGGLE_BUTTON: "toggle", R.CHECK_BOX: "checkbox",
        R.RADIO_BUTTON: "radio", R.MENU: "menu", R.MENU_ITEM: "menu item",
        R.CHECK_MENU_ITEM: "menu item", R.RADIO_MENU_ITEM: "menu item", R.COMBO_BOX: "choice",
        R.TEXT: "field", R.ENTRY: "field", R.PASSWORD_TEXT: "password field",
        R.SPIN_BUTTON: "number field", R.SLIDER: "slider", R.LINK: "link", R.PAGE_TAB: "tab",
        R.LIST_ITEM: "list item", R.TREE_ITEM: "list item", R.TABLE_CELL: "cell",
        R.ICON: "icon", R.PUSH_BUTTON_MENU: "button", R.SWITCH: "switch",
    }  # fmt: skip
    FIELD_ROLES = {R.TEXT, R.ENTRY, R.SPIN_BUTTON, R.PARAGRAPH, R.DOCUMENT_TEXT}
    TEXT_ROLES = {
        R.LABEL, R.STATIC, R.PARAGRAPH, R.HEADING, R.STATUS_BAR, R.ALERT, R.NOTIFICATION,
        R.DOCUMENT_TEXT, R.TEXT,
    }  # fmt: skip
    WINDOW_ROLES = {R.FRAME, R.DIALOG, R.WINDOW, R.ALERT, R.FILE_CHOOSER}
    # Tried in this order; the first one a control offers is what "press" does to it.
    PRESSING = (
        "press",
        "click",
        "activate",
        "toggle",
        "select",
        "jump",
        "open",
        "trigger",
    )


def fold(text: str) -> str:
    """Lower case, with the '&' and '…' that toolkits put in button names taken out."""
    return " ".join(
        text.replace("&", "").replace("…", "").replace("...", "").casefold().split()
    )


class Controls:
    """Reads and works a window's controls through the accessibility service."""

    def __init__(self) -> None:
        self.ready: bool = False
        self.enabled_by_us: bool = False
        # The controls last listed, by the number she was shown, so "the third one" works.
        self.listed: dict[int, Any] = {}
        # The program that list came from. A number means nothing in any other.
        self.listed_pid: int = -1
        self.inited: bool = False

    def prepare(self) -> None:
        if not HAVE_GI:
            raise Refused(
                "The desktop's accessibility bindings (python-gobject, at-spi2-core) are not "
                + f"installed, so she cannot read programs' controls ({GI_PROBLEM})."
            )
        if self.ready:
            return
        self._switch_on()
        if not self.inited:
            Atspi.init()
            # A program that has hung must not hang her with it.
            Atspi.set_timeout(1500, 4000)
            self.inited = True
        self.ready = True

    def _status(self) -> Any:
        return Gio.DBusProxy.new_for_bus_sync(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.NONE,
            None,
            "org.a11y.Bus",
            "/org/a11y/bus",
            "org.freedesktop.DBus.Properties",
            None,
        )

    def _switch_on(self) -> None:
        """Programs only describe their controls while the desktop says someone is reading."""
        if os.environ.get("AT_SPI_BUS_ADDRESS"):
            return
        # The app holds the switch for the whole time this helper works, and puts it back itself.
        if os.environ.get("ASTRA_NAVI_A11Y_SWITCH_OWNED"):
            return
        # Without the switch, toolkits that are always on still work, so a failure here is let pass.
        with contextlib.suppress(Exception):
            status = self._status()
            reply = status.call_sync(
                "Get",
                GLib.Variant("(ss)", ("org.a11y.Status", "IsEnabled")),
                Gio.DBusCallFlags.NONE,
                2000,
                None,
            )
            if reply.unpack()[0]:
                return
            status.call_sync(
                "Set",
                GLib.Variant(
                    "(ssv)", ("org.a11y.Status", "IsEnabled", GLib.Variant("b", True))
                ),
                Gio.DBusCallFlags.NONE,
                2000,
                None,
            )
            self.enabled_by_us = True
            time.sleep(
                1.2
            )  # running programs wake their descriptions up on this signal

    def switch_off(self) -> None:
        if os.environ.get("ASTRA_NAVI_A11Y_SWITCH_OWNED"):
            return
        if not self.enabled_by_us:
            return
        with contextlib.suppress(Exception):
            self._status().call_sync(
                "Set",
                GLib.Variant(
                    "(ssv)", ("org.a11y.Status", "IsEnabled", GLib.Variant("b", False))
                ),
                Gio.DBusCallFlags.NONE,
                2000,
                None,
            )
        self.enabled_by_us = False
        # Next time she needs controls the switch is looked at again, and put back on.
        self.ready = False

    # ----- finding things

    def _window(self, pid: int, title: str) -> Any | None:
        """The accessible window of the program with this process id, best match by title."""
        # Without a real process id there is no telling whose window this is: an id of -1
        # is also what a program that does not answer reports.
        if pid <= 0:
            return None
        desktop = Atspi.get_desktop(0)
        wanted = fold(title)
        best: tuple[int, Any] | None = None
        for _attempt in range(4):
            for index in range(desktop.get_child_count()):
                try:
                    app = desktop.get_child_at_index(index)
                    if app is None or app.get_process_id() != pid:
                        continue
                    for child_index in range(app.get_child_count()):
                        window = app.get_child_at_index(child_index)
                        if window is None:
                            continue
                        name = fold(window.get_name() or "")
                        states = window.get_state_set()
                        score = 1
                        if states.contains(Atspi.StateType.SHOWING):
                            score += 2
                        if states.contains(Atspi.StateType.ACTIVE):
                            score += 3
                        if name and name == wanted:
                            score += 10
                        elif name and (name in wanted or wanted in name):
                            score += 5
                        if best is None or score > best[0]:
                            best = (score, window)
                except GLib.Error:
                    continue
            if best is not None:
                break
            time.sleep(
                0.4
            )  # a program that was just told to describe itself may need a moment
        return None if best is None else best[1]

    @staticmethod
    def _states(node: Any) -> Any:
        return node.get_state_set()

    @staticmethod
    def _label(node: Any) -> str:
        """A control's name; a field often has none of its own and is named by its label."""
        name = (node.get_name() or "").strip()
        if name:
            return name
        try:
            for relation in node.get_relation_set() or []:
                if relation.get_relation_type() == Atspi.RelationType.LABELLED_BY:
                    target = relation.get_target(0)
                    if target is not None and target.get_name():
                        return target.get_name().strip()
        except GLib.Error:
            pass
        return (node.get_description() or "").strip()

    @staticmethod
    def _value(node: Any, role: Any) -> str | None:
        if role == Atspi.Role.PASSWORD_TEXT:
            return None  # never read, whatever the program would hand over
        try:
            if node.get_text_iface() is not None and role in FIELD_ROLES | {
                Atspi.Role.COMBO_BOX
            }:
                count = Atspi.Text.get_character_count(node)
                text = Atspi.Text.get_text(node, 0, min(count, MAX_VALUE_CHARS))
                return text + ("…" if count > MAX_VALUE_CHARS else "")
            if node.get_value_iface() is not None and role in (
                Atspi.Role.SLIDER,
                Atspi.Role.SPIN_BUTTON,
            ):
                return f"{Atspi.Value.get_current_value(node):g}"
        except GLib.Error:
            pass
        return None

    def _walk(self, root: Any) -> list[tuple[Any, Any, int]]:
        """Every node under a window as (node, role, depth), within a fixed budget."""
        found: list[tuple[Any, Any, int]] = []
        stack: list[tuple[Any, int]] = [(root, 0)]
        while stack and len(found) < MAX_NODES:
            node, depth = stack.pop()
            try:
                role = node.get_role()
                found.append((node, role, depth))
                if depth >= MAX_DEPTH:
                    continue
                count = min(node.get_child_count(), 400)
                for index in range(count - 1, -1, -1):
                    child = node.get_child_at_index(index)
                    if child is not None:
                        stack.append((child, depth + 1))
            except GLib.Error:
                continue
        return found

    def _describe(self, number: int, node: Any, role: Any) -> dict[str, Any]:
        states = self._states(node)
        entry: dict[str, Any] = {
            "n": number,
            "kind": CONTROL_ROLES.get(role, node.get_role_name()),
            "name": self._label(node)[:120],
        }
        value = self._value(node, role)
        if value:
            entry["value"] = value
        if states.contains(Atspi.StateType.CHECKED):
            entry["on"] = True
        elif role in (
            Atspi.Role.CHECK_BOX,
            Atspi.Role.TOGGLE_BUTTON,
            Atspi.Role.SWITCH,
            Atspi.Role.RADIO_BUTTON,
        ):
            entry["on"] = False
        if states.contains(Atspi.StateType.SELECTED):
            entry["selected"] = True
        if not states.contains(Atspi.StateType.ENABLED):
            entry["greyed"] = True
        if states.contains(Atspi.StateType.FOCUSED):
            entry["focused"] = True
        if not states.contains(Atspi.StateType.SHOWING):
            entry["hidden"] = True
        with contextlib.suppress(GLib.Error):
            if node.get_component_iface() is not None:
                ext = Atspi.Component.get_extents(node, Atspi.CoordType.SCREEN)
                if ext.width > 0 and ext.height > 0:
                    entry["rect"] = {
                        "x": int(ext.x),
                        "y": int(ext.y),
                        "width": int(ext.width),
                        "height": int(ext.height),
                    }
        return entry

    def _open_window(self, pid: int, title: str) -> Any:
        self.prepare()
        window = self._window(pid, title)
        if window is None:
            raise Refused("BARE")
        try:
            window.clear_cache_single()
        except (AttributeError, GLib.Error):
            pass
        return window

    def list(self, pid: int, title: str, words: str) -> dict[str, Any]:
        window = self._open_window(pid, title)
        nodes = self._walk(window)
        wanted = fold(words).split()
        self.listed = {}
        self.listed_pid = pid
        controls: list[dict[str, Any]] = []
        texts: list[str] = []
        text_chars = 0
        total = 0
        for node, role, _depth in nodes:
            try:
                states = self._states(node)
                showing = states.contains(Atspi.StateType.SHOWING)
                if role in CONTROL_ROLES:
                    name = self._label(node)
                    # A nameless control cannot be asked for by name; fields are the exception.
                    if (
                        not name
                        and role not in FIELD_ROLES
                        and role != Atspi.Role.PASSWORD_TEXT
                    ):
                        continue
                    if wanted:
                        if not all(word in fold(name) for word in wanted):
                            continue
                    elif not showing:
                        continue
                    total += 1
                    if len(controls) < MAX_LISTED:
                        number = len(controls) + 1
                        self.listed[number] = node
                        controls.append(self._describe(number, node, role))
                elif (
                    role in TEXT_ROLES
                    and showing
                    and not wanted
                    and text_chars < MAX_TEXT_CHARS
                ):
                    text = (node.get_name() or "").strip()
                    if not text and node.get_text_iface() is not None:
                        count = Atspi.Text.get_character_count(node)
                        text = Atspi.Text.get_text(node, 0, min(count, 400)).strip()
                    if text and text not in texts:
                        texts.append(text[:400])
                        text_chars += len(text[:400])
            except GLib.Error:
                continue
        answer: dict[str, Any] = {
            "window": (window.get_name() or "")[:160],
            "controls": controls,
            "more": max(0, total - len(controls)),
            "text": texts,
            "nodes": len(nodes),
        }
        # Where the window's own accessible puts its corner. On KDE Wayland that is
        # (0, 0) while the controls are window-relative; the caller needs both.
        with contextlib.suppress(GLib.Error):
            if window.get_component_iface() is not None:
                ext = Atspi.Component.get_extents(window, Atspi.CoordType.SCREEN)
                if ext.width > 0 and ext.height > 0:
                    answer["frame"] = {"x": int(ext.x), "y": int(ext.y)}
        # Which toolkit drew the window: GTK 4 reports no usable positions on Wayland.
        with contextlib.suppress(Exception):  # any failure just omits toolkit
            app = window.get_application()
            if app is not None:
                tk_name = app.get_toolkit_name() or ""
                tk_version = app.get_toolkit_version() or ""
                if tk_name and tk_version:
                    answer["toolkit"] = {
                        "name": str(tk_name),
                        "version": str(tk_version),
                    }
        return answer

    def _find(
        self, pid: int, title: str, name: str, number: int | None, fields: bool
    ) -> Any:
        if number is not None:
            # A number only stands for something in the list made for this same program.
            node = self.listed.get(number) if self.listed_pid == pid else None
            try:
                # Cut as `_describe` cut it: the name sent back is the one shown.
                listed_name = (
                    fold(self._label(node)[:120]) if node is not None else None
                )
                same_program = node is not None and node.get_process_id() == pid
            except GLib.Error as error:
                raise Refused(
                    "That window has changed. List its controls again."
                ) from error
            # A number given together with a name is only a hint: the name decides, so a
            # list that has since changed cannot make her press something else.
            if name and listed_name != fold(name):
                number = None
            elif node is None or not same_program:
                raise Refused(
                    f"There is no number {number} in the last list for that window. "
                    + "List its controls again."
                )
            else:
                return node
        window = self._open_window(pid, title)
        wanted = fold(name)
        # Each candidate as (exact, usable now, closeness, node, role); the best sorts first.
        ranked: list[tuple[bool, bool, int, Any, Any]] = []
        for node, role, _depth in self._walk(window):
            try:
                if fields:
                    editable = self._states(node).contains(Atspi.StateType.EDITABLE)
                    if not editable and role not in (
                        Atspi.Role.ENTRY,
                        Atspi.Role.PASSWORD_TEXT,
                        Atspi.Role.SPIN_BUTTON,
                    ):
                        continue
                elif role not in CONTROL_ROLES:
                    continue
                label = fold(self._label(node))
                states = self._states(node)
                usable = states.contains(Atspi.StateType.SHOWING) and states.contains(
                    Atspi.StateType.ENABLED
                )
                exact = False
                if fields and not wanted:
                    # No name given: the field being typed in, or the only one there is.
                    closeness = 30 if states.contains(Atspi.StateType.FOCUSED) else 10
                elif not label or not wanted:
                    continue
                elif label == wanted:
                    exact, closeness = True, 100
                elif len(wanted) < 3:
                    continue  # "7" or "+" must be the whole name, or it matches half the window
                elif label.startswith(wanted):
                    closeness = 60
                elif all(word in label.split() for word in wanted.split()):
                    closeness = 45
                elif wanted in label:
                    closeness = 30
                else:
                    continue
                ranked.append((exact, usable, closeness, node, role))
            except GLib.Error:
                continue
        if not ranked:
            raise Refused("NOMATCH")
        ranked.sort(key=lambda entry: (not entry[0], not entry[1], -entry[2]))
        exact_matches = [entry for entry in ranked if entry[0]]
        if not fields:
            # A control is only pressed on its whole name. What she was allowed to do was
            # decided from the name she gave; a name that merely resembles a control's
            # ("mess" for "Send message") must not be turned into a press of it. The
            # near misses are handed back so she can ask again by the real name.
            if not exact_matches:
                near = [entry for entry in ranked if entry[1]][:8]
                if not near:
                    raise Refused("NOMATCH")
                self._remember(pid, near)
                raise Refused(
                    "CLOSEST " + json.dumps(self._choices(near), ensure_ascii=False)
                )
            top = [entry for entry in exact_matches if entry[1] == exact_matches[0][1]]
        else:
            top = [entry for entry in ranked if entry[:3] == ranked[0][:3]]
        if len(top) > 1:
            self._remember(pid, top[:12])
            raise Refused(
                "SEVERAL " + json.dumps(self._choices(top[:12]), ensure_ascii=False)
            )
        return top[0][3]

    def _remember(
        self, pid: int, entries: list[tuple[bool, bool, int, Any, Any]]
    ) -> None:
        self.listed = {index: entry[3] for index, entry in enumerate(entries, start=1)}
        self.listed_pid = pid

    def _choices(
        self, entries: list[tuple[bool, bool, int, Any, Any]]
    ) -> list[dict[str, Any]]:
        return [
            self._describe(index, entry[3], entry[4])
            for index, entry in enumerate(entries, start=1)
        ]

    def press(
        self, pid: int, title: str, name: str, number: int | None, rehearse: bool
    ) -> dict[str, Any]:
        node = self._find(pid, title, name, number, fields=False)
        role = node.get_role()
        what = {
            "kind": CONTROL_ROLES.get(role, node.get_role_name()),
            "name": self._label(node)[:120],
        }
        if not self._states(node).contains(Atspi.StateType.ENABLED):
            raise Refused(
                f'The {what["kind"]} "{what["name"]}" is greyed out right now.'
            )
        if rehearse:
            return {"pressed": what, "rehearsed": True}
        done = False
        if node.get_action_iface() is not None:
            names = [
                (Atspi.Action.get_action_name(node, index) or "").casefold()
                for index in range(Atspi.Action.get_n_actions(node))
            ]
            for wanted in PRESSING:
                if wanted in names:
                    still_wanted()
                    done = Atspi.Action.do_action(node, names.index(wanted))
                    break
            else:
                usable = [
                    index
                    for index, action in enumerate(names)
                    if action not in ("setfocus", "showmenu")
                ]
                if usable:
                    still_wanted()
                    done = Atspi.Action.do_action(node, usable[0])
        if not done:
            parent = node.get_parent()
            if parent is not None and parent.get_selection_iface() is not None:
                done = Atspi.Selection.select_child(parent, node.get_index_in_parent())
        if not done:
            raise Refused(
                f'The {what["kind"]} "{what["name"]}" cannot be pressed this way.'
            )
        time.sleep(0.25)
        after: dict[str, Any] = {"pressed": what}
        try:
            states = self._states(node)
            if role in (
                Atspi.Role.CHECK_BOX,
                Atspi.Role.TOGGLE_BUTTON,
                Atspi.Role.SWITCH,
                Atspi.Role.RADIO_BUTTON,
                Atspi.Role.CHECK_MENU_ITEM,
            ):
                after["on"] = states.contains(Atspi.StateType.CHECKED)
        except GLib.Error:
            pass  # the control went away with the window it closed
        return after

    def fill(
        self,
        pid: int,
        title: str,
        name: str,
        number: int | None,
        text: str,
        rehearse: bool,
    ) -> dict[str, Any]:
        node = self._find(pid, title, name, number, fields=True)
        role = node.get_role()
        label = self._label(node)[:120]
        if role == Atspi.Role.PASSWORD_TEXT:
            raise Refused(
                "That is a password field. She does not type passwords; Captain does."
            )
        # Filling in replaces everything that was there. For a one-line field that is the
        # point; for a document it would wipe the user's work.
        if self._states(node).contains(Atspi.StateType.MULTI_LINE) or role in (
            Atspi.Role.DOCUMENT_TEXT,
            Atspi.Role.PARAGRAPH,
        ):
            raise Refused(
                f'"{label}" is a document or a large text box, not a field. Filling it in would replace everything in it. To add text there, click in it and use type.'
            )
        if node.get_editable_text_iface() is None:
            raise Refused(
                f'The field "{label}" cannot be filled in this way. Click it and use type instead.'
            )
        if rehearse:
            return {"filled": label, "rehearsed": True}
        still_wanted()
        if not Atspi.EditableText.set_text_contents(node, text):
            count = (
                Atspi.Text.get_character_count(node)
                if node.get_text_iface() is not None
                else 0
            )
            if count:
                Atspi.EditableText.delete_text(node, 0, count)
            if not Atspi.EditableText.insert_text(node, 0, text, len(text.encode())):
                raise Refused(f'The field "{label}" would not take the text.')
        time.sleep(0.15)
        return {"filled": label, "now": self._value(node, role) or ""}


# ---------------------------------------------------------------- window watch

WATCH_PATH = "/Watch"
WATCH_INTERFACE = "moe.aichan.Watch"
WATCH_XML = f"""
<node>
  <interface name="{WATCH_INTERFACE}">
    <method name="Seen"><arg type="s" name="what" direction="in"/></method>
  </interface>
</node>
"""


class WindowWatch:
    """Receives the window manager's word on which window is in front."""

    def __init__(self) -> None:
        self.connection: Any = None
        self.registration: int = 0

    def start(self) -> str:
        if not HAVE_GI:
            raise Refused(
                "Following the window in front needs python-gobject, which is not installed."
            )
        if self.connection is None:
            self.connection = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        if not self.registration:
            info = Gio.DBusNodeInfo.new_for_xml(WATCH_XML)
            self.registration = self.connection.register_object(
                WATCH_PATH, info.interfaces[0], self._called, None, None
            )
        return self.connection.get_unique_name()

    def _from_window_manager(self, sender: str) -> bool:
        """True when the caller is the window manager. Any program on the session bus can
        call this object; only the window manager's word on what is in front is taken."""
        try:
            owner = self.connection.call_sync(
                "org.freedesktop.DBus",
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus",
                "GetNameOwner",
                GLib.Variant("(s)", ("org.kde.KWin",)),
                None,
                Gio.DBusCallFlags.NONE,
                1000,
                None,
            ).unpack()[0]
        except GLib.Error:
            return False
        return bool(owner) and owner == sender

    def _called(
        self,
        _connection: Any,
        sender: str,
        _path: str,
        _interface: str,
        method: str,
        parameters: Any,
        invocation: Any,
    ) -> None:
        if method == "Seen" and self._from_window_manager(sender):
            try:
                seen = json.loads(parameters.unpack()[0])
                if isinstance(seen, dict):
                    say({"event": "window", "seen": seen})
            except (ValueError, TypeError):
                pass
        invocation.return_value(None)

    def stop(self) -> None:
        if self.connection is not None and self.registration:
            self.connection.unregister_object(self.registration)
        self.registration = 0


# ---------------------------------------------------------------- the selection he made

# The most characters of a selection that ever go back. One more than the app keeps, so a
# caller can tell the text was cut without being sent the rest.
SELECTION_LIMIT = 4001
# The most accessibility objects looked at when a program has to be walked for its selection.
SELECTION_WALK = 2000
OBJECT_REPLACEMENT = "\ufffc"
GRID_CHUNK = 2048
# The most cells of the grid ever looked at, however many are selected.
GRID_REACH = SELECTION_LIMIT * 50
# The most objects a selection's place may name, the deepest one, and the longest its place
# may take to read (seconds). Past any of them it has no place, and is shown as approximate.
PLACE_SPANS = 64
PLACE_DEPTH = 100
PLACE_SECONDS = 2.0
# How far a range's box may stick out of its object's own box (rounding).
BOX_SLACK = 2


def konsole_selection_cut(
    text_at: Callable[[int, int], str], start: int, end: int, width: int = 0
) -> tuple[str, bool]:
    """The text of cells start up to end of Konsole's padded grid, rows right-trimmed and
    joined by newlines, and whether it was cut short. `text_at(i, j)` reads cells i..j:
    one character past j, as Konsole's get_text does, so the last wanted cell is end - 1.
    Blank cells read as newlines. With the row width (cells a row) rows are cut exactly
    and blank lines kept; without it a run of blank cells is taken as the end of a row
    (blank lines are dropped). Stops once more than SELECTION_LIMIT characters are in
    hand, so a huge selection reads only the rows it can show."""
    rows: list[str] = []
    size = 0
    more = False
    if width > 0:
        row = start // width
        while row * width < end:
            if size > SELECTION_LIMIT or row * width - start > GRID_REACH:
                more = True
                break
            first, last = max(start, row * width), min(end, (row + 1) * width)
            line = text_at(first, last - 1).replace("\n", " ")[: last - first]
            line = line.rstrip()
            rows.append(line)
            size += len(line) + 1
            row += 1
    else:
        cell = start
        carried = ""
        while cell < end:
            if size > SELECTION_LIMIT or cell - start > GRID_REACH:
                more = True
                break
            stop = min(end, cell + GRID_CHUNK)
            piece = carried + text_at(cell, stop - 1)[: stop - cell]
            *whole, carried = piece.split("\n")
            for line in whole:
                # Blank cells are padding here, not lines.
                if line.strip():
                    rows.append(line.rstrip())
                    size += len(line) + 1
            cell = stop
        if carried.strip():
            rows.append(carried.rstrip())
    while rows and rows[-1] == "":
        rows.pop()
    joined = "\n".join(rows)
    return joined[:SELECTION_LIMIT], more or len(joined) > SELECTION_LIMIT


def konsole_selection(
    text_at: Callable[[int, int], str], start: int, end: int, width: int = 0
) -> str:
    return konsole_selection_cut(text_at, start, end, width)[0]


def konsole_first_offset_below(top_of: Callable[[int], int], count: int) -> int:
    """The first offset whose cell sits on a lower row than offset 0's, which is the row
    width. `top_of(i)` answers the top of cell i's box, in any frame that is the same for
    every cell. Cells run left to right, then down, so a binary search needs about ten
    reads. 0 when no cell within the first 1001 is lower."""
    top = top_of(0)
    low, high = 1, min(count - 1, 1000)
    if high < 1 or top_of(high) <= top:
        return 0
    while low < high:
        middle = (low + high) // 2
        if top_of(middle) > top:
            high = middle
        else:
            low = middle + 1
    return low


def konsole_row_width(offset_below: Callable[[], int], count: int) -> int:
    """Cells in one row of Konsole's grid. `offset_below()` answers the offset of the first
    cell of the second row, which is the width. 0 (unknown) when the probe fails, or
    answers nonsense: not 1..1000, or a width the grid does not divide by."""
    try:
        width = int(offset_below())
    except Exception:  # noqa: BLE001 - any failure of the probe means "unknown"
        return 0
    if not 1 <= width <= 1000 or width > count or count % width:
        return 0
    return width


def join_pieces_cut(pieces: list[tuple[str, str]]) -> tuple[str, bool]:
    """The selected text of a document's objects, in reading order, and whether it was
    cut. `pieces` are (role name, text). Cells of one table row are joined by a tab, rows
    and other blocks by a newline; the object-replacement mark browsers put for a child
    is dropped. At most SELECTION_LIMIT characters come back."""
    lines: list[str] = []
    row: list[str] = []
    size = 0
    stopped = False

    def flush() -> None:
        nonlocal size
        if row:
            line = "\t".join(row)
            lines.append(line)
            size += len(line) + 1
            row.clear()

    for role, raw in pieces:
        if size > SELECTION_LIMIT:
            stopped = True
            break
        text = raw.replace(OBJECT_REPLACEMENT, "")
        if role == "table row":
            flush()
        elif role == "table cell":
            if text:
                row.append(text)
        elif text:
            flush()
            lines.append(text)
            size += len(text) + 1
    flush()
    joined = "\n".join(lines)
    return joined[:SELECTION_LIMIT], stopped or len(joined) > SELECTION_LIMIT


def join_selected_pieces(pieces: list[tuple[str, str]]) -> str:
    return join_pieces_cut(pieces)[0]


# One object's part of a selection: the object, the program's own start and end offsets in
# its own convention (Konsole's end is inclusive), as the read used them, and the raw text
# that read gave.
Span = tuple[Any, int, int, str]


def range_pieces(
    nodes: Iterable[Any],
    first: Any,
    first_offset: int,
    last: Any,
    last_offset: int,
    role_of: Callable[[Any], str],
    text_of: Callable[[Any, int, int], str],
    length_of: Callable[[Any], int],
    parent_of: Callable[[Any], Any] | None = None,
    embeds: Callable[[Any, Any], bool] | None = None,
    spans: list[Span] | None = None,
) -> tuple[list[tuple[str, str]], bool]:
    """A selection that runs across several text objects, read in document order: the
    first object from its offset, the ones between whole, the last up to its offset.
    `nodes` are the document's text objects in order. A node whose parent was read and
    does not embed it (`embeds(parent, node)`, a U+FFFC in the parent's text) is already
    in the parent's text and is not read again: Chrome repeats each cell's text in a
    "static" child. Stops at SELECTION_LIMIT characters and says so. `spans` is given each
    object read, with the offsets used and the text they gave."""
    pieces: list[tuple[str, str]] = []
    inside = False
    size = 0
    read: set[Any] = set()
    for node in nodes:
        if node is first or node == first:
            inside = True
            low = first_offset
        else:
            low = 0
        if not inside:
            continue
        is_last = node is last or node == last
        if read and parent_of is not None and embeds is not None:
            parent = parent_of(node)
            if parent in read and not embeds(parent, node):
                read.add(node)  # counted as read, so its own inline children are too
                if is_last:
                    return pieces, False
                continue
        read.add(node)
        high = last_offset if is_last else length_of(node)
        capped = min(high, low + SELECTION_LIMIT)
        text = text_of(node, low, capped)
        pieces.append((role_of(node), text))
        if spans is not None and capped > low:
            spans.append((node, low, capped, text))
        size += capped - low
        if capped < high or size > SELECTION_LIMIT:
            return pieces, True
        if is_last:
            return pieces, False
    return pieces, False


def toolkit_of(app_name: str, toolkit: str) -> str:
    name, kit = app_name.casefold(), toolkit.casefold()
    if "konsole" in name:
        return "konsole"
    if "firefox" in name or kit == "gecko":
        return "firefox"
    if any(word in name for word in ("chrome", "chromium", "brave", "edge")):
        return "chrome"
    if kit.startswith("gtk"):
        return "gtk"
    if kit.startswith("qt"):
        return "qt"
    return "other"


def _active_app() -> tuple[Any, Any] | None:
    """The program whose frame says it is ACTIVE, and that frame; read once, no listener."""
    desktop = Atspi.get_desktop(0)
    for index in range(desktop.get_child_count()):
        try:
            app = desktop.get_child_at_index(index)
            if app is None:
                continue
            for child in range(app.get_child_count()):
                frame = app.get_child_at_index(child)
                if frame is not None and frame.get_state_set().contains(
                    Atspi.StateType.ACTIVE
                ):
                    return app, frame
        except GLib.Error:
            continue
    return None


def _children(node: Any) -> list[Any]:
    """A node's children in order, without the ones that went away."""
    found = [node.get_child_at_index(i) for i in range(node.get_child_count())]
    return [child for child in found if child is not None]


def _text_objects(root: Any, state: dict[str, bool]) -> Iterator[Any]:
    """The text objects under root in document order, looking at no more than
    SELECTION_WALK objects; state["exhausted"] says the budget ran out."""
    pending = [root]
    seen = 0
    while pending:
        if seen >= SELECTION_WALK:
            state["exhausted"] = True
            return
        node = pending.pop()
        seen += 1
        try:
            has_text = "Text" in node.get_interfaces()
            children = _children(node)
        except GLib.Error:
            continue
        if has_text:
            yield node
        pending.extend(reversed(children))


Found = tuple[str, str, int, int, Any]


def _selected_texts(
    root: Any, read_text: bool, first_only: bool
) -> tuple[list[Found], bool]:
    """(role name, selected text, start, end, object) of the text objects under root that
    have a selection, and whether the walk or a read was cut short. Each read stops at
    SELECTION_LIMIT characters. With `read_text` off only the offsets are read."""
    found: list[Found] = []
    state = {"exhausted": False}
    cut = False
    total = 0
    for node in _text_objects(root, state):
        try:
            for index in range(Atspi.Text.get_n_selections(node)):
                chosen = Atspi.Text.get_selection(node, index)
                low, high = chosen.start_offset, chosen.end_offset
                stop = min(high, low + SELECTION_LIMIT)
                cut = cut or stop < high
                text = Atspi.Text.get_text(node, low, stop) if read_text else ""
                found.append((node.get_role_name() or "", text, low, high, node))
                total += len(text)
        except GLib.Error:
            continue
        if found and (first_only or total > SELECTION_LIMIT):
            cut = cut or total > SELECTION_LIMIT
            break
    return found, cut or state["exhausted"]


Picked = tuple[str, str, int, int, bool, Any]


def _offsets_and_focus(root: Any) -> tuple[list[Found], Any, bool]:
    """For a program that shows his selection in one object (GTK, Qt and others): every
    selection under root with its offsets only, as (role name, "", start, end, object), the
    focused text object if the walk met one, and whether the walk saw every object. No
    text is read, so nothing here depends on how long a selection is (R72). The walk stops
    at the focused object, whose selection is his."""
    found: list[Found] = []
    state = {"exhausted": False}
    for node in _text_objects(root, state):
        try:
            mine = _focused(node)
            for index in range(Atspi.Text.get_n_selections(node)):
                chosen = Atspi.Text.get_selection(node, index)
                low, high = chosen.start_offset, chosen.end_offset
                found.append((node.get_role_name() or "", "", low, high, node))
        except GLib.Error:
            continue
        if mine:
            return found, node, True
    return found, None, not state["exhausted"]


def one_selected(
    found: list[Found],
    focused: Any,
    read: Callable[[Any, int, int], str],
    saw_all: bool,
) -> Picked | None:
    """The one selection a GTK or Qt program shows, as (role name, text, start, end, cut,
    object).
    The focused object's is his, or there is none. With no focused text object, a
    selection is taken only when it is the only one: a view that mirrors its buffer
    (meld's source map) holds the same text at the same offsets and counts as the same
    selection, while another pane's old selection makes two, and a walk that did not see
    every object cannot tell. Only the chosen object's text is read, in one read that
    stops at SELECTION_LIMIT characters, and `cut` says that read stopped."""

    def take(item: Found) -> Picked:
        role, _, low, high, node = item
        stop = min(high, low + SELECTION_LIMIT)
        return role, read(node, low, stop), low, high, stop < high, node

    if focused is not None:
        mine = next((item for item in found if item[4] is focused), None)
        return take(mine) if mine is not None else None
    if not found or not saw_all or len({item[2:4] for item in found}) > 1:
        return None
    first = take(found[0])
    for item in found[1:]:
        if take(item)[1] != first[1]:
            return None
    return first


def _focused(node: Any) -> bool:
    try:
        return bool(node.get_state_set().contains(Atspi.StateType.FOCUSED))
    except (GLib.Error, AttributeError):
        return False


def _parent(node: Any) -> Any:
    try:
        return node.get_parent()
    except (GLib.Error, AttributeError):
        return None


def _embedded(parent: Any) -> set[Any] | None:
    """The objects the parent's text shows as embedded (a U+FFFC each), or None when that
    cannot be told: no links to read, or a read failed."""
    try:
        if "Hypertext" not in parent.get_interfaces():
            return None
        found: set[Any] = set()
        for index in range(Atspi.Hypertext.get_n_links(parent)):
            link = Atspi.Hypertext.get_link(parent, index)
            if link is not None:
                found.add(Atspi.Hyperlink.get_object(link, 0))
        return found
    except GLib.Error:
        return None


def _embeds_reader() -> Callable[[Any, Any], bool]:
    """Whether the parent's text shows the node as an embedded object, so the node's text
    is not in the parent's own. Each parent's links are read once for the whole read: a
    search per child made a long list cost calls in the square of its length. When it
    cannot be told the node is read, as before, rather than lost."""
    known: dict[Any, set[Any] | None] = {}

    def embeds(parent: Any, node: Any) -> bool:
        if parent not in known:
            known[parent] = _embedded(parent)
        children = known[parent]
        return children is None or node in children

    return embeds


def _chrome_selection(
    root: Any,
) -> tuple[list[tuple[str, str]], int, int, bool, list[Span]]:
    """Chrome's selection from the focused document's own record of it: (pieces, start,
    end, cut, spans read). One object is read in one bounded read; a selection across
    objects is read in document order from the first object's offset to the last
    object's."""
    state = {"exhausted": False}
    embeds = _embeds_reader()
    pending = [root]
    seen = 0
    while pending and seen < SELECTION_WALK:
        node = pending.pop()
        seen += 1
        try:
            if "Document" in node.get_interfaces():
                chosen = Atspi.Document.get_text_selections(node) or []
                if chosen:
                    pieces: list[tuple[str, str]] = []
                    spans: list[Span] = []
                    cut = False
                    for pick in chosen:
                        if pick.start_object == pick.end_object:
                            stop = min(
                                pick.end_offset, pick.start_offset + SELECTION_LIMIT
                            )
                            cut = cut or stop < pick.end_offset
                            only, low = pick.start_object, pick.start_offset
                            part = Atspi.Text.get_text(only, low, stop)
                            pieces.append((only.get_role_name() or "", part))
                            spans.append((only, low, stop, part))
                            continue
                        more, short = range_pieces(
                            _text_objects(node, state),
                            pick.start_object,
                            pick.start_offset,
                            pick.end_object,
                            pick.end_offset,
                            lambda item: item.get_role_name() or "",
                            Atspi.Text.get_text,
                            Atspi.Text.get_character_count,
                            _parent,
                            embeds,
                            spans,
                        )
                        pieces.extend(more)
                        cut = cut or short
                    return (
                        pieces,
                        chosen[0].start_offset,
                        chosen[-1].end_offset,
                        cut or state["exhausted"],
                        spans,
                    )
            pending.extend(reversed(_children(node)))
        except (GLib.Error, AttributeError, TypeError):
            continue
    return [], 0, 0, bool(pending), []


def _konsole_row_width(node: Any) -> int:
    """Konsole's cells a row, from where its cells' boxes start a second row. Its
    get_offset_at_point answers 0 for every point (measured on Konsole 26.08), and its
    boxes are placed from the terminal's own corner, so only their tops are compared."""
    count = Atspi.Text.get_character_count(node)

    def below() -> int:
        edge = Atspi.CoordType.WINDOW
        return konsole_first_offset_below(
            lambda i: Atspi.Text.get_character_extents(node, i, edge).y, count
        )

    return konsole_row_width(below, count)


def _read_selected(
    toolkit: str, frame: Any
) -> tuple[str, int, int, bool, list[Span]] | None:
    """(text, start, end, cut, spans) of what is selected under the frame, or None. The
    spans are the very objects and offsets the text was read from, and what each gave."""
    if toolkit == "chrome":
        pieces, start, end, cut, spans = _chrome_selection(frame)
        text, short = join_pieces_cut(pieces)
        return (text, start, end, cut or short, spans) if pieces else None
    if toolkit not in ("firefox", "konsole"):
        found, focused, saw_all = _offsets_and_focus(frame)
        picked = one_selected(found, focused, Atspi.Text.get_text, saw_all)
        if picked is None:
            return None
        role, part, start, end, cut, node = picked
        text, short = join_pieces_cut([(role, part)])
        return text, start, end, cut or short, [(node, start, end, part)]
    chosen, cut = _selected_texts(frame, toolkit != "konsole", toolkit == "konsole")
    if not chosen:
        return None
    start, end = chosen[0][2], chosen[-1][3]
    if toolkit == "konsole":
        terminal = chosen[0][4]
        cells: list[str] = []

        def text_at(i: int, j: int) -> str:
            read = Atspi.Text.get_text(terminal, i, j)
            cells.append(read[: j + 1 - i])
            return read

        # Konsole's selection ends at its last selected cell, not past it (measured: the
        # range it reported as 118..125 is what it copies, eight cells), so one is added.
        text, short = konsole_selection_cut(
            text_at,
            start,
            end + 1,
            _konsole_row_width(terminal),
        )
        return text, start, end, cut or short, [(terminal, start, end, "".join(cells))]
    text, short = join_pieces_cut([(role, part) for role, part, _, _, _ in chosen])
    spans = [(node, low, high, part) for _, part, low, high, node in chosen]
    return text, start, end, cut or short, spans


def _index_path(app: Any, node: Any, known: dict[Any, list[int]]) -> list[int] | None:
    """The child indices from the application down to the node, or None when the walk up
    does not reach it. `known` keeps the paths already found, so the cells of one table
    share the walk."""
    climbed: list[tuple[Any, int]] = []
    current = node
    while current != app and current not in known:
        index = current.get_index_in_parent()
        if index < 0 or len(climbed) >= PLACE_DEPTH:
            return None
        climbed.append((current, index))
        current = current.get_parent()
        if current is None:
            return None
    path = [] if current == app else known[current]
    for item, index in reversed(climbed):
        path = [*path, index]
        known[item] = path
    return path


def _forget_kept(node: Any) -> None:
    """Drops what the bindings may keep of the object (its state, parent and children), so
    that it is asked as it is now: he may have turned to another tab since."""
    with contextlib.suppress(AttributeError, GLib.Error):
        node.clear_cache_single()


def _line_to(app: Any, path: list[int], known: dict[tuple[int, ...], Any]) -> list[Any]:
    """The objects down that index path, from the window's frame to the one it ends at, each
    asked afresh; empty when the path leads nowhere. `known` keeps those already found."""
    line: list[Any] = []
    node = app
    if not known:
        _forget_kept(app)
    for depth, index in enumerate(path, start=1):
        step = tuple(path[:depth])
        if step not in known:
            known[step] = node.get_child_at_index(index)
            if known[step] is not None:
                _forget_kept(known[step])
        node = known[step]
        if node is None:
            return []
        line.append(node)
    return line


def _window_id(frame: Any) -> str:
    """The window's own id on the accessibility bus, which no other window of its program
    has, whatever their order; "" when it has none."""
    return str(getattr(frame, "path", None) or "")


def spans_digest(texts: Iterable[str]) -> str:
    """What a selection's range reads, object by object, as a digest: enough to tell
    whether it still reads the same, and none of the text itself."""
    digest = hashlib.sha256()
    for text in texts:
        data = text.encode("utf-8", "surrogatepass")
        digest.update(len(data).to_bytes(8, "big"))
        digest.update(data)
    return digest.hexdigest()


def _span_text(node: Any, start: int, end: int, konsole: bool) -> str:
    """The raw text of the range, blanks included, in reads of at most GRID_CHUNK. For
    Konsole, whose end is inclusive, get_text(i, j) also gives one character past j."""
    stop = end + 1 if konsole else end
    parts: list[str] = []
    for first in range(start, stop, GRID_CHUNK):
        last = min(stop, first + GRID_CHUNK)
        read = Atspi.Text.get_text(node, first, last - 1 if konsole else last)
        parts.append(read[: last - first])
    return "".join(parts)


# (left, top, right, bottom) in the window's own coordinates.
Box = tuple[int, int, int, int]


def _area_of(node: Any) -> Box | None:
    """The object's own box, or None when it has no area."""
    own = Atspi.Component.get_extents(node, Atspi.CoordType.WINDOW)
    if own.width <= 0 or own.height <= 0:
        return None
    return own.x, own.y, own.x + own.width, own.y + own.height


def _holds(area: Box, box: Box) -> bool:
    return (
        box[0] >= area[0] - BOX_SLACK
        and box[1] >= area[1] - BOX_SLACK
        and box[2] <= area[2] + BOX_SLACK
        and box[3] <= area[3] + BOX_SLACK
    )


def _uncut(
    box: Box, above: list[Any], areas: dict[Any, Box | None], until: float
) -> bool:
    """Whether every object above the range's own, up to the window's frame, holds the whole
    box. One with no Component interface, or no area, says nothing of what is on show and is
    passed over. One that cannot be asked, or no time left to ask, counts as cutting it.
    `areas` keeps the answers, as the spans of one selection share most of these objects."""
    for node in reversed(above):
        if time.monotonic() > until:
            return False
        if node not in areas:
            try:
                placed = "Component" in node.get_interfaces()
                areas[node] = _area_of(node) if placed else None
            except Exception:  # noqa: BLE001 - not known to be on show, so not claimed
                return False
        area = areas[node]
        if area is not None and not _holds(area, box):
            return False
    return True


# One object's part of a place, as its path found it: the object, the start and end offsets,
# and the objects above it, from the window's frame down.
Placed = tuple[Any, int, int, list[Any]]


def _range_box(
    placed: Placed, konsole: bool, areas: dict[Any, Box | None], until: float
) -> Box | None:
    """Where the range is drawn, or None when that cannot be told. The program is given its
    own offsets, in its own end convention. Konsole places its cells from the terminal's own
    corner (measured, Task 14), so the terminal's place in the window is added.

    A range scrolled out of view still has a box, over whatever is there instead. So its
    object must be on show, and its box inside the object's own and inside that of every
    object above it: a long log still holds a line of its own that has gone under the
    toolbar, and only the page it is in is cut there (R82)."""
    node, start, end, above = placed
    if not node.get_state_set().contains(Atspi.StateType.SHOWING):
        return None
    drawn = Atspi.Text.get_range_extents(node, start, end, Atspi.CoordType.WINDOW)
    own = _area_of(node)
    if drawn.width <= 0 or drawn.height <= 0 or own is None:
        return None
    left, top = drawn.x, drawn.y
    if konsole:
        left, top = left + own[0], top + own[1]
    box = (left, top, left + drawn.width, top + drawn.height)
    return box if _holds(own, box) and _uncut(box, above, areas, until) else None


def _read_spans(
    spans: list[Placed], konsole: bool, boxes: bool, until: float
) -> tuple[str, dict[str, int] | None] | None:
    """What the spans read now, as a digest, and the box around them, or no box when any
    one of them has none. None when they are too long to read, or it takes too long."""
    if sum(end - start for _, start, end, _ in spans) > GRID_REACH:
        return None
    texts: list[str] = []
    found: list[Box] = []
    areas: dict[Any, Box | None] = {}
    for placed in spans:
        if time.monotonic() > until:
            return None
        node, start, end, _ = placed
        text = _span_text(node, start, end, konsole)
        texts.append(text)
        # An object that only embeds others shows no text of its own; theirs are read too.
        if not boxes or not text.strip(OBJECT_REPLACEMENT + " \t\n"):
            continue
        box = _range_box(placed, konsole, areas, until)
        if box is None:
            boxes = False
        else:
            found.append(box)
    if not boxes or not found:
        return spans_digest(texts), None
    left, top = min(b[0] for b in found), min(b[1] for b in found)
    right, bottom = max(b[2] for b in found), max(b[3] for b in found)
    around = {"x": left, "y": top, "width": right - left, "height": bottom - top}
    return spans_digest(texts), around


def _boxes_trusted(app: Any, toolkit: str) -> bool:
    """GTK 4's positions are wrong on Wayland in every coordinate type (a11yScreenRects.ts),
    so no box is taken from it, nor from a GTK whose version cannot be read."""
    if toolkit != "gtk":
        return True
    try:
        major = (app.get_toolkit_version() or "").split(".")[0]
    except (GLib.Error, AttributeError):
        return False
    return major.isdigit() and int(major) < 4


def _place_of(
    app: Any, frame: Any, toolkit: str, spans: list[Span]
) -> dict[str, Any] | None:
    """Where a selection just read is, from the same objects and offsets: its window's own
    id, each object's index path from the application, a digest of what the range reads, and
    its box. None when it could not be found again by that, so that nothing is claimed for
    it; and none when the range no longer reads as it did when its text was kept."""
    window = _window_id(frame)
    if not window or not 1 <= len(spans) <= PLACE_SPANS:
        return None
    until = time.monotonic() + PLACE_SECONDS
    up: dict[Any, list[int]] = {}
    down: dict[tuple[int, ...], Any] = {}
    places: list[dict[str, Any]] = []
    found: list[Placed] = []
    try:
        for node, start, end, _ in spans:
            if time.monotonic() > until:
                return None
            path = _index_path(app, node, up)
            line = [] if path is None else _line_to(app, path, down)
            # The path must lead through the window in front, back to this very object:
            # meld's source map reads the same.
            if not line or line[0] != frame or line[-1] != node:
                return None
            places.append({"path": path, "start": start, "end": end})
            found.append((node, start, end, line[:-1]))
        read = _read_spans(
            found, toolkit == "konsole", _boxes_trusted(app, toolkit), until
        )
    except Exception:  # noqa: BLE001 - the text is read; only its place is not known
        return None
    if read is None or read[0] != spans_digest(kept for *_, kept in spans):
        return None
    return {"frame": window, "spans": places, "digest": read[0], "box": read[1]}


def _on_bus() -> bool:
    """Whether any program is on the accessibility bus. Never turns the switch on."""
    if not controls.inited:
        Atspi.init()
        Atspi.set_timeout(1500, 4000)
        controls.inited = True
    return bool(Atspi.get_desktop(0).get_child_count() >= 1)


def _app_facts(app: Any) -> tuple[str, str]:
    """The program's name on the bus, and which toolkit's rules it is read by."""
    name = app.get_name() or ""
    try:
        kit = app.get_toolkit_name() or ""
    except (GLib.Error, AttributeError):
        kit = ""
    return name, toolkit_of(name, kit)


def read_selection() -> dict[str, Any]:
    """What is selected in the program in front, read through the accessibility bus.
    Only reads: it never turns the switch on (the capture holds it), moves a pointer,
    presses a key or takes focus. Nothing it reads is written to any log. It always
    answers with text or a reason, never an error.

    `start` and `end` are the program's own character offsets, in its own convention:
    for Konsole `end` is the last selected cell, inclusive (measured, Task 14: the range
    it reports as 118..125 is the eight cells it copies); everywhere else `end` is one
    past the last selected character, exclusive. A selection across objects (Firefox,
    Chrome) has `start` in its first object and `end` in its last.

    `where`, for a selection read whole, is how `selection_extents` finds it again."""
    if not HAVE_GI:
        return {"none": "not-on-bus"}
    try:
        if not _on_bus():
            return {"none": "not-on-bus"}
        active = _active_app()
    except GLib.Error:
        return {"none": "not-on-bus"}
    if active is None:
        return {"none": "no-focus"}
    app, frame = active
    try:
        app_name, toolkit = _app_facts(app)
        pid = app.get_process_id()
        read = _read_selected(toolkit, frame)
    except Exception:  # noqa: BLE001 - the program may vanish mid-read; that is "no focus"
        return {"none": "no-focus"}
    if read is None or not read[0].strip(OBJECT_REPLACEMENT + " \t\n"):
        return {"none": "no-selection"}
    text, start, end, cut, spans = read
    cut = cut or len(text) >= SELECTION_LIMIT
    # A read cut short does not cover what he selected, so no place is claimed for it.
    where = None if cut else _place_of(app, frame, toolkit, spans)
    return {
        "text": text[: SELECTION_LIMIT - 1],
        "toolkit": toolkit,
        "app": app_name,
        "pid": pid,
        "start": start,
        "end": end,
        "cut": cut,
        **({} if where is None else {"where": where}),
    }


def _spans_asked(raw: Any) -> list[tuple[list[int], int, int]] | None:
    """The spans of a `selection_extents` request, or None when they are not all spans."""
    if not isinstance(raw, list) or not 1 <= len(raw) <= PLACE_SPANS:
        return None
    asked: list[tuple[list[int], int, int]] = []
    for item in raw:
        if not isinstance(item, dict) or not isinstance(item.get("path"), list):
            return None
        path = [number_or_none(index) for index in item["path"]]
        whole = [index for index in path if index is not None and index >= 0]
        start, end = number_or_none(item.get("start")), number_or_none(item.get("end"))
        if not 1 <= len(path) <= PLACE_DEPTH or len(whole) != len(path):
            return None
        if start is None or end is None or not 0 <= start <= end:
            return None
        asked.append((whole, start, end))
    return asked


def _app_with_pid(pid: int) -> Any:
    desktop = Atspi.get_desktop(0)
    for index in range(desktop.get_child_count()):
        try:
            app = desktop.get_child_at_index(index)
            if app is not None and app.get_process_id() == pid:
                return app
        except GLib.Error:
            continue
    return None


def selection_extents(pid: int, window: Any, raw: Any) -> dict[str, Any]:
    """The range a selection was read from, read again: found by its program's pid, its
    window's own id and each object's index path (`where` of `read_selection`), whatever has
    the focus now. Answers the digest of what the range reads and its box in the window's own
    coordinates (None when that cannot be told), or that it is gone: also when the path now
    leads into another window, which may be one she is kept out of, so nothing is read there.
    Only reads, as `read_selection` does, and neither answers nor logs the text. Always
    answers."""
    if not HAVE_GI:
        return {"none": "not-on-bus"}
    asked = _spans_asked(raw)
    if asked is None or not isinstance(window, str) or not window:
        return {"none": "gone"}
    until = time.monotonic() + PLACE_SECONDS
    try:
        if not _on_bus():
            return {"none": "not-on-bus"}
        app = _app_with_pid(pid)
        if app is None:
            return {"none": "gone"}
        down: dict[tuple[int, ...], Any] = {}
        for first in {path[0] for path, _, _ in asked}:
            frames = _line_to(app, [first], down)
            if not frames or _window_id(frames[0]) != window:
                return {"none": "gone"}
        _, toolkit = _app_facts(app)
        spans: list[Placed] = []
        for path, start, end in asked:
            line = _line_to(app, path, down)
            if not line or time.monotonic() > until:
                return {"none": "gone"}
            spans.append((line[-1], start, end, line[:-1]))
        read = _read_spans(
            spans, toolkit == "konsole", _boxes_trusted(app, toolkit), until
        )
    except Exception:  # noqa: BLE001 - whatever went away, the range is not there to read
        return {"none": "gone"}
    return {"none": "gone"} if read is None else {"digest": read[0], "box": read[1]}


# ---------------------------------------------------------------- the conversation with the app

virtual_input = VirtualInput()
controls = Controls()
window_watch = WindowWatch()


def number_or_none(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def handle(request: dict[str, Any]) -> dict[str, Any]:
    op = request.get("op")
    rehearse = bool(request.get("rehearse"))
    given_pid = request.get("pid")
    pid: int = given_pid if isinstance(given_pid, int) else -1
    title = str(request.get("title") or "")
    name = str(request.get("name") or "")
    if op == "hello":
        return {
            "controls": HAVE_GI,
            "controlsProblem": GI_PROBLEM,
            "input": os.access("/dev/uinput", os.W_OK),
        }
    if op == "controls":
        return controls.list(pid, title, name)
    if op == "press":
        return controls.press(
            pid, title, name, number_or_none(request.get("which")), rehearse
        )
    if op == "fill":
        return controls.fill(
            pid,
            title,
            name,
            number_or_none(request.get("which")),
            str(request.get("text") or ""),
            rehearse,
        )
    if op == "read_selection":
        return read_selection()
    if op == "selection_extents":
        return selection_extents(pid, request.get("frame"), request.get("spans"))
    if op == "pointer":
        x, y = float(request.get("x", -1)), float(request.get("y", -1))
        if not (0 <= x <= 1 and 0 <= y <= 1):
            raise Refused("That spot is not on the screen.")
        if not rehearse:
            still_wanted()
            virtual_input.move(x, y)
            if request.get("button"):
                virtual_input.click(
                    str(request["button"]), int(request.get("clicks", 1))
                )
        return {"rehearsed": rehearse}
    if op == "scroll":
        if not rehearse:
            still_wanted()
            virtual_input.scroll(int(request.get("notches", 0)))
        return {"rehearsed": rehearse}
    if op == "key":
        combo = request.get("keys")
        if not isinstance(combo, list):
            raise Refused("No keys were given.")
        if not rehearse:
            still_wanted()
            virtual_input.keys(
                [str(key) for key in combo], int(request.get("times", 1))
            )
        return {"rehearsed": rehearse}
    if op == "arm":
        # Makes the virtual pointer and keyboard without moving or pressing anything.
        virtual_input.arm()
        return {
            "pointer": "AI-chan virtual pointer",
            "keyboard": "AI-chan virtual keyboard",
        }
    if op == "watch":
        return {
            "bus": window_watch.start(),
            "path": WATCH_PATH,
            "interface": WATCH_INTERFACE,
        }
    if op == "unwatch":
        window_watch.stop()
        return {}
    if op == "rest":
        # Lets go of everything that touches the desktop, but stays for the next request.
        virtual_input.close()
        controls.switch_off()
        return {}
    raise Refused(f'Unknown request "{op}".')


def answer(line: str) -> None:
    line = line.strip()
    if not line:
        return
    request_id: Any = None
    try:
        request = json.loads(line)
        if not isinstance(request, dict):
            raise TypeError("not an object")
        request_id = request.get("id")
        global deadline  # one request is handled at a time
        given = request.get("deadline")
        deadline = float(given) if isinstance(given, (int, float)) else 0.0
        still_wanted()
        result = handle(request)
        # The app is told whether the accessibility switch is on by her doing, so it can
        # put the switch back should this helper ever die without tidying up.
        say(
            {"id": request_id, "ok": True, "switchOn": controls.enabled_by_us, **result}
        )
    except Refused as refusal:
        say({"id": request_id, "ok": False, "error": str(refusal)})
    except Exception as error:  # noqa: BLE001 - one bad step must not end the helper
        say(
            {"id": request_id, "ok": False, "error": f"{type(error).__name__}: {error}"}
        )


def shut_down() -> None:
    virtual_input.close()
    controls.switch_off()
    window_watch.stop()


def main() -> None:
    if HAVE_GI:
        loop = GLib.MainLoop()
        pending = b""

        def on_input(_source: Any, condition: Any) -> bool:
            nonlocal pending
            if condition & (GLib.IO_HUP | GLib.IO_ERR) and not condition & GLib.IO_IN:
                loop.quit()
                return False
            chunk = os.read(sys.stdin.fileno(), 65536)
            if not chunk:
                loop.quit()
                return False
            pending += chunk
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                answer(line.decode("utf-8", "replace"))
            return True

        GLib.io_add_watch(
            sys.stdin.fileno(), GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_input
        )
        try:
            loop.run()
        finally:
            shut_down()
    else:
        try:
            for line in sys.stdin:
                answer(line)
        finally:
            shut_down()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        shut_down()
