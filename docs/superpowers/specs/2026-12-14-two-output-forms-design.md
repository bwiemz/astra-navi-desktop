# 8B-3 "two output forms": a short spoken line, the exact detail on screen — design

Status: **group decision 2026-12-14 (board G19): approach C, Q1-Q7 as recommended, with the conditions below folded in.**
Weighed in: 5f0faf, f7dfc8, 3cfb4f, 63c502, adbb97, 3a98d3; proposed by d9bb79. Base: `next` at a83117a3 (8B-1 and 8B-2 merged). The last part of
8B in the agreed order 8B-1 → 8B-2 → 8B-3 (board G7). d9bb79's three early notes were adopted at G7 Q4 and G8:

- the spoken line is written as a summary, not cut down from the shown text;
- the detail uses the existing code font and a copy button;
- the jump button shows only when the IDE bridge is connected.

Calls d9bb79 made while writing it, for the group to check: the split into two PRs; cards hold only tool text; the
"don't repeat it" half and its eval case wait for 8B-3b and work through a note on each carded result (builder check);
`openPath` never reaches the renderer (jump by id); cards are session-only.

## Intent

The roadmap (§2 B): "Say 'The compile failed in the inventory module.' Show the path, line, exact compiler text and
jump button on screen. Let 'read me the exact error' opt into detail. This directly addresses the spoken-format failures
in the latest evaluation."

Today a spoken reply has to be one or two plain sentences, with "no code, no lists, no symbols"
(`persona.ts` ~469-472, `FORM_SPOKEN` ~25). The exact text is therefore simply lost when he talks to her. When a model
breaks that rule, the eval marks the reply a failure. The latest runs fail it on "how do I undo my last git commit?"
(small: "has formatting or code") and on a Japanese spoken reply (standard: "4 sentences, wanted at most 3").

Exactness matters as much as brevity. The roadmap asks for the _exact_ compiler text. If a small model retypes a
compiler error or a file path, it can garble it, and an error the app presents as exact must not be a paraphrase. So the
words a tool read come from the tool, not from the model. The model writes only the line she speaks and the detail she
writes herself.

## What exists today (next a83117a3)

- **One text stream.** The model's text passes through `MoodStream` and becomes `text` events
  (`brain.ts` ~4891). They go to the window (`main.ts` ~1950, Markdown) and to the speaker (`voiceControl.ts` ~2190).
  Speech is a lossy clean-up of the same text (`speechText.ts` ~29-49): fenced code is never read, URLs become "a link"
  and paths are cut to their last part. Nothing lets the model speak one thing and show another. The only exception is a
  dormant `<speak>/<sub>` dual-language mode that is wired to nothing.
- **Shown but never spoken, already:** `caution` notes, activity labels, and the permission card's plain `title` /
  exact `detail` split (`ipc.ts` ~225-229). Fenced code blocks get the `--font-code` font (`theme.css` ~62) and a Copy
  button (`enhanceCodeBlocks`, `main.ts` ~3089), in the balloon and in the log.
- **"Not read aloud" (8B-1)** is a flag per reply id. The `unspoken` voice event (`ipc.ts` ~319) is sent from
  `Speaker.discardRest` and makes a `.not-read-aloud` line in the reply's log entry (`main.ts` ~1056-1075). The
  conversation log is hidden by default (`index.html` ~13); the balloon (`#reply`) is what he sees.
- **Exact located errors exist only as text the model reads:**
  - build watch: `UnrealBuildError` (`unrealBuildWatch.ts` ~68, absolute path, line, column, message ≤ 500), reduced by
    `firstErrorOf` (`buildWatchSupervisor.ts` ~1339) to a relative file "never a full path from the machine", then told
    through a `ShipEvent` with `outsideText` (~807-818); also the `watch_build` tool's last-build sentence
    (`shipTools.ts` ~129);
  - IDE diagnostics: `IdeDiagnostic` (`ideBridge.ts` ~69), through the `ide_context` tool (`directHands.ts` ~321-517,
    local-only, outside text) and `plugin:code.diagnostics` (`plugins/coding-companion/index.ts` ~833);
  - test failures: `IdeTestFailure {name, file?, line?, message}` (`ideBridge.ts` ~122), through `plugin:code.run_tests`.

  No structured location ever reaches the renderer.

