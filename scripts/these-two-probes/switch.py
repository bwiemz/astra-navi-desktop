"""Turns the accessibility switch on, as her hands do (hands.py _switch_on)."""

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
    GLib.Variant("(ssv)", ("org.a11y.Status", "IsEnabled", GLib.Variant("b", True))),
    Gio.DBusCallFlags.NONE,
    2000,
    None,
)
print("switched on")
