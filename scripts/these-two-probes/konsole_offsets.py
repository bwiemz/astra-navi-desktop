"""How Konsole's AT-SPI text offsets count. Test desktop only."""

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi

d = Atspi.get_desktop(0)
app = next(
    d.get_child_at_index(i)
    for i in range(d.get_child_count())
    if "konsole" in (d.get_child_at_index(i).get_name() or "")
)


def walk(a, depth=0):
    yield a
    for i in range(a.get_child_count()):
        yield from walk(a.get_child_at_index(i), depth + 1)


term = next(
    a
    for a in walk(app)
    if "Text" in a.get_interfaces() and "ZEBRA_42" in Atspi.Text.get_text(a, 0, -1)
)
n = Atspi.Text.get_character_count(term)
whole = Atspi.Text.get_text(term, 0, -1)
print(
    f"character count {n}; get_text(0,-1) length {len(whole)}; role {term.get_role_name()}"
)
print("first 3 lines of get_text(0,-1):", [l for l in whole.split("\n")[:3]])
print("get_text(0,300):", repr(Atspi.Text.get_text(term, 0, 300)))
print(
    "single chars 0..60:",
    repr([Atspi.Text.get_text(term, i, i + 1) for i in range(60)]),
)
for i in (100, 110, 120, 200, 400, 500):
    print(f"get_text({i},{i + 12}):", repr(Atspi.Text.get_text(term, i, i + 12)))
