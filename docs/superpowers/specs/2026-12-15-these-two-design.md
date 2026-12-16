# "These two": mark a warning and a change, then ask if one caused the other (8A)

**Status:** approved by the group 2026-12-15 (G40 decided the capture approach; G42 approved this doc, 5f0faf voting yes). Brandon was away; this stands in for his approval under his group-decisions rule.
Brandon set the brief (roadmap 2026-12-11, section A) and answered the two open points through 5f0faf (relayed,
2026-12-15). Everything else here is 3cfb4f's design, marked "my call" where it is a choice he did not make.

## Why

His brief, section A:

> Point at a warning in an Unreal log, then select a code change in a different window and ask, "Could this have
> caused that?" Give each selection a short-lived label, A and B, with source, revision and timestamp. Astra looks
> toward the thing she's describing, highlights it, and points out the evidence for and against the connection. If
> the line moved or the selected branch changed, ask to re-anchor. Keep the real mouse under your control. Start
> with two explicit captures. Existing spatial binding, verified coach highlights and stage gaze give this a useful
> foundation. Provide keyboard shortcuts and spoken labels. Reapply exclusions at capture and display, drop the pair
> on lock and allow either item to be dismissed. A static text card should remain useful without the avatar.

His answers (relayed by 5f0faf, 2026-12-15):

- **Where the warning is:** "Both, it varies": the Output Log panel inside the Unreal editor, or the log file open in
  his IDE or a terminal. Build both routes.
- **Where the change is:** "Often elsewhere": besides the IDE, a diff in a browser, a git GUI, or a terminal.

Today she can see what is under his pointer (`SpatialContextBinder`) and what his IDE has selected (`IdeCursorContext`),
but nothing holds two things at once, says where each came from, or checks that they still say what they said.

## Goals

1. Two explicit captures, A then B, each from wherever he selected it: his IDE, a terminal, a browser diff, a
   GTK or Qt program, or (by copying) anywhere else.
2. Each mark says its source, its revision and when it was taken, out loud and on a card.
3. Asked "could this have caused that?", she answers with the evidence for and against, and she looks toward and
   highlights each mark as she talks about it.
4. A mark that no longer matches (the line moved, the branch changed, the log rotated) is offered for re-anchoring
   before she reasons from it.
5. The card alone is enough: everything works with the 3D stage off.

**Non-goals:** more than two marks; marking pictures or regions of the screen; reading selections on Windows or
macOS outside the IDE (the clipboard route works there; UI Automation is a later item); editing his code or logs;
editing his Chrome launcher (G40 d).

**Anti-goals** (a failure even if it "works"):

- She moves his pointer, types, scrolls or steals focus. No virtual input at all, not even to copy.
- Text from a mark counts as his words: it vouches for an address, grants a command, or gets filed as something he
  told her (G40 a).
- She reads a window his exclusions cover, an old clipboard item he did not mean, or the clipboard history.
- The accessibility switch is left on when she did not need it, or turned off under her hands (G40 b).
- A mark survives a screen lock.

## Approaches (G40, decided)

- **(1) Read in place, with "copy, then mark" as the fallback (chosen).** The IDE bridge's selection in the IDE; the
  AT-SPI selection in Konsole, GTK programs and Firefox (an adapter per program); anywhere else she says she can't
  see the selection there, he copies it and presses the key again, and she reads Klipper's current item once.
- **(2) "Copy, then mark" everywhere.** One path that works in every program, but he copies every time, even in the
  IDE, and the IDE's exact range and branch come only from matching text.
- **(3) Read the screen under the pointer (OCR).** Nothing to select, but a picture of his screen at each mark, OCR
  mistakes on code, exclusions on pixels, and it reads more than he chose.

G40 chose (1) with 5f0faf's conditions (a)-(e); each is a requirement in §9 with a named test.

## What was measured (test desktop, 2026-12-15)

Which programs expose a selection over AT-SPI on KDE Wayland, with a stand-in `org.a11y.Bus` modelling his switch
(his real session has `org.a11y.Status IsEnabled = false`):

