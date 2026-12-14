#!/usr/bin/env python3
"""A stand-in notification server for the invisible test desktop.

scripts/test-desktop.sh starts this on its private session bus, so a program in there that
shows a desktop notification gets an answer at once, as it would on a real desktop. With no
owner of org.freedesktop.Notifications, Electron's Notification.show() on Linux waits out
GDBus's 25 s timeout on its main thread for every call, and the app looks frozen in a way it
never is on his screen.

It shows nothing. Each notification is written as one line of JSON to the file --log names,
so a live check can read what was sent. It prints "ready" once it owns the name and serves
until it is stopped. If the name is already owned it says so and exits with status 1 rather
than wait in line for it. Without GLib's bindings it says so and exits with status 2.

It uses nothing outside the Python standard library except the desktop's own GLib bindings
(python-gobject), which the test desktop's accessibility helpers already need.
"""

# GLib's bindings ship no type information, so they are loaded by name and held as plain
# objects (as in hands/hands.py), and nearly every value from them is "Any". Those reports
# would bury the ones worth reading, so they are off for this file only. What the calls do
# is covered by tests/testDesktopNotify.test.ts, which talks to this over a private bus.
# pyright: reportAny=false, reportExplicitAny=false, reportUnusedCallResult=false

from __future__ import annotations

import argparse
import importlib
import json
import signal
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, TextIO

if TYPE_CHECKING:
    from collections.abc import Callable

NAME = "org.freedesktop.Notifications"
OBJECT_PATH = "/org/freedesktop/Notifications"
SERVER_INFO = ("aichan-test-desktop", "Astra Navi tests", "1", "1.2")
# The reason NotificationClosed gives for a CloseNotification call (the spec's 3).
CLOSED_BY_CALL = 3

INTERFACE = """
<node>
  <interface name="org.freedesktop.Notifications">
    <method name="Notify">
      <arg direction="in" type="s" name="app_name"/>
      <arg direction="in" type="u" name="replaces_id"/>
      <arg direction="in" type="s" name="app_icon"/>
      <arg direction="in" type="s" name="summary"/>
      <arg direction="in" type="s" name="body"/>
      <arg direction="in" type="as" name="actions"/>
      <arg direction="in" type="a{sv}" name="hints"/>
      <arg direction="in" type="i" name="expire_timeout"/>
      <arg direction="out" type="u" name="id"/>
    </method>
    <method name="CloseNotification">
      <arg direction="in" type="u" name="id"/>
    </method>
    <method name="GetCapabilities">
      <arg direction="out" type="as" name="capabilities"/>
    </method>
    <method name="GetServerInformation">
      <arg direction="out" type="s" name="name"/>
      <arg direction="out" type="s" name="vendor"/>
      <arg direction="out" type="s" name="version"/>
      <arg direction="out" type="s" name="spec_version"/>
    </method>
    <signal name="NotificationClosed">
      <arg type="u" name="id"/>
      <arg type="u" name="reason"/>
    </signal>
    <signal name="ActionInvoked">
      <arg type="u" name="id"/>
      <arg type="s" name="action_key"/>
    </signal>
  </interface>
</node>
"""


class Bindings:
    """GLib's Gio and GLib modules, loaded by name."""

    def __init__(self) -> None:
        gi: Any = importlib.import_module("gi")
        gi.require_version("Gio", "2.0")
        self.gi: Any = gi
        self.Gio: Any = importlib.import_module("gi.repository.Gio")
        self.GLib: Any = importlib.import_module("gi.repository.GLib")

    def on_signal(self, signum: int, handler: Callable[[], bool]) -> None:
        """Runs `handler` on the main loop when `signum` arrives (GLibUnix where GLib has it)."""
        try:
            self.gi.require_version("GLibUnix", "2.0")
            glib_unix: Any = importlib.import_module("gi.repository.GLibUnix")
            glib_unix.signal_add(self.GLib.PRIORITY_DEFAULT, signum, handler)
        except (ImportError, ValueError):
            self.GLib.unix_signal_add(self.GLib.PRIORITY_DEFAULT, signum, handler)


