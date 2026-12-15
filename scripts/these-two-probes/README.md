# "These two" (8A) selection probes

The measurement behind `docs/superpowers/specs/2026-12-15-these-two-design.md`: which programs expose a text
selection over AT-SPI on KDE Wayland, and what the accessibility switch costs. Run them only inside the invisible
test desktop (`scripts/test-desktop.sh`), never on the real one.

- `a11ybus.py`: a stand-in `org.a11y.Bus` (GetAddress, and `org.a11y.Status` IsEnabled / ScreenReaderEnabled with
  PropertiesChanged), so programs see the switch as they do on a real Plasma session.
- `switch.py`, `switch2.py`: set the stand-in's switches.
- `probe.py`: walks one program's accessibility tree and reads each text object's selection, and
  `Document.GetTextSelections` where offered; `--set` makes a selection and reads it back.
- `konsole_offsets.py`: Konsole's grid offsets (padded rows, `get_text`'s inclusive end).
- `run.sh`, `one.sh`, `one_page.sh` (`PAGE=` picks the fixture), `phase2b.sh`: the runs, with the switch on at the
  start or turned on later.
- `cost.sh`: memory and processor time of each program idle with the switch off, then on.
- `busy.sh`: the same while busy (`bigdiff_busy.html` scrolls and types every 50 ms; Konsole prints without pause),
  also with `listen.py` (a selection and focus listener) running; the nested KWin and registry measured alone.
- `focus.sh` with `focus_probe.py`: KWin raises KWrite, Firefox, meld and Konsole in turn while the probe prints
  each program's ACTIVE frame and the focus events.
- `diff.html` (selects the diff rows on load), `diff_late.html` (the same after 33 s), `bigdiff.html` (4,000 rows),
  `diff.txt`, `a.txt`, `b.txt`: fixtures.
- `user.js`: Firefox profile preferences that block the network for the throwaway profile.

Browsers run with throwaway profiles, the network blocked (proxy `127.0.0.1:9`, DNS off) and Chrome with
`--password-store=basic`. GTK programs started from an Electron or VS Code shell need `env -u NO_AT_BRIDGE`.