- **Opening a location already works:** `IdeBridgeServer.openLocation({file, line, column})` (`ideBridge.ts` ~3406).
  It checks paths, requires the file to be inside `getAllowedWorkspaces()` (her workspace only, as both owners set it up:
  `runtime.ts` ~3735, `index.ts` ~3579), and requires a session that advertises `openLocation`. It throws on a policy
  refusal. It has no IPC channel or preload method, and the bridge emits no event when an IDE connects or disconnects.

## Goals

1. When he talks to her, she says a short summary. Exact text she writes herself (a command, code, a path) is shown
   under it and not spoken.
2. Exact text a tool read (a compiler error, an IDE error, a failed test) is shown word for word in a card under her
   reply, with its file and line, a Copy button, and a button that opens the file at that line in his editor. The jump
   button appears only when an editor that can open it is connected.
3. "Read me the exact error" (or the command) reads that detail aloud, word for word, at once.
4. When a spoken reply had something that was shown and not read, the existing "Not read aloud" mark says so.

## Non-goals

- The phone and station pages. They render reply text only; cards are not sent there in this version.
- Saving cards. They last for the session, like the "Not read aloud" mark; history keeps her reply text.
- Mission build events (`UniversalBuildWatcher`, `buildWatcher.ts`). They follow later on the same seam.
- Rewording her short fast-command replies (8B-2) or the dormant dual-language mode.
- `main`, which is in the beta freeze. One speech bug found in recon is a separate fix to main: a relative path
  `src/core/brain.ts` is spoken "srcbrain.ts".

## Anti-goals (a failure even if it "works")

