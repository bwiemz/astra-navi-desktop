"""Task 14's accessibility steps, one per run: atspi_do.py <hands dir> <op> [args...].

Makes selections, presses a menu item, pastes and reads text, all through AT-SPI, so nothing
is typed or clicked. It answers one line of JSON. Run it only inside scripts/test-desktop.sh:
it reaches whatever programs are on the accessibility bus it finds, so it refuses to run
unless that desktop's NEST_LOG is set or WAYLAND_DISPLAY is its wl-aichan-test.

  apps                              the programs on the bus, and the one whose frame is ACTIVE
  konsole_rows <second line>        Konsole's grid: the width the helper finds (R29), the true
                                    width (where the second line starts), get_offset_at_point's
                                    answer for the cell below offset 0, and the cell count
  select_cells <app> <start> <end>  set_selection on the program's terminal (Konsole's grid)
  select <app> <needle> <delta> <n> select n characters from needle + delta in the first
                                    focusable text object that holds the needle, and focus it
  press <app> <menu item>           press a menu item (Konsole's Edit > Copy)
  paste <app>                       empty the program's document and paste the clipboard into
                                    it (KWrite), then answer its text
  line <app> <n>                    line n (from 0) of the program's document
"""

# Another program's accessibility objects can vanish or refuse with any GLib error.
# ruff: noqa: BLE001, S112
# pyright: reportAny=false, reportExplicitAny=false, reportUnknownMemberType=false
# pyright: reportUnknownVariableType=false, reportUnknownArgumentType=false
# pyright: reportMissingModuleSource=false, reportAttributeAccessIssue=false
# pyright: reportMissingTypeStubs=false

from __future__ import annotations

import importlib.util
import json
import os
import sys
import time
from typing import TYPE_CHECKING, Any

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi

if TYPE_CHECKING:
    from collections.abc import Iterator


def load_hands(folder: str) -> Any:
    spec = importlib.util.spec_from_file_location("hands", f"{folder}/hands.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def apps() -> list[Any]:
    desktop = Atspi.get_desktop(0)
    found = [desktop.get_child_at_index(i) for i in range(desktop.get_child_count())]
    return [app for app in found if app is not None]


def app_named(word: str) -> Any:
    for app in apps():
        if word.lower() in (app.get_name() or "").lower():
            return app
    raise SystemExit(json.dumps({"error": f"{word} is not on the accessibility bus"}))


def walk(node: Any, budget: list[int] | None = None) -> Iterator[Any]:
    budget = budget if budget is not None else [6000]
    if node is None or budget[0] <= 0:
        return
    budget[0] -= 1
    yield node
    try:
        count = node.get_child_count()
    except Exception:
        return
    for index in range(count):
        try:
            yield from walk(node.get_child_at_index(index), budget)
        except Exception:
            continue


def has(node: Any, interface: str) -> bool:
    try:
        return interface in node.get_interfaces()
    except Exception:
        return False


def text_of(node: Any) -> str:
    return Atspi.Text.get_text(node, 0, -1)


def terminal(app: Any) -> Any:
    return next(n for n in walk(app) if n.get_role_name() == "terminal")


def document(app: Any) -> Any:
    """KWrite's editing area: the first editable text object that is not a field."""
    for node in walk(app):
        if (
            has(node, "EditableText")
            and node.get_role_name() == "text"
            and node.get_name()
        ):
            return node
    raise SystemExit(json.dumps({"error": "no document"}))


def select(node: Any, start: int, end: int) -> bool:
    if Atspi.Text.get_n_selections(node) > 0:
        return bool(Atspi.Text.set_selection(node, 0, start, end))
    return bool(Atspi.Text.add_selection(node, start, end))


def inside_test_desktop() -> bool:
    """Whether this runs in scripts/test-desktop.sh's invisible desktop: it sets NEST_LOG and
    points WAYLAND_DISPLAY at its own compositor. On his desktop, paste, select_cells and
    press would change his real selection, text or clipboard."""
    return bool(os.environ.get("NEST_LOG")) or (
        os.environ.get("WAYLAND_DISPLAY") == "wl-aichan-test"
    )


def main() -> None:
    if not inside_test_desktop():
        print(
            json.dumps({"error": "refused: run me only inside scripts/test-desktop.sh"})
        )
        sys.exit(2)
    hands_dir, op, *args = sys.argv[1:]
    out: dict[str, Any] = {}
    if op == "apps":
        active = load_hands(hands_dir)._active_app()
        out = {
            "apps": [a.get_name() for a in apps()],
            "active": active[0].get_name() if active else None,
        }
    elif op == "konsole_rows":
        hands = load_hands(hands_dir)
        term = terminal(app_named("konsole"))
        count = Atspi.Text.get_character_count(term)
        second = args[0]
        true_width = next(
            (
                o
                for o in range(1, min(count, 1001))
                if Atspi.Text.get_text(term, o, o + len(second) - 1) == second
            ),
            0,
        )
        edge = Atspi.CoordType.WINDOW
        box = Atspi.Text.get_character_extents(term, 0, edge)
        below = Atspi.Text.get_offset_at_point(
            term, box.x + box.width // 2, box.y + box.height + box.height // 2, edge
        )
        out = {
            "count": count,
            "trueWidth": true_width,
            "helperWidth": hands._konsole_row_width(term),
            "offsetAtPointBelow": below,
            "box0": [box.x, box.y, box.width, box.height],
        }
    elif op == "select_cells":
        term = terminal(app_named(args[0]))
        start, end = int(args[1]), int(args[2])
        ok = select(term, start, end)
        time.sleep(0.3)
        got = Atspi.Text.get_selection(term, 0)
        out = {"set": ok, "reported": [got.start_offset, got.end_offset]}
    elif op == "select":
        app = app_named(args[0])
        needle, delta, length = args[1], int(args[2]), int(args[3])
        node = next(
            n
            for n in walk(app)
            if has(n, "Text")
            and n.get_state_set().contains(Atspi.StateType.FOCUSABLE)
            and needle in text_of(n)
        )
        start = text_of(node).find(needle) + delta
        focused = (
            bool(Atspi.Component.grab_focus(node)) if has(node, "Component") else False
        )
        ok = select(node, start, start + length)
        time.sleep(0.3)
        got = Atspi.Text.get_selection(node, 0)
        out = {
            "set": ok,
            "focused": focused,
            "role": node.get_role_name(),
            "reported": [got.start_offset, got.end_offset],
            "text": Atspi.Text.get_text(node, got.start_offset, got.end_offset),
        }
    elif op == "press":
        app = app_named(args[0])
        item = next(
            n
            for n in walk(app)
            if n.get_role_name() == "menu item" and n.get_name() == args[1]
        )
        out = {"pressed": bool(Atspi.Action.do_action(item, 0))}
    elif op == "paste":
        doc = document(app_named(args[0]))
        Atspi.EditableText.set_text_contents(doc, "")
        time.sleep(0.2)
        ok = bool(Atspi.EditableText.paste_text(doc, 0))
        time.sleep(0.5)
        out = {"pasted": ok, "text": text_of(doc)}
    elif op == "line":
        doc = document(app_named(args[0]))
        out = {"text": text_of(doc).split("\n")[int(args[1])]}
    else:
        out = {"error": f"unknown op {op}"}
    print(json.dumps(out))


if __name__ == "__main__":
    main()