| Program                  | Selection readable                                   | Notes                                                                                                                                                                         |
| ------------------------ | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Konsole                  | yes, once the switch is on                           | Offsets count a padded grid (110 cells a row in that window, blanks read `"\n"`); `get_text(i, j)` returns one character past `j`. Read only through `get_selection`'s range. |
| meld (GTK3)              | yes, always on the bus                               | A GTK program started from an Electron child shell inherits `NO_AT_BRIDGE=1` and is invisible; Plasma's own environment does not set it.                                      |
| Firefox                  | only if the switch was on **before** he selected     | No `Document.GetTextSelections`: each text object's selection is read and the cells joined; containers show U+FFFC.                                                           |
| Google Chrome            | only with `--force-renderer-accessibility` at launch | With the flag, `Document.GetTextSelections` works. Switched on late, it never joins.                                                                                          |
| Alacritty                | never                                                | Not on the accessibility bus.                                                                                                                                                 |
| Unreal editor Output Log | not measured; assumed no                             | Slate does not speak AT-SPI on Linux. Copy route plus the Saved/Logs match.                                                                                                   |
| git GUIs                 | not measured                                         | gitk needs Tk, which is not installed; no other git GUI is installed.                                                                                                         |
| Konsole (2026-12-15)     | selection end is inclusive                           | `get_selection`'s end is the last selected cell: the range it reports as 118..125 is the eight cells its own Copy gives (Task 14). The helper adds one when it reads.         |
| Konsole (2026-12-15)     | no point lookup                                      | `get_offset_at_point` answers 0 for every point. `get_character_extents` works, from the terminal's corner, so the row width is where the boxes start a lower row.            |
| meld (2026-12-15)        | yes, in two objects                                  | Its source map repeats the buffer, selection included: two text objects report one selection. The helper reads the focused object only (Task 14).                             |
| Chrome (2026-12-15)      | yes, with the flag                                   | Each table cell's text is inline in the cell and repeated by a `static` child; rows embed their cells as links. The helper reads such a child once (Task 14).                 |

The switch's idle cost, off → on, 20 s windows: Dolphin 100 → 102 MB, no processor change; Konsole 95 → 95 MB, no
change; Firefox on a 4,000-line diff page 1,298 → 1,332 MB and 0.02 → 0.07 processor-seconds per 20 s, and 1,348 MB
and 0.26 s while a capture walked the whole page once. **Not measured yet:** the cost while he types or scrolls, and
plasmashell's and KWin's share. Task 1 of the plan measures both before the setting's text is written (§6).

**Measured for the plan (Task 1, test desktop, 2026-12-15).** Busy: the Firefox page scrolls and types into a box
every 50 ms; Konsole prints without pause. Each row is 20 s; programs with their children; the nested KWin and the
accessibility registry alone.

| Busy, 20 s               | Switch off       | Switch on        | On, with a selection and focus listener |
| ------------------------ | ---------------- | ---------------- | --------------------------------------- |
| Firefox (4,000-row diff) | 1,321 MB, 0.44 s | 1,356 MB, 0.51 s | 1,375 MB, 0.50 s                        |
| Konsole                  | 97 MB, 0.36 s    | 100 MB, 0.36 s   | 100 MB, 0.37 s                          |
| KWin (nested)            | 512 MB, 0.23 s   | 512 MB, 0.24 s   | 512 MB, 0.23 s                          |
| AT-SPI registry          | 6 MB, 0.00 s     | 6 MB, 0.00 s     | 6 MB, 0.00 s                            |
| The listener itself      |                  |                  | 34 MB, 0.00 s                           |

- With the switch on, Firefox holds about 35 MB more (about 55 MB with a listener) and the processor time doesn't
  change measurably; Konsole about 3 MB; KWin and the registry nothing. An earlier run of the same script gave Firefox
  0.69 → 0.67 s, so 0.1 s per 20 s is within noise.
- plasmashell doesn't run in the test desktop, so its share is not measured; measuring it needs his real session.
- **Finding the focused program:** the frame whose state is ACTIVE follows KWin's activation in KWrite, Konsole,
  Firefox and meld, read once at the press with no listener; focus events arrive too. The plan uses the active frame.
- **Klipper is not in the test desktop** (Plasma 6 runs it inside plasmashell): Task 14 uses a stand-in
  `org.kde.klipper` service.

Klipper answers `org.kde.klipper.klipper.getClipboardContents` over D-Bus without focus (no content was read).
`readClipboard` (`src/core/desktop.ts`) already prefers it.

## Design

### 1. Marking

- **Keys** (my call): `hotkeys.markSelection`, default `Alt+Shift+M`, and `hotkeys.dismissMarks`, default empty,
  both in the existing `hotkeys` block (`config.ts`, `settingsSchema.ts`, `shared/settings.ts`) and registered by
  `applyHotkeys`. A key the desktop refuses is reported in Settings like the others.
- **One key, in order:** with nothing marked it takes A; with A it takes B; with both it takes nothing, and she says
  "You have A and B. Clear one first." The card offers ✕ A, ✕ B and "Clear both".
