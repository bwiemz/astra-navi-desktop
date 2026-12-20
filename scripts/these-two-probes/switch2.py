"""Sets one switch on org.a11y.Status: switch2.py <IsEnabled|ScreenReaderEnabled>."""

import sys

from gi.repository import Gio, GLib

proxy = Gio.DBusProxy.new_for_bus_sync(
    Gio.BusType.SESSION,
    Gio.DBusProxyFlags.NONE,
    None,
    "org.a11y.Bus",
    "/org/a11y/bus",
    "org.freedesktop.DBus.Properties",
    None,
)
proxy.call_sync(
    "Set",
    GLib.Variant("(ssv)", ("org.a11y.Status", sys.argv[1], GLib.Variant("b", True))),
    Gio.DBusCallFlags.NONE,
    2000,
    None,
)
print(f"{sys.argv[1]} on")