class StandIn:
    """Answers the notification calls and writes each notification down."""

    def __init__(self, glib: Any, log: TextIO | None) -> None:
        self.glib: Any = glib
        self.log: TextIO | None = log
        self.last_id: int = 0

    def notify(self, args: tuple[Any, ...]) -> int:
        app, replaces, _icon, summary, body, actions, _hints, timeout = args
        if replaces:
            note_id = int(replaces)
        else:
            self.last_id += 1
            note_id = self.last_id
        if self.log is not None:
            line = {
                "at": datetime.now(UTC).isoformat(),
                "id": note_id,
                "replaces": int(replaces),
                "app": str(app),
                "summary": str(summary),
                "body": str(body),
                "actions": [str(action) for action in actions],
                "timeout": int(timeout),
            }
            _ = self.log.write(json.dumps(line, ensure_ascii=False) + "\n")
            self.log.flush()
        return note_id

    def on_call(
        self,
        connection: Any,
        _sender: str,
        object_path: str,
        interface: str,
        method: str,
        params: Any,
        invocation: Any,
    ) -> None:
        variant = self.glib.Variant
        if method == "Notify":
            invocation.return_value(variant("(u)", (self.notify(params.unpack()),)))
        elif method == "CloseNotification":
            (note_id,) = params.unpack()
            invocation.return_value(None)
            connection.emit_signal(
                None,
                object_path,
                interface,
                "NotificationClosed",
                variant("(uu)", (note_id, CLOSED_BY_CALL)),
            )
        elif method == "GetCapabilities":
            invocation.return_value(variant("(as)", (["body"],)))
        elif method == "GetServerInformation":
            invocation.return_value(variant("(ssss)", SERVER_INFO))
        else:
            invocation.return_dbus_error(
                "org.freedesktop.DBus.Error.UnknownMethod", f"No method {method}"
            )


def main() -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n", 1)[0])
    _ = parser.add_argument(
        "--log", type=Path, help="write each notification here, one JSON line each"
    )
    log_path: Path | None = parser.parse_args().log
    try:
        bindings = Bindings()
    except (ImportError, ValueError) as error:
        print(
            f"GLib's Python bindings (python-gobject) are missing: {error}",
            file=sys.stderr,
        )
        return 2
    gio, glib = bindings.Gio, bindings.GLib

    log = log_path.open("a", encoding="utf-8") if log_path is not None else None
    stand_in = StandIn(glib, log)
    interface = gio.DBusNodeInfo.new_for_xml(INTERFACE).interfaces[0]
    loop = glib.MainLoop()
    status = {"code": 0}

    def on_bus(connection: Any, _name: str) -> None:
        connection.register_object(OBJECT_PATH, interface, stand_in.on_call, None, None)

    def on_name(_connection: Any, _name: str) -> None:
        print("ready", flush=True)

    def on_lost(_connection: Any, name: str) -> None:
        print(
            f"{name} is already owned, or the session bus is gone.",
            file=sys.stderr,
            flush=True,
        )
        status["code"] = 1
        loop.quit()

    def on_stop() -> bool:
        loop.quit()
        return bool(glib.SOURCE_REMOVE)

    owner = gio.bus_own_name(
        gio.BusType.SESSION,
        NAME,
        gio.BusNameOwnerFlags.DO_NOT_QUEUE,
        on_bus,
        on_name,
        on_lost,
    )
    for stop in (signal.SIGTERM, signal.SIGINT):
        bindings.on_signal(stop, on_stop)
    try:
        loop.run()
    finally:
        gio.bus_unown_name(owner)
        if log is not None:
            log.close()
    return status["code"]


if __name__ == "__main__":
    sys.exit(main())
