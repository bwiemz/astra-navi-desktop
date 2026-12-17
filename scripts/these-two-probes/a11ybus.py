"""Stands in for at-spi-bus-launcher on the test desktop's session bus: org.a11y.Bus with the
accessibility switch (org.a11y.Status.IsEnabled), off at start, so programs find the bus the
way they do on his desktop and only describe themselves once it is switched on."""

import os
import sys

from gi.repository import Gio, GLib

XML = """<node>
  <interface name="org.a11y.Bus"><method name="GetAddress"><arg type="s" direction="out"/></method></interface>
  <interface name="org.a11y.Status">
    <property name="IsEnabled" type="b" access="readwrite"/>
    <property name="ScreenReaderEnabled" type="b" access="readwrite"/>
  </interface>
</node>"""
state = {"IsEnabled": False, "ScreenReaderEnabled": False}
address = os.environ["AT_SPI_BUS_ADDRESS"]
info = Gio.DBusNodeInfo.new_for_xml(XML)


def call(conn, sender, path, iface, method, params, invocation):
    invocation.return_value(GLib.Variant("(s)", (address,)))


def get(conn, sender, path, iface, prop):
    return GLib.Variant("b", state[prop])


def set_(conn, sender, path, iface, prop, value):
    state[prop] = value.unpack()
    conn.emit_signal(
        None,
        path,
        "org.freedesktop.DBus.Properties",
        "PropertiesChanged",
        GLib.Variant("(sa{sv}as)", (iface, {prop: GLib.Variant("b", state[prop])}, [])),
    )
    print(f"switch {prop} -> {state[prop]}", file=sys.stderr, flush=True)
    return True


def on_bus(conn, name):
    conn.register_object("/org/a11y/bus", info.interfaces[0], call, None, None)
    conn.register_object("/org/a11y/bus", info.interfaces[1], None, get, set_)


def on_name(conn, name):
    print("ready", flush=True)


Gio.bus_own_name(
    Gio.BusType.SESSION,
    "org.a11y.Bus",
    Gio.BusNameOwnerFlags.NONE,
    on_bus,
    on_name,
    None,
)
GLib.MainLoop().run()
