"""Listens, as her helper would while the switch is held, for selection and focus changes. Test desktop only.

listen.py <seconds>: counts the events it gets and prints the count at the end.
"""

import sys

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, GLib

count = 0


def on_event(_event: Atspi.Event) -> None:
    global count
    count += 1


def main() -> None:
    seconds = float(sys.argv[1]) if len(sys.argv) > 1 else 30.0
    Atspi.init()
    listener = Atspi.EventListener.new(on_event)
    for kind in (
        "object:text-selection-changed",
        "focus:",
        "object:state-changed:focused",
    ):
        listener.register(kind)
    loop = GLib.MainLoop()
    GLib.timeout_add(int(seconds * 1000), loop.quit)
    loop.run()
    print(f"listener got {count} events in {seconds:.0f} s", flush=True)


if __name__ == "__main__":
    main()
