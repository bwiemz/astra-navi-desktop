#!/usr/bin/env python3
"""A stand-in Klipper for the invisible test desktop (Task 14's live check of "these two").

Plasma 6 runs Klipper inside plasmashell, which the test desktop does not start, so nothing
owns org.kde.klipper there. This owns it on the test desktop's private session bus and
answers the one call the daemon's copy-then-mark route makes, getClipboardContents, with
its current item. setClipboardContents sets that item, as on a real Klipper; the live check
uses it to put a copy in, since nothing in the test desktop can read its own Wayland
clipboard without focus.

Each call is written to the file --log names as one line of JSON with the time and the
method's name only, never the text, so a check can count the clipboard reads. It prints
"ready" once it owns the name. If the name is already owned it exits with status 1, and
without GLib's bindings with status 2. Run it only inside scripts/test-desktop.sh: on a
real desktop the name belongs to Klipper.
"""

# GLib's bindings ship no type information, so they are loaded by name and their values are
# "Any" (as in scripts/test-desktop-notify.py); those reports are off for this file only.
# pyright: reportAny=false, reportExplicitAny=false, reportUnusedCallResult=false

from __future__ import annotations

import argparse
import importlib
import json
import signal
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, TextIO

NAME = "org.kde.klipper"
OBJECT_PATH = "/klipper"
INTERFACE = """
<node>
  <interface name="org.kde.klipper.klipper">
    <method name="getClipboardContents">
      <arg direction="out" type="s" name="contents"/>
    </method>
    <method name="setClipboardContents">
      <arg direction="in" type="s" name="contents"/>
    </method>
  </interface>
</node>
"""


class StandIn:
    """Holds the current item and answers the two calls."""

    def __init__(self, glib: Any, log: TextIO | None) -> None:
        self.glib: Any = glib
        self.log: TextIO | None = log
        self.current: str = ""

    def note(self, method: str) -> None:
        if self.log is None:
            return
        # timezone.utc, not datetime.UTC: that needs Python 3.11.
        line = {"at": datetime.now(timezone.utc).isoformat(), "method": method}  # noqa: UP017
        try:
            _ = self.log.write(json.dumps(line) + "\n")
            self.log.flush()
        except OSError as error:
            print(f"Could not write a call down: {error}", file=sys.stderr, flush=True)

    def on_call(
        self,
        _connection: Any,
        _sender: str,
        _object_path: str,
        _interface: str,
        method: str,
        params: Any,
        invocation: Any,
    ) -> None:
        self.note(method)
        if method == "getClipboardContents":
            invocation.return_value(self.glib.Variant("(s)", (self.current,)))
        elif method == "setClipboardContents":
            (self.current,) = params.unpack()
            invocation.return_value(None)
        else:
            invocation.return_dbus_error(
                "org.freedesktop.DBus.Error.UnknownMethod", f"No method {method}"
            )


def main() -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n", 1)[0])
    _ = parser.add_argument(
        "--log", type=Path, help="write each call here, one JSON line each"
    )
    log_path: Path | None = parser.parse_args().log
    try:
        gi: Any = importlib.import_module("gi")
        gi.require_version("Gio", "2.0")
        gio: Any = importlib.import_module("gi.repository.Gio")
        glib: Any = importlib.import_module("gi.repository.GLib")
    except (ImportError, ValueError) as error:
        print(
            f"GLib's Python bindings (python-gobject) are missing: {error}",
            file=sys.stderr,
        )
        return 2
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
        print(f"{name} is already owned, or the session bus is gone.", file=sys.stderr)
        status["code"] = 1
        loop.quit()

    owner = gio.bus_own_name(
        gio.BusType.SESSION,
        NAME,
        gio.BusNameOwnerFlags.DO_NOT_QUEUE,
        on_bus,
        on_name,
        on_lost,
    )

    def on_stop() -> bool:
        loop.quit()
        return False  # GLib.SOURCE_REMOVE

    for stop in (signal.SIGTERM, signal.SIGINT):
        try:
            gi.require_version("GLibUnix", "2.0")
            glib_unix: Any = importlib.import_module("gi.repository.GLibUnix")
            glib_unix.signal_add(glib.PRIORITY_DEFAULT, stop, on_stop)
        except (ImportError, ValueError):
            glib.unix_signal_add(glib.PRIORITY_DEFAULT, stop, on_stop)
    try:
        loop.run()
    finally:
        gio.bus_unown_name(owner)
        if log is not None:
            log.close()
    return status["code"]


if __name__ == "__main__":
    sys.exit(main())