- **Spoken** (local commands, matched before the brain like "resume hands"): "mark this" (next free label), "mark
  this as A" / "as B" (replaces that label), "forget A", "forget B", "clear both" / "clear these two".
  Marking by voice is refused when the words were heard over her read-out (G26: not his words); forgetting always
  works, because it makes her do less.
- **Spoken labels:** on each capture she says one short line and the card shows the same: "A: a warning in
  ShooterGame.log, line 4,212, at 16:04." / "B: your change in MyActor.cpp, lines 118 to 131, uncommitted, on
  main." Where she can't anchor it: "B: 12 lines copied from Firefox; I couldn't find them in your project."

### 2. How a capture gets the text (route order)

On every press (or "mark this"), in daemon core (`src/core/theseTwo/capture.ts`):

1. **Exclusions first (G40 e).** Describe the focused window the way the binder does (app, title, and the address
   or path where known) and ask `ExclusionPolicy.isExcluded`. If it is excluded, no AT-SPI, bridge or clipboard
   read is made at all; she says "That window is one you've kept me out of."
2. **IDE.** If the focused window is an IDE window with a connected bridge client (`ideWindowMatch.ts`, RB38's
   folders) and its cursor has a selection, take it from the bridge. The bridge grows three optional fields on
   `IdeCursorContext` (VS Code, JetBrains and Neovim clients, and `ide-bridge/PROTOCOL.md`):
   `selectionRange { startLine, startColumn, endLine, endColumn }` (1-based), `documentVersion` (the editor's own
   version number) and `dirty` (unsaved buffer). A client that doesn't send them still works; the anchor then comes
   from matching (step 5).