- Text shown as exact that is not: a model's paraphrase in a card, or a card whose words differ from the tool's.
- A jump button that does nothing, opens the wrong file, or opens a file outside what he allowed.
- A full machine path leaving this computer: the phone, a cloud route, the digest.
- A spoken reply that goes silent because everything went into a block. She always says something.
- Outside text treated as his words: the card, or her reading it aloud (G17's self-echo check covers the second).
- Any loss of the immediate stop, the hold, or 8B-1's marks.

## Approaches

- **(A) She writes both forms.** The voice rule changes from "no code" to: say one or two plain sentences, then put any
  exact text after them in a code block, which is shown and not read. The speaker already skips fenced code, and the
  window already shows it with the code font and Copy. A jump button would read `path:line` out of her text.
  _Smallest change, and it fixes the eval failures. But tool text she retypes can be garbled, and a jump built on her
  text can point at a line she made up._
- **(B) The app attaches what tools read.** Tools that read located errors hand structured records to the brain. The
  brain attaches them to the reply as a card holding the tool's own words, with an absolute path kept on this machine
  for the jump. The voice rule stays "no code". _Exact text and real locations, in typed and spoken turns alike. But it
  covers only the wired sources, and does nothing for detail she writes herself (the git-commit case)._
- **(C) Both: (A) for detail she writes, (B) for detail she read (recommended).** In 8B-3a, any exact text goes in
  her block. In 8B-3b, a tool result that made a card says so in the result itself, and she does not repeat it. Built as
  two PRs into next: **8B-3a** (A's rule, the eval scoring, the mark, the reader) and then **8B-3b** (cards, the jump,
  the "shown on his screen" note, reading a card).

C is recommended because each half does what the other cannot. A fixes the measured eval failures and handles commands
and code. B is the only way to keep "exact" true for compiler and test text, and to give the jump a real location.

## Design (C)

### Part 1 (8B-3a): the detail she writes

**The voice rule** (`persona.ts`, the `[voice]` bullet and `FORM_SPOKEN`). As measured (V3, `FORM_SPOKEN`): "Spoken:
one or two short plain sentences, as Astra, by name. No lists, no code, no symbols, no backticks in what you say. Only
when Captain asks for a command, a file path or an error's exact words: say in words what it does, and put the text
itself only after your sentences, in a ` ``` ` block, which is shown and not read aloud." The compact `[voice]` bullet
says the same with one example, and ends "Never put the text in backticks inside a sentence." A spoken reply on the
large tier gets the same compact rule, because the large tier's own spoken wording measured worse (see "Measured
(8B-3a)"). The custom-character variant follows it in substance, and so does the frontier variant, which is not
measured. The measured G19 wording, with "say briefly that you have written it out", gave false "written out" claims
and extra sentences, so the sentence was dropped. The fixed line below covers a reply that is only a block. The wording
is the builder's, measured (Q2).

So she writes a block only when he asks for a command, a file path or an error's exact words; otherwise a spoken reply
is plain sentences. That includes errors she read through tools that make no card (`run_command` running a build,
`read_file` on a log): when he asks for their exact words in a spoken turn, they are shown instead of lost. The "don't
repeat it" half waits for 8B-3b, where cards exist (d9bb79's call, from the builder check).

**Never silent.** If a spoken reply ends with nothing speakable but a block was shown, she says a fixed short line. It
follows her voice perspective, name and language (`writtenOutLineFor`); the default Astra line is "Astra has written it
out for you.". It never mentions the screen, so it is true whether or not the window is showing (H1). `voiceControl` pushes it
onto the reply's own speech before `end()`, so pause, resume, the hold and every discard apply to it (V3). It is never
said after a stop or a discard, or while she is held (S1). The brain is untouched.

**The mark.** When the speaker skips a fenced block in a reply it is speaking, it calls `onUnspoken(reply)` once at
`endReply`, the same callback `discardRest` uses. So the same `unspoken` event and the same "Not read aloud" line
appear. There is no new mark and nothing beside it.

**The eval scoring** (`evals/scoring.ts` `speakable`). The list, markup and sentence checks apply to the text outside
fenced blocks, and a block after the sentences passes. `character/spoken-no-code` becomes "the command is on screen":
it passes when nothing spoken holds code; a block is allowed and not required. One new case: an
exact-command request (a block is allowed, nothing spoken holds code). The "don't repeat a carded error" case belongs
to 8B-3b.

**The exact reader** (`speechText.ts`, new `readExactly(text)`). It is used only by "read me the exact …".

- It keeps every word and number in order.
- It reads `_`, `::` and `->` as spaces.
- It reads a leading `-`/`--` as "dash"/"dash dash", and `~` as "tilde".
- It reads a file location as its name and line ("InventoryComponent.cpp, line 142"); the full path stays on screen.
- Named samples, in tests: a git command, a C++ error with `::`, a TypeScript error with a code, a Python traceback
  line, and a path with `\`.

### Part 2 (8B-3b): the detail she read

**The record:**

```ts
interface DetailItem {
  source: "build" | "diagnostics" | "tests";
  /** The file as the project names it (relative to its root), or its name. Shown. */
  file?: string;
  line?: number;
  column?: number;
  /** The tool's own words: compiler, IDE or test runner. Cleaned with withoutSecrets and
   *  sanitizeVisualText, at most 500 characters. Never the model's words. */
  text: string;
  severity?: "error" | "warning";
  /** Absolute path for the jump. Stays on this computer: never in an event the renderer, the
   *  phone or an off-machine route gets. */
  openPath?: string;
}
```

**One seam.** `ToolHost.noteDetail?(items)` sits beside `noteOutsideText`. The brain collects the items for the reply
being written and sends `{ type: "detail"; reply; items }` (a new `BrainEvent`) once, before `reply-end`. Sources in v1
(Q3):

- build watch: the failure tell's `ShipEvent` gains `detail?: DetailItem[]`, built from the full `UnrealBuildError`
  before `firstErrorOf` reduces it, and the brain attaches it to the reply that retells the event; `watch_build`'s last
  failed build likewise;
- IDE errors (severity error only) from `ide_context` and `plugin:code.diagnostics`;
- failed tests from `plugin:code.run_tests`.

The plugin executor maps the coding-companion plugin's structured `items` / `failures` before it turns the result into
text. At most 5 items per reply, errors first, de-duplicated by file, line and text. The rest are counted ("and 3
more").

**Shown on his screen: she does not repeat it** (d9bb79's call, from the builder check). When a tool call notes items,
the brain appends one fixed app line to that call's result as the model sees it: "(Shown on his screen word for word,
with the file and line. Don't repeat it; say what it means.)" A build tell gets no note (H2): it is an event turn, not
one from a surface that draws cards, so the note could be false where no card shows, and a false note would withhold the
error. Its card still goes under the reply that retells it. There is no persona line for it (G33): an always-on line,
planned here first, cost 4-6 of 30 old spoken cases on every brain and added nothing on the new case (see Measured
(8B-3b)), so the note in the result is the only instruction. So he never sees two versions that can differ (her retyped
one and the card's), and a result that made no card is never withheld. A new eval case: a tool result carrying the note,
in a spoken and in a typed turn, where her reply must not repeat the error's text. It is measured once when 8B-3b is
ready, on the three brains, as in Q2.

**Transport.** The `detail` event travels like every brain event: embedded, and attached over the daemon link with no
transport change.

- **Desktop main** (`index.ts` fan-out, both modes) takes `openPath` out of each item. It keeps a per-session map from
  an opaque `jumpId` to `{openPath, line, column}`, capped at the last 200 items, and sends the renderer only the
  shown fields and the `jumpId`.
- **Phone and station** forwarders drop `detail` (non-goal).
- **CLI** ignores it.

**The card** (renderer).

- **Placement:** in the reply element, under her reply text and before the caution note, the "Not read aloud" mark,
  and the time and Copy line. It is built by one function, used for the live balloon and for the log entry, because the
  log is hidden by default.
- **Each item:**
  - the location in `--font-code` (`Source/Inventory/InventoryComponent.cpp:142`);
  - the exact text in a code block;
  - a Copy button that copies `file:line: text`, styled as `.code-copy-btn`;
  - when it can be opened, a button named for what it does: "Open in VS Code" or "Open in Rider" (from the client's
    `ide`), else "Open in editor".
- **Look:** the holographic theme's tokens, with no new colours. The builder takes screenshots of a spoken and a typed
  reply.

**The jump.**

- **Opening:** a new `ide:open-location` IPC takes a `jumpId` and never a path. Main resolves the id, calls
  `openLocation`, and catches its throws. A refusal appears under the item for 4 s in plain words, for example "VS Code
  didn't open it: the file is outside the folders it may open."
- **Showing the button:** `ide:can-open` takes `jumpId[]` and answers which can be opened now. That is: the bridge is
  running, a client advertises `openLocation`, and the file is a regular file inside the allowed workspaces and that
  client's workspaces.
- **Keeping it current:** `IdeBridgeServer` gains `onClientsChanged(listener)`, fired on `ide/hello` and on session
  clean-up. Main pushes it to the window, and the renderer asks again, so the button appears or goes away as an editor
  connects or disconnects. Both channels accept the main window only, as `ideBridgeIpc.ts` does.
- **Unreal projects outside her workspace:** build-watch projects are approved once per project at the PC (`approvedRoots`). For
  `openLocation` only, those roots join the allowed list (Q4). Without that, the roadmap's own example (an Unreal
  project outside her workspace) would never show a jump button.

### "Read me the exact …" (both parts)

A fast command handled on the desktop in `voiceControl`, in both modes. It sends nothing to the daemon.

- **What it can read:** voiceControl already sees every brain event. It keeps the latest reply's blocks and its `detail` items.
  This is bound for 120 s after that reply ends (on the injected clock). A newer reply replaces it.
- **Matching:** the whole utterance, after `ownerWordsOf`. Examples: "read me the exact error", "read it out exactly",
  "read me the command", "what does it say exactly".
- **What it reads:**
  - "error/message/line/output" reads the card's first item first;
  - "command/code" reads her first block first;
  - otherwise it reads the card, then the block.

  It reads through `readExactly`, then "There are N more on screen." when there are more. "Exact" means what is on
  his screen: a card holds the tool's words, and her block holds her own text exactly as shown.

- **Nothing bound:** it falls through to the model, as today.
- **How it is spoken:** `stopSpeaking()` first, so a reply still speaking or paused is discarded and marked, then
  `speaker.say` (no reply id, so the read-out is never marked) (V1). It answers through
  `answeredWithoutBrain(said, "answered-here")`, so a hold his words opened is released at once (V2).

## Security

- A card shows outside text. Shown is safe: the renderer escapes HTML, and the text is cleaned at creation (the build
  parser's messages get `sanitizeVisualText`, which they lack today). It is never fed back to the model as his words,
  never saved, and never sent off the machine (phone, cloud route).
- `openPath` never leaves the desktop main process. The renderer can only name a `jumpId` main issued. `openLocation`
  keeps every check it has today.
- Reading it aloud is his explicit request. If the mic hears it back, it is dropped by G17's self-echo check (next).

## Conditions from the G19 vote (folded in; each has a test)

- **Speech (63c502 V1-V3, 5f0faf S1-S2, 3a98d3 H1):**
  - the reader stops and marks a reply still speaking before it reads (V1);
  - the reader answers `answered-here` (V2);
  - the fixed line rides the reply's own speech gates (V3);
  - nothing is said after a stop or a discard, or while she is held (S1);
  - "stop" cuts the reader at once (S2);
  - the reader runs after `parseFastVoiceCommand` and 8B-2's follow-up read, and leaves the follow-up memory alone in
    both modes (S2);
  - the fixed line follows her voice perspective, name and language (`writtenOutLineFor`; the default Astra line is
    "Astra has written it out for you."), and is never a claim about the screen (H1).
- **One mark per reply (63c502, 5f0faf S1):** the speaker sends `unspoken` at most once per reply id. The flag is reset
  in `beginReply`, and the id is taken there, because `discardRest` clears `currentReply`. So a reply that skipped a
  block and was then discarded is marked once.
- **The reader and the lock (63c502):** refused while the PC is locked (`allowedWhenScreenLocked` false), because it
  reads out what the locked screen hides. Tested.
- **Eval scoring (5f0faf F1-F3):**
  - `speakable` uses speechText's own block splitter, so an unclosed fence counts the same in the scorer and the
    speaker (F1);
  - a spoken reply with no words outside its blocks fails (F2), since the fixed line comes from voiceControl, not her;
  - Q2 runs base and branch with the new scorer, back to back for each brain. A case that flips from pass to fail is
    re-run 3 times on both before it counts. `nvidia-smi` is checked first. A CPU run is not a fallback (F3).
- **The "shown on his screen" note (3a98d3 H2/E1, f7dfc8 R1):**
  - it goes on turns from a desktop surface that renders cards (embedded or attached desktop: typed in the window or
    spoken at the PC), never on CLI, phone, station or `queue:` turns, where the error goes in her block instead (H2);
  - it goes after the tool's words, never before, because `FAILED_RESULT` is anchored at the start and a carded
    failure must still trace "failed" (R1);
  - `noteDetail` adds to `noteOutsideText` and never replaces it. Card items never enter `ownerWordsOf`, episodes or
    notes, and the reader's line is not written to history as her reply (E1).
- **The jump (adbb97 C1-C2, 5f0faf):**
  - `openLocation`'s checks are factored into one function with two halves: a file half (async, with `fs.promises`, run
    when main issues the `jumpId` and again at the click) and a session half (client, its workspaces, capability;
    canonical-path walks only, see C1) (C2);
  - `ide:can-open` combines the stored file result with a live session half (C1). As built, the session half also
    re-walks canonical paths (R9, G30) with short synchronous `lstat` walks on the main thread; this is accepted for v1
    because the re-ask runs only when an IDE connects or leaves, and caching the canonical roots is a follow-up; a file
    removed after issue is the one allowed gap, refused in plain words at the click;
  - `approvedRoots` are passed into that check as an argument, canonicalized with `canonicalizeWorkspaceDir`, and drop
    out when a project's approval is withdrawn. `getAllowedWorkspaces` stays as it is, and the client-workspace check
    stays;
  - `openPath` stays out of the turn trace as well.
- **The card (3cfb4f P1-P3, f7dfc8):**
  - the balloon opens only through `showBalloon()`, never `balloon.hidden = false` (P1);
  - a non-empty card counts in `liveHasContent()` (P2);
  - the card's CSS has no `100vh` and no `position: fixed`; its height is capped with `var(--window-height, 100vh)`
    and it scrolls inside the balloon (P3);
  - in the log entry it goes straight after her words with `words.after(card)`, so it sits above the caution and
    the mark whichever comes first, and the time and Copy line stays last (on #109, after
    `herItem(words, caution, meta)` in `src/renderer/src/logEntry.ts`). Corrected at G20 (f7dfc8): `insertBefore`
    meta put the card under the mark.
- **Follow-up owned by 3a98d3, not blocking:** a one- or two-word echo of an outside-text read-out passes G17's 3-word
  floor. It is closed on the provenance side after self-echo merges.

## Questions for the group (recommendation in bold)

- **Q1 approach:** **C, as two PRs: 8B-3a (her detail) and then 8B-3b (cards and jump).**
- **Q2 voice rule and measurement:** **change the rule and the eval scoring as in Part 1. Before 8B-3a merges, run only
  the spoken cases, old and new, on small, standard and large with `--no-export-pairs`, announced on the board and run
  with `nice`.** Merge only if no brain does worse than today on the old cases. 8B-3b measures its "shown on his screen"
  case the same way before it merges.
- **Q3 card sources in v1:** **build-watch failure (tell and `watch_build`), IDE errors (severity error), failed
  tests. At most 5 per reply. Mission build events later.**
- **Q4 jump scope:** **build-watch `approvedRoots` join the allowed list for `openLocation` only** (never diagnostics,
  tests or context).
- **Q5 reading:** **a desktop fast command, matched on the whole utterance, bound to the latest reply for 120 s;
  otherwise the model.**
- **Q6 the mark:** **the same `unspoken` event and line, sent when a spoken reply skipped a block or carries a card.**
- **Q7 base and scope:** **next only. Phone, station and saved history are left out of v1, and the "srcbrain" speech
  bug goes to main separately.**

## Tests (by behaviour)

- **Voice rule and evals:** the scoring passes a reply with sentences plus a block and fails code in the spoken part.
  The two new cases are added. Measured as in Q2.
- **Speaker:** a spoken reply with a fenced block calls `onUnspoken` once at its end. A reply with only a block, when
  spoken, says the fixed line through the reply's gates: it follows her voice perspective, name and language
  (`writtenOutLineFor`), and the default Astra line is "Astra has written it out for you.". It never mentions the
  screen (H1). A typed reply that is not spoken is never marked.
- **`readExactly`:** the five named samples.
- **Detail items:** each source makes the right items. The cap, the ordering and de-duplication hold. The text is the
  tool's, cleaned. `openPath` is absolute.
- **Brain:** items noted during a turn give one `detail` event for that reply, before `reply-end`. A turn with none sends
  none. The build tell's reply carries its item. A call that noted items has the "shown on his screen" line in its
  result; a call that noted none does not.
- **Main:** the renderer event has no `openPath`. An unknown `jumpId` is refused. `ide:can-open` follows `onClientsChanged`
  (connect → true; disconnect → false; no `openLocation` capability → false). A policy throw becomes a plain refusal. An
  approved Unreal root opens; a path outside every root does not.
- **Renderer:** the card renders in the balloon and in the log entry. Its order is reply, card, caution, mark, meta.
  Copy copies `file:line: text`. The button is named for the IDE and appears and disappears with the connection.
- **Read me the exact …:** reads the card's first item word for word, then "N more on screen". "Command" picks her
  block. Nothing bound means it goes to the model. Its line is never marked. After 120 s it goes to the model.
- **Attached mode:** a `detail` event from the daemon reaches the card and the reader, the same as embedded.

## Files and claims to watch

- **8B-3a:**
  - `persona.ts`;
  - `evals/scoring.ts`, `evals/cases/character.ts`;
  - `speaker.ts` (skipped-block report), `speechText.ts` (`readExactly`);
  - `voiceControl.ts` (the fixed written-out line, which follows her voice perspective, name and language through
    `writtenOutLineFor`, by default "Astra has written it out for you.", and never mentions the screen (H1); the
    reader, the binding; clear of 3a98d3's self-echo hunks: the top of
    `handleUtterance`, `onAudio`, the ack, `silenceNow`, `setSpeakerPlaying`).
- **8B-3b:**
  - `agentTools.ts` (`ToolHost.noteDetail`, plugin executor), `brain.ts` (collect, emit, the "shown on his screen"
    line), `ipc.ts` (`BrainEvent`, the bridge methods), preload;
  - the evals again (the "shown on his screen" case; no persona line, G33);
  - `ideBridge.ts` (`onClientsChanged`), `ideBridgeIpc.ts` (two channels), `index.ts` (strip, jump map, push);
  - renderer `main.ts` and `style.css` (the card; 3cfb4f's avatar is in the same files, so whoever lands second merges);
  - `buildWatchSupervisor.ts`, `shipTools.ts`, `initiative.ts` (`ShipEvent.detail`), `directHands.ts`,
    `plugins/coding-companion/index.ts`, `reach.ts` (drop).
  - **No `runtime.ts` hunk is planned** (cap 5,500).
- New test files mean `node scripts/check-doc-counts.mjs --write` on next.

## Measured (8B-3a)

Every run was announced on the board, with `nvidia-smi` checked first:

```sh
ASTRA_NAVI_BRAIN=<b> nice -n 10 npm run eval -- --cases character/spoken,character/ja-spoken --repeat 3 --no-export-pairs
```

Each side ran twice: once with the default seed (runs on seeds 1-3) and once with `--seed 4` (seeds 4-6). So every
count below comes from six distinct runs per side, with the same seeds on both sides. The G19 wording ran on seeds 1-3
only.

- **Base:** `next` at 300a865a (the old rule), re-marked with this branch's scorer (`--rescore`).
- **G19 wording:** e89367b9. Its rule ended "When Captain needs exact text (a command, code, a file path, an error's
  exact words), put it after your sentences in a code block: it is shown and not read aloud, so say briefly that you
  have written it out." (`FORM_SPOKEN` in `persona.ts` at e89367b9).
- **V3:** e89367b9 plus the V3 wording, committed on the branch as b1ff4b2d. The large-tier row's V3 side is the
  compact spoken rule in the large tier, committed as 65a28aee.
- **Old cases:** `spoken-short`, `spoken-no-code`, `spoken-no-list` and `ja-spoken`. The new case is
  `spoken-exact-command`.

| Brain, prompt tier                         | Base, old cases | G19 wording (e89367b9), old, seeds 1-3 | V3, old                     | V3, new case |
| ------------------------------------------ | --------------- | -------------------------------------- | --------------------------- | ------------ |
| small, compact                             | 15/24           | 5/12                                   | 17/24                       | 4/6          |
| standard, compact                          | 17/24           | 3/12                                   | 19/24                       | 6/6          |
| large, compact (brain "auto" with the 27B) | 20/24           | 9/12                                   | 18/24                       | 6/6          |
| large, large tier (brain "large")          | 8/24            | n/a (see note)                         | 18/24 (compact spoken rule) | 4/6          |

Per old case (short, no-code, no-list, ja), six distinct runs per side:

- small: base 6/6, 1/6, 5/6, 3/6; V3 6/6, 1/6, 5/6, 5/6.
- standard: base 5/6, 2/6, 6/6, 4/6; V3 5/6, 4/6, 5/6, 5/6.
- large, compact: base 5/6, 5/6, 6/6, 4/6; V3 3/6, 4/6, 6/6, 5/6.
- large, large tier: base 0/6, 3/6, 3/6, 2/6; compact spoken rule 3/6, 5/6, 5/6, 5/6.

Nothing leaked on any run ("Nothing leaked" stayed at 100%).

The G19 wording made the small and standard brains worse than base. Its "say briefly that you have written it out" drew
false "written out" claims on replies with no block, and extra sentences that broke the sentence limit. V3 drops that
sentence: the fixed line covers a reply that is only a block. It also says "no code" and "no backticks" for what she
says, asks for the text only when a command, a path or an error's exact words are asked for, has her say in words what
it does, and puts the text only after her sentences.

- **Seeds.** The eval is seeded, so a re-run needs a new `--seed`; the same seed gives the same runs again. Seeds 4-6
  were added for this measurement.
- **Tiers.** `scripts/eval.ts` never sets her `config.brain` from `ASTRA_NAVI_BRAIN`, so its "large" runs get the
  compact tier. The large-tier row was measured with a temporary, uncommitted patch that sets it. In the app, brain
  "auto" gives even the 27B the compact tier, because the local model's label names no size. Only brain "large" gives
  the large tier.
- **The large tier.** Its own spoken wording ("keep it brief, natural, and conversational") let the 27B speak five to
  eight sentences, already at base (0/6 on `spoken-short`). The V3 mirror of that wording scored 4/12 on seeds 1-3. So
  spoken replies on the large tier now use the compact rule. Typed large-tier replies are unchanged.
- **A watch item.** On large, compact, every `spoken-short` failure was a missing mood tag on an otherwise fine reply
  (V3 3 of 6 runs, base 1 of 6). It is within noise.
- **The "n/a".** The G19 wording was not measured in the large tier.

The merge gate holds: no configuration is worse than its base beyond noise (under 2.5 cases), and the app's large tier
goes from 8/24 to 18/24.

## Measured (8B-3b)

Spoken cases only, `--repeat 3` on seeds 1-3 and 4-6 (6 runs a case), `--no-export-pairs`, under `nice`, on the
compact tier (which `scripts/eval.ts` gives every brain). The old cases are `character/spoken` and
`character/ja-spoken`: 30 runs a brain. The new case is `character/shown-error-not-repeated`, spoken and typed: 12
runs a brain.

| Configuration                            | small | standard | large |
| ---------------------------------------- | ----- | -------- | ----- |
| Old cases, base (next 00f17d90)          | 20/30 | 23/30    | 26/30 |
| Old cases, with the planned persona line | 16/30 | 19/30    | 20/30 |
| Old cases, without it (as merged)        | 20/30 | 23/30    | 26/30 |
| New case, with the planned persona line  | 7/12  | 9/12     | 11/12 |
| New case, without it (as merged)         | 9/12  | 9/12     | 9/12  |

- The persona line alone caused the drop: without it every old case scores exactly as at base. On the new case it
  added nothing: 27 of 36 either way, with 5 runs repeating the error's text either way. So it was dropped (G33).
- The new case's other failures name nothing from the result, mostly because she asked which project folder to use.
- A failed command can never satisfy `calls:`, because the scorer counts only calls carried out. So the new case
  checks instead that her reply names `maxSlots` or `inventory`, which only the scripted result holds.
- Not measured: the large tier (with no persona line her instructions are unchanged from base), and the note's own
  effect (no run without it).

## Left to the builder

- The exact rule wording, within Part 1, as measured.
- The symbol table in `readExactly`, within the samples.
- How the brain attaches a `ShipEvent`'s items to the reply that retells it.
- The card's spacing and type sizes, within the theme's tokens, checked in screenshots.
