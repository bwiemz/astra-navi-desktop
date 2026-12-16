"""Which program has focus, as AT-SPI tells it: a frame's ACTIVE state, and focus events. Test desktop only.

focus_probe.py <seconds>: listens for focus and active-state events for that long, and every second
prints which program's frame says it is active.
"""

import sys
import time

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, GLib

# Programs' accessibility objects can vanish mid-read with any GLib error; a probe counts and goes on.
# ruff: noqa: BLE001, S112


def app_name(acc: Atspi.Accessible | None) -> str:
    try:
        app = acc.get_application() if acc is not None else None
        return (app.get_name() if app is not None else "") or "?"
    except Exception:
        return "?"


def on_event(event: Atspi.Event) -> None:
    kind = event.type
    if kind.startswith("object:state-changed:active") and event.detail1 != 1:
        return
    if kind.startswith("object:state-changed:focused") and event.detail1 != 1:
        return
    try:
        role = event.source.get_role_name() if event.source is not None else "?"
    except Exception:
        role = "?"
    print(
        f"{time.monotonic():.1f} event {kind} from {app_name(event.source)} ({role})",
        flush=True,
    )


def active_frames() -> list[str]:
    found: list[str] = []
    desktop = Atspi.get_desktop(0)
    for i in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(i)
        if app is None:
            continue
        try:
            for j in range(app.get_child_count()):
                frame = app.get_child_at_index(j)
                if frame is not None and frame.get_state_set().contains(
                    Atspi.StateType.ACTIVE
                ):
                    found.append(f"{app.get_name()}/{frame.get_role_name()}")
        except Exception:
            continue
    return found


def tick() -> bool:
    print(f"{time.monotonic():.1f} active frames: {active_frames()}", flush=True)
    return True


def main() -> None:
    seconds = float(sys.argv[1]) if len(sys.argv) > 1 else 20.0
    Atspi.init()
    listener = Atspi.EventListener.new(on_event)
    for kind in (
        "focus:",
        "object:state-changed:focused",
        "object:state-changed:active",
    ):
        listener.register(kind)
    loop = GLib.MainLoop()
    GLib.timeout_add(1000, tick)
    GLib.timeout_add(int(seconds * 1000), loop.quit)
    loop.run()


if __name__ == "__main__":
    main()