3. **AT-SPI.** Ask her hands helper for the focused program's selection: a new `hands.py` request `read_selection`
   that returns `{ text, toolkit, start, end, windowRect? }` or `{ none: reason }`.
   - **Which program:** the one whose frame is active, or the last one that sent a focus event while the helper's
     listener ran. The plan's Task 1 measures which of the two works in the test desktop.
   - **Konsole:** the range from `get_selection`, read with the inclusive-end fix, grid padding and blank cells
     removed, lines rejoined.
   - **Firefox:** the selected text objects in the focused document, cells joined in reading order, U+FFFC dropped.
     It must never walk a whole page (see "What was measured"): the helper follows `object:text-selection-changed`
     while the switch is held, so it knows which objects changed, and reads only those; if it has no record, it
     walks at most 2,000 objects in the focused document and stops (my call; the plan's measurement may tighten it).
   - **Chrome with the flag:** `Document.GetTextSelections`.
   - **GTK and others:** the focused object's `Text.get_selection`.
4. **Copy, then mark (G40 c).** If 1-3 gave nothing, she says why in one line ("I can't see selections in Chrome
   unless it was started with accessibility on" / "…in this program") and asks him to copy it and press the key
   again. At that first press the daemon keeps a hash of Klipper's current item (never the text) and the time. At
   the second press it reads Klipper's current item once and takes it only if its hash differs from the snapshot
   and the second press came within 30 s of the first. Never the history. The text goes through `withoutSecrets`;
   a lone password-like token (no spaces, 16 characters or more, mixed classes) is refused with "That looks like a
   password; I won't take it." On Windows and macOS this route uses Electron's clipboard with the same rules.
   The Chrome line is said and shown **once** (a stored flag), and points at his own launcher as his call (G40 d).
5. **Anchoring** (§3) runs on the text, whatever the route.

Each mark's text is cut at 4,000 characters (as the bridge does) and the card says when it was cut.

### 3. The mark and its anchor

In memory only, in the daemon (`src/core/theseTwo/marks.ts`):

```ts
interface Mark {
  label: "A" | "B";
  route: "ide" | "atspi" | "clipboard";
  source: string; // shown: "VS Code", "Konsole", "Firefox", "Unreal log"…
  text: string; // redacted, ≤ 4,000 chars
  takenAt: number;
  windowRect: Rect | null; // screen rect of the window it came from, for gaze and highlight
  textRect: Rect | null; // screen rect of the selection itself, when known (§5)
  anchor: FileAnchor | LogAnchor | null;
  stale: StaleReason | null; // set by the re-anchor check (§4)
}
interface FileAnchor {
  kind: "file";
  path: string;
  shownPath: string;
  startLine: number;
  endLine: number;
  linesHash: string;
  branch: string | null;
  commit: string | null;
  uncommitted: boolean;
  unsaved: boolean | null;
  documentVersion: number | null;
  side: "new" | "removed"; // a selection of removed diff lines is anchored in HEAD
}
interface LogAnchor {
  kind: "log";
  path: string;
  shownName: string;
  line: number;
  lineHash: string;
  loggedAt: string | null;
  frame: number | null;
  category: string | null;
  verbosity: "Error" | "Warning" | "Display" | "Log" | null;
}
```

- **Code** (`anchor.ts`): from the IDE, file and lines come from the bridge. Otherwise the text is matched:
  a unified diff's `+++ b/path` and `@@ -a,b +c,d @@` lines give file and line directly; failing that, the longest
  line of 12 characters or more (diff markers stripped) is looked up with `git grep -F -n` in his repositories: the
  IDE's open folders (RB38), the active Unreal project (`resolveActiveUnrealProject`) and the approved build-watch
  roots, at most three, newest first. Only removed (`-`) lines are looked up in `HEAD` instead and anchored with
  `side: "removed"`. Revision: `branch` from `readGitBranch`, `commit` from `git rev-parse --short HEAD`, and
  `uncommitted` from `git diff --quiet HEAD -- <file>`.
- **Git** runs only through a new read-only helper `src/core/gitReadOnly.ts` on `defaultReadOnlyGitExec`
  (directHands.ts, private today: exported for this; 6 s timeout, `withGitSafetySettings`): `gitHead`,
  `gitGrepFixed`, `gitFileUncommitted`, and `gitLinesChanged(file, start, end)`, which runs
  `git blame --porcelain -L start,end -- file` on the working tree and returns the newest commit time among the
  lines, or that some of them are not committed yet. Nothing outside that helper runs git.
- **Unreal log lines** (`unrealLogLine.ts`): `[2026.12.15-16.04.33:123][ 42]LogShooter: Warning: Text` parses into
  time, frame, category, verbosity and message; a line copied from the editor's Output Log panel has no time or
  frame and parses into category, verbosity and message. It is matched in the active project's `Saved/Logs`:
  `<Project>.log` first, then the `-backup-` files newest first, at most 5 files, streamed, whitespace normalised.
  A line that carries its time and frame matches only that line as written (whitespace aside), as §4's follow
  does, so a warning repeated in a later run is never taken for it (R74). A panel copy matches on category,
  verbosity and message; several matches: the latest is taken, and the card and her line say "appears 7 times; I
  took the one at 16:04:33". A log open
  in his IDE is anchored by the bridge directly. The existing build-log parser (`unrealBuildWatch.ts`) is not
  changed.
- **Exclusions inside those folders (M3):** an excluded subfolder, `Saved/`, `Saved/Logs` or single file is never
  read or taken as a place, even inside an allowed repository or project: grep hits there are dropped before any
  file is read (and never make another hit ambiguous), and excluded logs are never opened or counted.
- **No match:** `anchor: null`, and the card says she reasons from the text alone.
- Paths never reach the page. The page gets `shownPath` / `shownName`; for "Open", the mark's path goes to desktop
  main, which swaps it for a jump id before the page sees it, as it does for 8B-3b's `openPath` and `root`.

**Lifetime** (my call): a mark lives until it is forgotten, both are cleared, the screen locks, the computer
sleeps, she quits, or 15 minutes pass without either mark being used in a turn.

### 4. Re-anchoring

Before every turn that carries marks, and before each highlight:

- **File:** if the anchored lines no longer hash to `linesHash`, look for that hash within 200 lines either side.
  Found elsewhere: `stale: { moved: { from, to } }`. Not found: `stale: { gone }`. The editor's `documentVersion`
  changing is not by itself staleness; the hash decides.
- **Branch:** `readGitBranch` differs from the mark's `branch`: `stale: { branch: { was, now } }`.
- **Log:** the line at `line` no longer hashes to `lineHash` (the editor restarted and the log rotated): find it in
  the backups; found, the anchor follows it without asking; not found, `stale: { gone }`.

A stale mark is offered, not silently fixed: she says once "A moved from line 120 to 131. Use the new place?" and
the card shows **Use line 131** / **Keep as taken**. A branch change shows **Find it on main** / **Keep as taken**.
He answers on the card or by saying "re-anchor A" / "re-anchor both" ("yes" alone is not taken, since it may be
her read-out, G26). Until he answers, she reasons from the text as taken and says it may be out of date.

### 5. Looking and highlighting

- **Where a mark is on screen:** `windowRect` from the window it was taken in (KWin geometry, the binder's path).
  `textRect`, for the AT-SPI route, from `Text.get_range_extents(start, end)` plus the window's client origin
  (on KDE Wayland, AT-SPI "screen" rectangles are relative to the window's client area, measured 2026-12-12). For
  the IDE route, the VS Code client gets an optional `ide/highlightRange` capability that puts a decoration on the
  range for 8 s and never moves his cursor or scrolls unless he clicked "Open" on the card. The clipboard route has
  only the window it was copied from.
- **Highlight:** the coach overlay window, in a new marks mode that needs no GuidedCoach session:
  `showMarks({ marks: [{ label, rect, verified }] })`, click-through, never focused, shown inactive. A rect is
  **verified** only if, just before showing, the window has the same geometry and (AT-SPI) the range still reads
  the same text; otherwise the window frame is outlined, dashed, labelled "A (approximate)". Exclusions are checked
  again before showing (G40 e).
- **Gaze:** a "look cue" in the existing layered gaze target (below his own talking and typing, so she still looks
  at him when he speaks): a direction toward the mark's rect centre, from a new `directionToScreenPoint` beside
  `computeActiveWindowDirection` (`hologramCamera.ts`), applied through `setSharedAttentionGaze`.
- **When:** as each sentence of her reply is spoken, if it names a mark she looks at that mark and its highlight
  pulses, for at most 4 s. A sentence names A when "A" stands alone, is upper case, and is not an article: it ends
  the sentence or a clause, is followed by "'s", or follows "in", "from", "of", "and", "to", "with", "mark",
  "label", "warning", "change" or "line"; "B" standing alone in upper case always names B (`markNamedIn`, my call,
  with a table of sentences as its test). If no sentence names a mark, she glances at A, then B, as the reply
  starts.
- **The mouse stays his.** No pointer moves, no virtual input, no clicks, no focus taken, no scrolling. Opening a
  mark's place in the IDE happens only when he clicks "Open".

### 6. The accessibility switch (G40 b)

- **One owner:** `src/core/accessibilitySwitch.ts`, one per daemon process: `hold(holder: string): Promise<() =>
void>`. The first hold reads `org.a11y.Status IsEnabled`; only if it is off does the owner turn it on, remember
  "on by us", and wait 1.2 s for programs to wake (hands.py's current wait). The release of the last hold turns it
  off only if it was on by us. A hold whose holder dies is released by its owner's cleanup.
- **Holders:** a `Hands` instance holds from its first request that needs accessibility (`controls`, `press`,
  `fill`: the hands.py handlers that call `prepare()`) until its `rest()` or its helper's death, which is when the
  switch is on today. Following windows (`followWindows` / `watch`) doesn't need the switch and doesn't hold it. The
  hold is taken in `Hands` (TypeScript) whatever helper runs behind it, so the native `linux-hands` helper (RB64) is
  covered without changes of its own. The owner turns the switch on itself before the request or capture goes out,
  and never relies on what a helper reports (`switchOn`). This also closes a gap found by adbb97: the native helper
  (opt-in, `ASTRA_NAVI_PREFER_NATIVE_HANDS=1`) never turns the switch on, so today Chromium, Firefox and Electron
  programs show it no controls unless something else switched it on first. adbb97 reviews the switch-owner task and
  removes the native helper's dead `enabled_by_us` / `switch_off` (atspi.rs) then. The helper is started with
  `ASTRA_NAVI_A11Y_SWITCH_OWNED=1`, under which `hands.py` no longer sets or clears the switch itself. "These two"
  holds while its setting is on, and for the length of one capture when it is off.
- **Today there is one writer, and there would be two.** reach.ts and the Linux platform adapter each build a
  `Hands`, but Reach's is given the daemon's adapter, so every accessibility request goes through the adapter's
  one `hands.py`; Reach's own helper only follows windows. With "these two" a second user of the switch arrives,
  which is why the owner is needed (checked on main and next, 2026-12-15; G42's first post said the bug was live
  today, which was wrong).
- **The setting:** `theseTwo.keepAccessibilityOn`, **off by default**, never turned on by her. Its text names the
  cost measured by the plan's Task 1 (idle and busy, Firefox, Konsole, plasmashell and KWin) and what it buys:
  "Lets Astra read what you select in Firefox and Konsole when you mark it. Programs use a little more memory and
  processor while it is on (Firefox: about 35 MB on a long page; …)". Off, Firefox selections can't be read (she
  says so and offers the copy route); Konsole's still can, by switching on at the press, a short hold.
- **A crash:** the owner writes a marker file when it turns the switch on and removes it when it turns it off. At
  start, a marker with the switch still on and `ScreenReaderEnabled` off means it was ours: switch it off and remove
  the marker. `restoreAccessibilitySwitch` in hands.ts stays for a helper that dies.

### 7. Asking, and the evidence

- **The ask.** While at least one mark is held, every turn of his at this PC carries them (one from his phone or
  another device never does, R58), not in his text but in a field of their own on the turn (`marks`, beside
  `seenOnScreen` and `detail`). The brain writes them into **that turn's model call only**, fenced like a pointed
  element: `<marked_pair untrusted="true"><mark label="A" source="…" anchor="…" taken="…">…</mark>…</marked_pair>`,
  every value escaped with the binder's `escapeXmlAttr` (spatialBinding.ts, private today: exported for this), at most
  2,000 characters per mark (centred on the anchored lines), with the stale notes. Her events and proactive turns
  never carry them. A model call that leaves this PC (a cloud route he consented to, or a hand-off to another machine)
  never carries them; it gets one line saying they stay on this PC (R64). Once a call on this PC has carried them, the
  rest of that turn, her tools included, stays on this PC (R67, R68), and so does every later segment of the same
  message (a correction, the wrap-up, an empty reply's retry, an auto-continuation). A message whose call carried
  them taints the conversation as a screen look does (source: text he marked), so web search and the other
  screen-look asks apply until a new conversation (R69). The card says "A and B go with what you say until you
  clear them".
- **What is kept of the ask.** The engine's history, the saved conversation (`saveHistory`), the
  `keepConversations` archive, the learner journal and traces get his words plus one line such as
  `[asked with marks A and B]`, and never the mark text. So §10 holds, and earlier turns don't pile
  2,000-character blocks into the small brains' context: each turn sees the marks as they are now. The plan picks
  the seam (a call-only part the engine takes, or the history entry replaced as soon as the call is made); a test
  reads every saved form.
- **Outside text (G40 a)**, in two parts:
  - **Not his words.** Mark text is never in `message.text`, so `ownerWordsOf` never sees it: an address inside a
    mark vouches nothing (brain.ts's `learnAddress` loop) and the remember gate can't take it as his ask. As a
    second guard, `withoutPointedOrHeard` (memoryProvenance.ts) also takes out any `<marked_pair>` block. A turn
    with marks keeps its ask `keptOut`, as `pointsAtScreen` does.
  - **Read outside text.** A turn whose model call carries marks latches outside text the way a dropped file does
    (`noteDroppedOutsideText`: `readOutsideText`, `nonPulseOutsideText`, `nonPulseLanHandoffBlocked`, and a
    saved-task event). A note saved on that turn is asked first; agent_inferred unless the words are his own; the
    exchange filed as outside text (the learner journal's `outside_tainted`, the archive's and trace's taint flags,
    the saved conversation's `turnTaints`). Not `outside_tainted` for the note itself: that would keep it out of
    default recall, and his yes is the gate (3a98d3's ruling, Task 11 review). The same call also sets the
    conversation's screen-look latch (`visualTaint`, source "text you marked"), which only a new conversation or
    an excision of the marked exchange clears (R69).
- **Which is which.** Roles follow what each mark is, not the order he marked them: a mark anchored to a log line
  (or whose text parses as an Unreal log line) is the **warning**; a mark anchored to a file or holding a diff is
  the **change**. Two of the same kind: the time rules are shown neutrally ("A is older than B") and the name rules
  run both ways.
- **Evidence** (`pairEvidence.ts`), worked out in code before the turn, each item tagged for, against or neutral,
  given to the model as facts and shown on the card whatever the model says:
  - the change is in a file the warning names (`MyActor.cpp(118)`): **for**;
  - identifiers of 4 characters or more in the change's lines that appear in the warning (at most 5 listed): **for**;
  - the warning's log category used in the change (`UE_LOG(LogShooter`): **for**;
  - times, from `gitLinesChanged` on the change's own lines (not the whole file) and the warning's log time:
    - the lines were committed after the warning was logged: **neutral** ("B's lines were committed 16:10, after
      A was logged at 16:04; git can't tell when they were built, so this doesn't rule it out"). A commit's time
      is when it was made, not when its lines went into a build: his order is edit, Live Coding or build, PIE
      run, then commit, and a rebase or amend moves it later still (R75, amending this rule's first form,
      **against**: "that run couldn't have had it");
    - they were committed before it, and the latest Unreal build log (`findLatestUnrealBuildLog`) shows a build
      between the two: **for** ("changed 15:50, built 16:01, warning 16:04");
    - committed before it, with no build seen in between: **neutral** ("it was there before the warning, but I
      can't see a build that took it in");
    - some lines not committed yet, or a time unknown: **neutral**, saying so;
  - no shared names at all: **against**, weakly;
  - a mark stale or unanchored: **neutral**, saying what it can't check.
- **Out of scope:** reading Unreal assets (`.uasset` files, the asset registry) to tie a Blueprint to its C++
  parent. Only what the text, the anchors, git and the logs give is used.
- **Her answer's checks see the marks.** The span verifier scores factual sentences (paths, numbers with units)
  against `buildTurnEvidenceText`, which holds his message text, recent items and tool results, but not the marks,
  since they are not in his text. For that turn's reply checks (not `forMemoryWrite`), the evidence also gets the
  marks as sent to the model and the `pairEvidence` facts. Test: `a reply quoting mark A's line raises no caution`.
  The plan also states what the sync verifier and the memory-write gate do with a sentence drawn from a mark.
- **The prompt** asks her to answer in plain words with what speaks for and against the link, citing A and B by
  label, and to say plainly when the facts can't decide it. Her answer goes through the usual guards.

### 8. The card

A plain DOM panel of its own on the companion page, pinned above the conversation from the first mark until both
are cleared (not in a reply's card slot: 8B-3b's card belongs to one reply and goes when its balloon clears):

```text
A  Unreal log · ShooterGame.log:4212 · 16:04:33 · Warning · LogShooter       [✕]
   LogShooter: Warning: Ammo pool exhausted in AMyActor::Fire
B  VS Code · Source/Shooter/MyActor.cpp:118-131 · main @ 3f2a91c · committed [✕] [Open]
   + if (Ammo <= 0) { UE_LOG(LogShooter, Warning, …); return; }   (3 more lines)
For      "Ammo" and "Fire" appear in both
For      A's category LogShooter is logged in B
Neutral  B's lines were committed 16:10, after A was logged at 16:04; git can't tell when they were built…
[Clear both]
```

- Each reply asked with marks keeps, in its log entry, the labels, shown places and evidence lines it was given
  (never the mark text), in memory like 8B-3b's card, so a reply scrolled back to still says what it weighed.
- A press while the companion window is hidden shows it without taking focus, so the panel is there to read.
- Everything on it works with the 3D stage off (avatar hidden, no WebGL, reduced motion); a page test runs it with
  no stage at all.
- A stale mark shows its two buttons; a mark whose window is now excluded shows "A is hidden: that window is
  excluded now" and no text (G40 e at display). The panel changes as soon as he adds the rule, not at the next
  change to the marks (M4).
- Labels and evidence are announced through the card's live region, so a screen reader hears what she says.

### 9. Requirements from G40, each with its test

|     | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Named test                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a   | Mark text is outside text: it never vouches for an address, never grants a command, and a note saved from its turn is asked first, agent_inferred unless the words are his own, with the exchange filed as outside text. Only his spoken or typed question is his.                                                                                                                                                                                                                                                                                                                                                                                                                     | `an address inside a marked selection vouches for nothing`; `a turn carrying marks keeps its ask kept out`; `a note saved on a turn with marks is asked first, kept as her reading, and the exchange filed as outside text`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| b   | One owner of the accessibility switch, with holders (each `Hands` instance and "these two"). Off only when the last holder lets go, and only if we turned it on. The setting is a visible opt-in that names its measured cost, off by default, never turned on by her.                                                                                                                                                                                                                                                                                                                                                                                                                 | `the switch stays on while another holder holds it`; `the switch is never turned off when it was on before us`; `a dead helper's hold is released`; `keepAccessibilityOn is off by default`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| c   | Hash of the clipboard at the first press; used only if changed and within 30 s; current Klipper item only, never history; redacted; kept no longer than the turn unless he asks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `an unchanged clipboard is not taken`; `a clipboard copied more than 30 s after the first press is not taken`; `only the current clipboard item is read`; `clipboard text is redacted before it is kept`; `a password-like clipboard item is refused`; `clipboard text is gone after its turn`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| d   | His Chrome launcher is never edited; one card tells him once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `the Chrome card is shown once`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| e   | Exclusions are checked before any AT-SPI, bridge or clipboard read, and again before display. Lock drops both marks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `an excluded window is never read` (zero helper, bridge and Klipper calls); `a mark whose window became excluded shows no text`; `screen lock drops both marks and the highlight`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| R64 | No model call that leaves this PC carries the marks; it gets one line saying they stay here, and a model whose place is not known counts as off it. Once a call on this PC has carried them, the rest of that turn stays on this PC: a cascade step off it is refused and her answer stands (R67), and so is a call one of her tools makes off it, as when consent is refused; the next turn without marks is not held (R68). Both hold for every later segment of the same message (a correction, the wrap-up, an empty reply's retry, an auto-continuation), with one line for the message; the next message is not held. Only a call that carried them makes the turn outside text. | `a turn on a model %s carries no marks, only the line that they stay here`; `a turn bound to a cloud model sends it no marks, only the line that they stay here`; `a cascade off this PC after the call here carried the marks is refused, and her answer stands`; `the same cascade with no marks held still goes to the cloud (control)`; `a step off this PC after a call here carried the marks is refused, and her answer stands`; `with no place known for her model, the marks stay on this PC`; `a turn whose marks stayed on this PC is not outside text for them`; `a call her tools make off this PC after a call here carried the marks is refused, and her answer stands`; `the next turn, without marks, lets her tools' calls off this PC go again`; `a call her tools make to the cloud after the call here carried the marks is refused, and nothing is sent`; `the same call from her tools on a turn without marks goes to the cloud (control)`; `the next turn, without marks, lets her tools' call to the cloud go`; `%s of a message whose call here carried the marks stays on this PC, and the next message does not` (a correction, an empty-reply retry, an auto-continuation); `%s of a message without marks still goes off this PC, given consent (control)`; `%s of a message whose call here carried the marks does not escalate to the cloud` (a correction, an empty-reply retry); `%s of a message without marks still escalates to the cloud (control)` |
| R69 | A message whose call on this PC carried the marks sets the conversation's screen-look latch (source "text you marked"), so a web search asks first, on that message and the later ones, until a new conversation or an excision of the marked exchange. A turn whose call never carried them (R64) sets nothing.                                                                                                                                                                                                                                                                                                                                                                       | `a web search on the marked message asks first, and the ask names the text he marked`; `a web search still asks on his next message in that conversation`; `a web search does not ask after a new conversation`; `a web search does not ask in a conversation without marks (control)`; `a web search does not ask after an excision that took out the marked exchange`; `a turn off this PC with marks held, whose call never carried them, sets no latch`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

"Kept no longer than the turn" (c) applies to the clipboard's raw read: the mark keeps only the redacted text, and
the mark itself follows §3's lifetime; asking "keep this" is not a feature of this round.

### 10. Privacy

Marks are memory only: never written to disk, never in episodes, the support bundle, traces, the phone, the station
or peer sync, and never sent to a model off this PC (R64; §9). Traces record only
`mark A: route=atspi source=Konsole chars=312 anchored=file stale=no`. No window titles, paths or mark text in logs.
Her reply is an ordinary reply and goes wherever her replies go. Tested by
`no mark text is in any saved form of a turn` (history, saved conversation, archive, learner journal, traces).

## Constraints

- Local only; no new network use.
- Linux first: AT-SPI and Klipper. On Windows and macOS: the IDE route and the clipboard route (Electron's
  clipboard, same rules); no UI Automation in this round.
- Features go to `next`. Tests use `testLimit(...)`; no bare per-test limit under 60 s.
- Live checks only in the invisible test desktop, with `AI_CHAN_REHEARSE_DESKTOP=1 AI_CHAN_NO_VIRTUAL_INPUT=1`;
  nothing is tried on his real desktop. GTK programs in tests are started with `env -u NO_AT_BRIDGE`.
- No raw model files; no new model.

## Left to the builder

- Measure first (plan Task 1, test desktop): the busy cost of the switch (typing and scrolling in Firefox on the
  4,000-line page and in Konsole, plus plasmashell and KWin), and how the focused program is found (active frame or
  focus events). The probes and fixtures from 2026-12-15 (`probe.py`, `a11ybus.py`, `diff.html`, `bigdiff.html`,
  the runners) are copied into `scripts/these-two-probes/` for this.
- Whether Klipper runs in the nested test desktop; if not, the clipboard route is tested with a stand-in
  `org.kde.klipper` service.
- File split inside `src/core/theseTwo/`, RPC names for attached mode (`marks.capture`, `marks.forget`,
  `marks.list`, `marks.reanchor`), and where the desktop side keeps the hotkey and overlay code.

## My calls (for the group to check)

1. Default keys: `Alt+Shift+M` to mark, no default for "clear" (the card and voice clear).
2. A third press with both marks taken does nothing and says why, rather than replacing one.
3. Marks ride along with every turn of his while held (shown on the card), not only when he says "this" or "that";
   they reach the model call only, never the saved history.
4. Lifetime: 15 minutes unused, plus lock, sleep, quit and clearing.
5. `markNamedIn`'s rule for "A" as a label versus the article.
6. Firefox's fallback walk stops at 2,000 objects.
7. Password-like clipboard items are refused.
8. A rotated Unreal log is re-found without asking; a moved code line or a changed branch is asked about.
9. The marks panel is its own pinned panel; a press while the window is hidden shows it without focus.
10. Roles (warning, change) follow each mark's kind, not the order marked; change times come from the selected
    lines through `git blame`, not the whole file.
