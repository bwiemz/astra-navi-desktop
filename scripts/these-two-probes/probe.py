"""Reads, over AT-SPI, whether a program shows text and a selection. Test desktop only."""

# Another program's accessibility objects can vanish or refuse mid-read with any GLib error;
# a probe that measures what is readable must count those and go on, not stop.
# ruff: noqa: BLE001, S112
import re
import sys
import time

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi

CANARY = "ZEBRA_42"
pattern = re.compile(sys.argv[1], re.IGNORECASE)
want_set = "--set" in sys.argv


def walk(acc, depth=0, budget=None):
    budget = budget if budget is not None else [6000]
    if acc is None or budget[0] <= 0 or depth > 80:
        return
    budget[0] -= 1
    yield acc
    try:
        n = acc.get_child_count()
    except Exception:
        return
    for i in range(min(n, 400)):
        try:
            child = acc.get_child_at_index(i)
        except Exception:
            continue
        yield from walk(child, depth + 1, budget)


def ifaces(acc):
    try:
        return set(acc.get_interfaces())
    except Exception:
        return set()


def selections(acc):
    out = []
    try:
        n = Atspi.Text.get_n_selections(acc)
    except Exception as e:
        return [f"n_selections error {type(e).__name__}"]
    for i in range(n):
        try:
            r = Atspi.Text.get_selection(acc, i)
            out.append(Atspi.Text.get_text(acc, r.start_offset, r.end_offset))
        except Exception as e:
            out.append(f"error {type(e).__name__}")
    return out


desktop = Atspi.get_desktop(0)
apps = [desktop.get_child_at_index(i) for i in range(desktop.get_child_count())]
names = [a.get_name() for a in apps if a is not None]
app = next(
    (a for a in apps if a is not None and pattern.search(a.get_name() or "")), None
)
print(f"apps on the a11y bus: {names}")
if app is None:
    print(f"RESULT {sys.argv[1]}: not on the accessibility bus at all")
    sys.exit(0)

text_objs, with_canary, selected, documents = 0, [], [], []
for acc in walk(app):
    kinds = ifaces(acc)
    if "Document" in kinds and acc.get_role_name() in (
        "document web",
        "document frame",
    ):
        documents.append(acc)
    if "Text" not in kinds:
        continue
    text_objs += 1
    try:
        content = Atspi.Text.get_text(acc, 0, -1)
    except Exception:
        content = ""
    if CANARY in content or "zebra" in content:
        with_canary.append(acc)
    for sel in selections(acc):
        if sel:
            selected.append((acc.get_role_name(), sel))

print(f"text objects: {text_objs}; showing the diff line: {len(with_canary)}")
for role, sel in selected:
    print(f"selection read: [{role}] {sel!r}")
for doc in documents:
    try:
        ranges = Atspi.Document.get_text_selections(doc)
        for r in ranges:
            s = (
                Atspi.Text.get_text(r.start_object, r.start_offset, -1)
                if r.start_object
                else ""
            )
            print(
                f"document text selection: start in {r.start_object.get_role_name() if r.start_object else None} at {r.start_offset}, end at {r.end_offset}; from start: {s[:60]!r}"
            )
        if not ranges:
            print("document text selections: none")
    except Exception as e:
        print(f"document text selections: error {type(e).__name__}: {e}")

if want_set and with_canary:
    target = with_canary[-1]
    content = Atspi.Text.get_text(target, 0, -1)
    at = content.find(CANARY)
    at = at if at >= 0 else content.find("zebra")
    ok_set = ok_add = None
    try:
        ok_set = Atspi.Text.set_selection(target, 0, at, at + 8)
    except Exception as e:
        ok_set = f"error {type(e).__name__}"
    if not ok_set or isinstance(ok_set, str):
        try:
            ok_add = Atspi.Text.add_selection(target, at, at + 8)
        except Exception as e:
            ok_add = f"error {type(e).__name__}"
    time.sleep(0.5)
    print(
        f"set_selection -> {ok_set}; add_selection -> {ok_add}; read back: {selections(target)}"
    )
