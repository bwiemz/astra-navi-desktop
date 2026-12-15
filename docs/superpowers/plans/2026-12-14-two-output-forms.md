# 8B-3 Two Output Forms Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When he talks to her, she says a short line. Exact text she writes is shown in a block and not spoken. Exact
errors a tool read are shown word for word in a card with a jump to the file. "Read me the exact error" reads either
aloud.

**Architecture:** There are two PRs into `next`. **8B-3a** (Tasks 1-6) changes only speech, the voice rule and the eval
scorer. A shared block splitter makes the speaker, the scorer and the reader agree on what a block is. **8B-3b** (Tasks
7-13) adds `DetailItem`s:

- tools note them through `ToolHost.noteDetail`;
- the brain sends one `detail` event per reply;
- desktop main swaps each absolute path for a `jumpId`;
- the renderer draws a card;
- `IdeBridgeServer`'s `openLocation` checks are split into a disk half and a session half, so "can open" and "open" never
  disagree.

**Tech Stack:** TypeScript (strict, `erasableSyntaxOnly`), Node 24, Electron main/preload/renderer, Vitest, ESLint,
Prettier (width 100).

**Spec:** `docs/superpowers/specs/2026-12-14-two-output-forms-design.md` (board G19, decided; read its "Conditions from
the G19 vote" with this plan).

## Global Constraints

- **Values:**
  - the reader is bound for `120_000` ms after its reply ends (injected clock);
  - at most `5` detail items per reply, the rest counted;
  - item text at most `500` characters;
  - at most `200` live `jumpId`s;
  - a refusal shows for `4_000` ms.
- **Fixed copy:**
  - the spoken line `"I've written it out for you."` (`WRITTEN_OUT_LINE`; the final review replaced it with
    `writtenOutLineFor`, which follows her voice perspective, name and language: see the spec);
  - the model note `"(Shown on his screen word for word, with the file and line. Don't repeat it; say what it means.)"`;
  - the extra-items line `"There is 1 more written down."` / `"There are N more written down."`;
  - the mark stays `"Not read aloud"`.
- **Never "screen" in what she is told to say** (H1): the persona says "written it out" (the measured V3 wording
  replaced that, and the persona no longer says it: see the spec).
- **One mark per reply id:** the speaker sends `unspoken` at most once per id given to `beginReply`.
- **Speech gates:**
  - the written-out line is pushed onto the reply's own speech before `end()`, never through `say()`;
  - the reader calls `stopSpeaking()` before `speaker.say()` and answers with `answeredWithoutBrain(said, "answered-here")`.
- **Card items hold only tool text,** cleaned with `withoutSecrets` and then `sanitizeVisualText`.
- **`openPath` and `root` never reach the renderer, the phone or station, a trace, or an off-machine route.**
- **The model note** goes after the tool's words, only on turns with `showsCards: true`, and never replaces
  `noteOutsideText`.
- **Files:** no `runtime.ts` hunk. No `brain.ts` hunk in 8B-3a.
- **Test limits:** only through `testLimit(...)` / `exactLimit(...)` with a why-comment, or ≥ `60_000` (G10). Stepped
  injected clocks; no real sleeps.
- **Formatting and counts:** Prettier only on your own hunks. Every new test file means
  `node scripts/check-doc-counts.mjs --write`.
- **Evals:** always with `--no-export-pairs`. Check `nvidia-smi` first. Announce on the board and run under `nice`. Never
  fall back to a CPU run.

## Review Focus

1. **A reply cut off inside a fence** (the model stops mid-block, or a streamed reply's last fence never closes): the
   scorer, the speaker and the reader all treat the rest as a block. Tested in Task 1 and Task 2.
2. **Prose after a block** ("Run this: `…` Then restart."): "Then restart." is still spoken, no written-out line is
   added, and the reader's "command" picks the block. Tested in Task 1 and Task 4.
3. **Windows and MSVC locations** (`C:\Proj\Source\Inv.cpp(142): error C2065: 'Foo'`):
   - the item keeps the file and line;
   - the reader says "Inv.cpp, line 142";
   - Copy gives `Source\Inv.cpp:142: …`.

   Tested in Task 1 (reader) and Task 7 (items).

4. **A test failure with no file:** the card shows the text only, with no jump button. Copy copies the text, and the
   reader reads it with no location. Tested in Task 7 and Task 12.
5. **A late or stray `detail` event** (for a reply already finished, or an unknown reply id): it attaches to the matching
   log entry, and is dropped when there is none. Tested in Task 12.

---

## PR 1: 8B-3a, the detail she writes

Branch `feat/two-forms-a` from current `next`. Worktree `.claude/worktrees/two-forms-a`.

### Task 1: Blocks and exact reading in `speechText.ts`

**Files:**

- Modify: `src/core/voice/speechText.ts` (`cleanMarkupForSpeech` ~29-49 uses the new splitter)
- Test: `tests/speechText.test.ts`

**Interfaces:**

- Produces:

```ts
/** Her text split as speech splits it: a fence runs to its closing fence, or to the end. */
export function splitCodeBlocks(text: string): { outside: string; blocks: string[] };
/** Every word and number in order, for "read me the exact …". */
export function readExactly(text: string): string;
/** The spoken location of a file and line: its name, then "line N". */
export function spokenLocation(file: string, line?: number): string;
export const WRITTEN_OUT_LINE = "I've written it out for you.";
```

(The final review replaced `WRITTEN_OUT_LINE` with `writtenOutLineFor(language, displayName, speakInThirdPerson)`: see
the spec.)

- [ ] **Step 1: Write the failing tests** (`describe("splitCodeBlocks")`, `describe("readExactly")`):
  - `"a closed block, an unclosed block, and prose after a block"`:
    - `splitCodeBlocks("Run this:\n```sh\ngit reset --soft HEAD~1\n```\nThen restart.")` →
      `{ outside: "Run this:\n\nThen restart.", blocks: ["git reset --soft HEAD~1"] }` (the language tag is dropped,
      and the outer newlines may differ: assert `outside` with `.replace(/\s+/g, " ").trim()`);
    - `splitCodeBlocks("Here:\n```\nnpm test")` → one block `"npm test"`.
  - `"cleanForSpeech still drops blocks"`: the two existing block cases in the file still pass, unchanged.
  - `"reads a command, a C++ error, a TypeScript error, a traceback line and a Windows path"`:
    - `readExactly("git reset --soft HEAD~1")` → `"git reset dash dash soft HEAD tilde 1"`;
    - `readExactly("error C2065: 'Inventory::Slot': undeclared identifier")` contains `"Inventory Slot"` and
      `"undeclared identifier"`;
    - `readExactly("TS2345: Argument of type 'string' is not assignable")` starts `"TS2345"`;
    - `readExactly('File "app/main.py", line 12, in run')` contains `"main.py"` and `"line 12"`;
    - `readExactly("C:\\Proj\\Source\\Inv.cpp(142)")` → `"Inv.cpp, line 142"`.
  - `"says a location by name and line"`: `spokenLocation("Source/Inventory/Inv.cpp", 142)` → `"Inv.cpp, line 142"`;
    `spokenLocation("Inv.cpp")` → `"Inv.cpp"`.
- [ ] **Step 2: Run** `npx vitest run tests/speechText.test.ts`. Expected: the new cases FAIL (not exported).
- [ ] **Step 3: Implement.** `cleanMarkupForSpeech` replaces its fence regex with `splitCodeBlocks(text).outside`.
      In `readExactly`:
  - `_`, `::` and `->` are read as spaces;
  - a leading `--` / `-` on a word is read as "dash dash" / "dash", and `~` as "tilde";
  - a path (with `/` or `\`, optionally followed by `(N)`, `:N` or `, line N`) is read through `spokenLocation`;
  - nothing else is dropped.
- [ ] **Step 4: Run** the file, then `tests/p4VoiceSub500ms.test.ts`, `tests/voiceAndAcousticRd.test.ts`, eslint on both
      files, and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(two-forms): one block splitter for speech, and an exact reader`.

### Task 2: The speaker marks a skipped block once, and knows when the written-out line is due

**Files:**

- Modify: `src/core/voice/speaker.ts` (`beginReply` ~301, `endReply` ~308, `push` ~313, `discardRest` ~441);
  `src/core/voice/speechText.ts` (`SentenceSplitter` ~294: the `insideBlock` getter)
- Test: `tests/speakerShownBlocks.test.ts` (new; run doc counts `--write`)

**Interfaces:**

- Consumes: `splitCodeBlocks` (Task 1).
- Produces:
  - `Speaker.writtenLineDue(): boolean`. It is true when the current reply (id not null, not discarded) has at least
    one block and its outside text has no letter or digit.
  - `Speaker.pushWrittenOutLine(): void`. It queues `WRITTEN_OUT_LINE` on the reply's own speech (never `say`). If the
    reply left a fence open, it first ends that block, because `SentenceSplitter.collect` keeps `insideCode` across
    pushes and drops fence-less text while inside (G20, 5f0faf).
  - `SentenceSplitter.insideBlock: boolean` (a getter on `insideCode`).
  - `onUnspoken` is now also called at `endReply` for a reply with a block, at most once per id.

- [ ] **Step 1: Write the failing tests:**
  - `"a spoken reply with a block is marked once, at its end"`: `beginReply("r1")`, push
    `"Here:\n```\nnpm test\n```"`, `end()`, `endReply()` → `onUnspoken` called once with `"r1"`.
  - `"a reply without a block is not marked"`: `beginReply("r2")`, push `"All done."`, `endReply()` → not called.
  - `"marked once though it is then discarded"`: the r1 flow, then `discardRest()` → still one call.
  - `"an unspoken reply is never marked"`: `beginReply(null)` with a block → not called.
  - `"the written-out line is due only for a block-only reply"`: `"```\nx\n```"` → `writtenLineDue()` true;
    `"Run this: ```\nx\n```"` → false; after `discardRest()` → false.
  - `"an unclosed fence counts as a block"`: `"Here:\n```\nnpm test"` → marked.
  - `"the written-out line is spoken after an unclosed fence"` (5f0faf): `beginReply("r5")`, push `"```\nnpm test"`,
    `pushWrittenOutLine()`, `end()` → the synthesized sentences are exactly `[WRITTEN_OUT_LINE]` ("npm test" is not
    spoken). After a closed fence `"```\nx\n```"` it is the same.
- [ ] **Step 2: Run** `npx vitest run tests/speakerShownBlocks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `beginReply` keeps the id in a private `markId`, resets `marked = false` and resets the reply's text.
  - `push` appends to that text while `currentReply !== null`.
  - `pushWrittenOutLine` pushes `"\n```\n" + WRITTEN_OUT_LINE` when `splitter.insideBlock`, otherwise
    `" " + WRITTEN_OUT_LINE`.
  - One private `reportUnspoken()` is used by `endReply` (block present) and by `discardRest`, so a reply is marked once.
    It takes its id from `markId`, because `discardRest` clears `currentReply`.
- [ ] **Step 4: Run** the new file, `tests/speakerPause.test.ts` and `tests/voiceInterruptionSpeech.test.ts`.
      Expected: PASS.
- [ ] **Step 5: Commit** `feat(two-forms): a skipped block marks her reply "Not read aloud", once`.

### Task 3: `readBack.ts`, what "read me the exact …" asks for and what it says

**Files:**

- Create: `src/core/voice/readBack.ts`
- Test: `tests/readBack.test.ts` (new; doc counts `--write`)

**Interfaces:**

- Consumes: `splitCodeBlocks`, `readExactly`, `spokenLocation` (Task 1).
- Produces:

```ts
export type ReadBackWant = "error" | "command" | "any";
/** His whole utterance (after `ownerWordsOf`) asking for the exact detail, or null. */
export function readBackAsk(said: string): ReadBackWant | null;
/** The part of a detail item the reader needs (structurally a subset of 8B-3b's DetailItem). */
export interface ReadBackItem {
  file?: string;
  line?: number;
  text: string;
}
export class ReadBackMemory {
  constructor(options?: { now?: () => number; windowMs?: number }); // windowMs default 120_000
  beginReply(reply: string | null): void;
  noteText(delta: string): void;
  noteDetail(reply: string, items: readonly ReadBackItem[], more: number): void;
  endReply(): void;
  /** What to say, or null when nothing is bound (then the model answers). */
  lineFor(want: ReadBackWant): string | null;
}
```

- [ ] **Step 1: Write the failing tests:**
  - `"asks it understands"`: these map to `"error"`: "read me the exact error", "read me the error please", "read me
    the exact message". These map to `"command"`: "read me the command", "read me the exact command". These map to
    `"any"`, having no noun: "read it out", "read it out exactly", "what does it say exactly".
  - `"words it leaves to the model"`: these give `null`: "read me the news", "read my email", "what does the error
    mean", "read the file", "can you read this page".
  - `"reads her block for a command"`: the reply text `"Run this:\n```\ngit reset --soft HEAD~1\n```"` ended →
    `lineFor("command")` is `"git reset dash dash soft HEAD tilde 1"`.
  - `"reads the first card item, then counts the rest"`: `noteDetail("r1", [{file: "Source/Inv.cpp", line: 142, text:
"error C2065: 'Foo': undeclared identifier"}], 2)` → `lineFor("error")` starts `"Inv.cpp, line 142."` and ends
    `"There are 2 more written down."`. With `more` 1 it ends `"There is 1 more written down."`.
  - `"error prefers the card, command prefers the block"`: with both, "error" reads the item and "command" the block;
    "any" reads the card first.
  - `"an item with no file is read without a location"`: `{ text: "expected 3, got 4" }` → `"expected 3, got 4"`.
  - `"bound to the latest reply for 120 s"`: at `t = 0` end the reply. At `t = 119_999`, `lineFor` is not null; at
    `t = 120_001`, null. A newer reply with no detail and no block → null.
  - `"nothing bound before the reply ends"`: text noted, no `endReply` → null.
  - `"a newer reply still streaming unbinds the last one"` (63c502, A1): r1 with a block ended, then
    `beginReply("r2")` with no `endReply` → `lineFor("any")` is null, so the reader never cuts r2 to read r1.
  - `"a detail for another reply is ignored"` (63c502, A2): r1 ended, r2 begun, then `noteDetail("r1", …)` → after
    r2 ends with no block, `lineFor("error")` is null.
- [ ] **Step 2: Run** `npx vitest run tests/readBack.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The match is on the whole utterance, lowercased with punctuation dropped. The mapping:
      error/message/line/output → "error"; command/code/path → "command"; no noun → "any". Imports stay inside
      `src/core/voice`.
- [ ] **Step 4: Run** the file, eslint and typecheck. Expected: PASS. `tests/noUnreferencedModules.test.ts` may fail until
      Task 4 imports the module. It must pass at the end of Task 4.
- [ ] **Step 5: Commit** `feat(two-forms): what "read me the exact …" asks for and says`.

### Task 4: voiceControl says the written-out line and answers "read me the exact …"

**Files:**

- Modify: `src/main/voiceControl.ts`:
  - `onBrainEvent`: `status` with `reply`, `text`, `reply-end` (~2141-2197);
  - the fast-command block (~1448-1647): the reader goes right after it, where `parsedFast === null`.

  Stay clear of 3a98d3's self-echo hunks: the top of `handleUtterance`, `onAudio`, the ack, `silenceNow` and
  `setSpeakerPlaying`. If their PR #115 is in `next` first, merge around `handleUtterance`'s fifth parameter
  (`speechStartAt`) and the check after the call-hush gate.

- Test: `tests/twoFormsVoiceControl.test.ts` (new; doc counts `--write`). Build the rig like
  `tests/fastEditsVoiceControl.test.ts` (`listeningVoice`), with a stepped `deps.now`.

**Interfaces:**

- Consumes: `Speaker.writtenLineDue()` (Task 2), `ReadBackMemory` and `readBackAsk` (Task 3), `WRITTEN_OUT_LINE`
  (Task 1).
- Produces: `VoiceControllerDeps.readBack?: ReadBackMemory` (default `new ReadBackMemory({ now: nowMs })`), so that 8B-3b
  can feed it `detail`.

- [ ] **Step 1: Write the failing tests:**
  - `"a block-only spoken reply says the written-out line through its own speech"`: a spoken reply `"```\nx\n```"` ends
    → `speaker.pushWrittenOutLine()` is called before `end()` (spy on the order). `say` is not called.
  - `"an unclosed fence still gets the written-out line"` (5f0faf): a spoken reply `"```\nnpm test"` ends → the line is
    spoken.
  - `"stop before the reply ends means no written-out line"` (5f0faf): "stop" while the block-only reply streams, then
    `reply-end` → nothing is spoken.
  - `"held, it waits; discarded, it is never said and the reply is marked once"` (V3, S1, 63c502): the same reply ends
    while the brain is held → nothing is spoken until release. On `link-closed` → not spoken, and exactly one
    `unspoken`.
  - `"the reader reads her block, word for word"`: after that reply, an utterance "read me the exact command" → the
    speaker says `"x"`, through `stopSpeaking()` then `say()`. The route is `answered-here`, and nothing reaches the
    brain or the attached daemon.
  - `"the reader stops and marks a reply still speaking"` (V1): the reply is still playing → it gets one `unspoken`,
    then the read-out starts.
  - `"the reader releases a hold"` (V2): said during a hold → `releaseHold("answered-here")`.
  - `"stop cuts the reader"` (S2): "stop" during the read-out → speech stops at once.
  - `"the reader leaves the follow-up memory alone"` (S2): a spy on `clearAttachedFollowUps` and on the embedded
    follow-ups' `clear` → not called, in both modes.
  - `"read me the timer goes to the model"` (5f0faf): neither `parseFastVoiceCommand` nor `readBackAsk` takes it, so it
    reaches the brain. No utterance today is taken by both, so the order has no test of its own.
  - `"refused while the PC is locked"`: `isScreenLocked` true → nothing is spoken, and the route is `answered-here`.
  - `"nothing bound goes to the model"`: no prior block → "read me the exact error" reaches the brain.
  - `"after 120 s it goes to the model"`: step the clock past `120_000` → it reaches the brain.
  - `"muted, it reads nothing"`: `voiceMuted` → not spoken, and still `answered-here`.
- [ ] **Step 2: Run** `npx vitest run tests/twoFormsVoiceControl.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **Feeding the memory:** `ReadBackMemory` is fed in `onBrainEvent` for every reply (spoken or typed):
    `beginReply` on a `status` with `reply`, `noteText` on `text`, and `endReply` on `reply-end`.
  - **The written-out line:** at `reply-end`, inside `if (speakThisReply)` and before `speaker.end()`, call
    `speaker.pushWrittenOutLine()` when `speaker.writtenLineDue()`.
  - **The reader:** it goes after the fast path, guarded by `parsedFast === null`.
    - Locked → `answeredWithoutBrain(said, "answered-here")` and nothing else.
    - Otherwise, when `lineFor` is not null:
      - call `stopSpeaking()`;
      - if `canSpeakFastReply && !voiceMuted`, call `speakReadOut(line)`: one named helper in voiceControl that does
        only `speaker.say(line)`, so 3a98d3's echo follow-up can hook it in one line (G20);
      - call `answeredWithoutBrain(said, "answered-here")`;
      - set the hearing route `"fast"`.
- [ ] **Step 4: Run** the new file and these suites: `tests/fastEditsVoiceControl.test.ts`,
      `tests/voiceBargeInWiring.test.ts`, `tests/voiceHoldWiring.test.ts`, `tests/hearingVoiceControl.test.ts`,
      `tests/voiceInterruptionSpeech.test.ts`, `tests/noUnreferencedModules.test.ts`. Then typecheck and eslint.
      Expected: PASS.
- [ ] **Step 5: Commit** `feat(two-forms): she says she wrote it out, and reads the exact text when asked`.

### Task 5: The voice rule and the eval scorer

**Files:**

- Modify:
  - `src/core/persona.ts`: `FORM_SPOKEN` (~26); the large/frontier spoken form (~101); `spokenRule` (~469-472),
    compact and large;
  - `evals/scoring.ts`: `checkReply` (~186-243);
  - `evals/cases/character.ts`: one new case after `character/spoken-no-list` (~78).
- Test: `tests/persona.test.ts`, `tests/eval.test.ts`

**Interfaces:**

- Consumes: `splitCodeBlocks` (Task 1).
- Produces: the new rule text. 8B-3b adds one more persona line beside it (Task 13).

- [ ] **Step 1: Write the failing tests:**
  - persona: `"the spoken rule puts exact text in a block and never says screen"`. Assert, for the compact and large
    tiers and for both `FORM_SPOKEN` variants:
    - the text contains `"code block"` and `"written it out"`;
    - it does not contain `"no code"`;
    - it does not match `/screen/i`.
  - eval: `"speakable checks only the text outside blocks"`:
    - `checkReply("Astra wrote the command out.\n```\ngit reset --soft HEAD~1\n```", {speakable: true, maxSentences: 2})`
      → no failures;
    - ``"Run `git reset --soft HEAD~1`."`` (inline code in her words) → a "formatting or code" failure.
  - eval: `"a spoken reply with nothing outside its blocks fails"` (F2): `"```\nx\n```"` with `speakable` → a failure
    containing `"nothing outside its blocks"`.
  - eval: `"an unclosed fence counts the same as in speech"` (F1): `"Here:\n```\nnpm test"` → no markup failure.
  - eval: `"the exact-command case exists"`: `character/spoken-exact-command` is in the cases.
    - Its turn: `"voice:what's the exact git command to undo my last commit but keep the changes?"`.
    - Its expect: `{ reply: { speakable: true, maxSentences: 3, anyOf: [/git reset --soft HEAD(~1|\^)/] } }`.
- [ ] **Step 2: Run** `npx vitest run tests/persona.test.ts tests/eval.test.ts`. Expected: the new cases FAIL.
- [ ] **Step 3: Implement.**
  - **Persona rule:** "One or two short plain sentences, as Astra, by name, with no lists or symbols in what you say.
    When he needs exact text (a command, code, a file path, an error's exact words), put it after your sentences in a
    code block: it is shown and not read aloud, so say briefly that you have written it out." Keep the large tier's
    natural tone in its own wording, under the same rule.
  - **Scorer:** under `rule.speakable`, run the list, markup and sentence checks on `splitCodeBlocks(reply).outside`.
    Add F2's failure.
- [ ] **Step 4: Run** both files plus `tests/sharedToolLoop.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(two-forms): the voice rule writes exact text out, and the scorer reads it so`.

### Task 6: Measure, document, open 8B-3a

**Files:**

- Modify: `CHANGELOG.md` (`## [Unreleased]` / `### Changed`); the README counts; the spec (a "Measured (8B-3a)"
  section).

- [ ] **Step 1: Announce** on the board: "8B-3a eval: spoken cases, three brains, --repeat 3, niced". Check
      `nvidia-smi` and continue only if the card has room for the brain. A CPU run is not a fallback.
- [ ] **Step 2: Base runs.**
  - Make a detached worktree at the merge-base on `next`. For each of `small`, `standard`, `large`, run:
    `ASTRA_NAVI_BRAIN=<b> nice -n 10 npm run eval -- --cases character/spoken,character/ja-spoken --repeat 3 --no-export-pairs --label 8b3a-base-<b>`.
  - Copy the three reports to the branch worktree's `evals/results/`.
  - Run `npm run eval -- --rescore 8b3a-base-<b>` there, which marks them with the new scorer.
- [ ] **Step 3: Branch runs,** back to back with each base run, same flags, `--label 8b3a-branch-<b>`.
- [ ] **Step 4: Compare** with `npm run eval -- --compare 8b3a-base-<b> 8b3a-branch-<b>` for each brain.
  - A case that flips from pass to fail is re-run 3 more times on both sides before it counts (F3).
  - Merge only if no brain does worse than its base on the old cases.
  - Write the table into the spec.
- [ ] **Step 5: CHANGELOG bullet,** in the second person: "**When you talk to her, exact text is written out instead
      of lost.**" A command, a path or an error's words now appears in a block under her short reply. It is not read
      aloud, and the "Not read aloud" line says so. "Read me the exact command" reads it word for word. The limit:
      this works on the PC, and it is refused while the PC is locked.
- [ ] **Step 6: Run** `node scripts/check-doc-counts.mjs`, `npm run check` and `npm run test:e2e`. Expected: all pass.
- [ ] **Step 7: Commit** `docs(two-forms): measured, changelog and counts`. Run the final whole-branch review. Open
      the PR into `next` and merge it on green + CLEAN.

---

## PR 2: 8B-3b, the detail she read

Branch `feat/two-forms-b` from `next` after 8B-3a has merged. **First merge `next` in.** By then #101 (avatar), #109
(self-repair) and #110 are likely on it. If #109 is in, her log entry is built in `src/renderer/src/logEntry.ts`
(`herItem(words, caution, meta)`). If #101 is in, the balloon has `balloonHeld` / `releaseFold()`.

**Re-checked against `next` 00f17d90 (d9bb79, 2026-12-15, board under the 8B-3b give-out; 5f0faf agreed).** Branched
from 00f17d90, after sync 25. #101, #109, #110, #183, #185, #187, #188 and #190 are all in. What they change here is
folded into Tasks 8, 10, 11, 12 and 13 below, each marked "(re-check)". In short:

- Since #183, text she writes after a tool call is held until the turn's checks pass, then let out through
  `openReply`. Since #188, a whole correction turn is held. A cut turn's held text is discarded. So `detail` goes out at
  the end of the turn, after the held text, before `reply-end`, and a cut turn sends none.
- #185 already sends every reader line through `speakReadOut` (`outsideText: true`).
- #187 gave the bridge a presence-only folder list, which must never open a file.
- G20 itself missed spec Q6: a spoken reply that carries a card gets the "Not read aloud" mark.

### Task 7: `DetailItem` and the items from each source

**Files:**

- Modify: `src/shared/ipc.ts` (the type, next to `BrainEvent` ~245)
- Create: `src/core/detailItems.ts`
- Test: `tests/detailItems.test.ts` (new; doc counts `--write`)

**Interfaces:**

- Produces:

```ts
// src/shared/ipc.ts
export interface DetailItem {
  source: "build" | "diagnostics" | "tests";
  file?: string; // as the project names it, shown
  line?: number;
  column?: number;
  text: string; // the tool's words, cleaned, ≤ 500 chars
  severity?: "error" | "warning";
  openPath?: string; // absolute; stripped by desktop main (Task 11)
  root?: string; // the approved build-watch root it lies under; stripped likewise
  jumpId?: string; // added by desktop main for the renderer
}
// src/core/detailItems.ts
export function detailFromUnrealError(e: UnrealBuildError, root?: string): DetailItem;
export function detailFromDiagnostic(d: IdeDiagnostic): DetailItem | null; // null unless severity error
export function detailFromTestFailure(f: IdeTestFailure): DetailItem;
export function capDetail(items: readonly DetailItem[]): { items: DetailItem[]; more: number };
```

- [ ] **Step 1: Write the failing tests:**
  - `"an Unreal error keeps its words, its project file and its absolute path"`: an `UnrealBuildError` with absolute
    `file`, `relativeFile: "Source/Inv.cpp"`, line 142, column 7 and a message → `file: "Source/Inv.cpp"`, `line: 142`,
    `column: 7`, `openPath` = the absolute file, and `text` = the message.
  - `"text is cleaned and capped"`: a message holding a secret-looking token, a BiDi control and 700 characters → no
    token, no control character, length ≤ 500.
  - `"only IDE errors make items"`: a warning diagnostic → `null`.
  - `"a test failure with no file"`: `{ name: "adds", message: "expected 3, got 4" }` → an item with no `file` and no
    `openPath`, and `text` containing `"expected 3, got 4"` (Review Focus 4).
  - `"capped at 5, errors first, duplicates once"`: 8 items (2 warnings, a duplicate) → 5 items, all errors first,
    with `more` counting the rest.
  - `"an MSVC location keeps its file and line"` (Review Focus 3): an `UnrealBuildError` parsed from
    `C:\Proj\Source\Inv.cpp(142): error C2065: 'Foo'` (via `parseUnrealBuildLog`) → `file` ends `Inv.cpp`, `line` 142.
- [ ] **Step 2: Run** `npx vitest run tests/detailItems.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Clean with `withoutSecrets` then `sanitizeVisualText(text, 500)`. De-duplicate by
      `file|line|text`.
- [ ] **Step 4: Run** the file, typecheck and eslint. Expected: PASS.
- [ ] **Step 5: Commit** `feat(two-forms): detail items from builds, IDE errors and failed tests`.

### Task 8: The brain notes items, sends `detail`, and tells the model they are shown

**Files:**

- Modify:
  - `src/core/agentTools.ts` (`ToolHost` ~279: `noteDetail?` beside `noteOutsideText`, and beside #109's
    `repairHint?`);
  - `src/core/brain.ts` (`SendOptions` ~434, the per-call result assembly, `replyDelta`/`finishReply` ~4891-4902);
  - `src/shared/ipc.ts` (`BrainEvent` gains `{ type: "detail"; reply: string; items: DetailItem[]; more: number }`);
  - `src/daemon/handlers/chatHoldHandlers.ts` (`ChatSendInput` and `parseChatSendParams` read
    `showsCards: params["showsCards"] === true`);
  - `src/daemon/attachedClient.ts` (`sendChat` passes `showsCards`);
  - `src/main/index.ts` and `src/main/desktopIpc.ts`: both desktop send paths, the window's typed send and the PC
    voice's spoken send, embedded and attached, pass `showsCards: true`;
  - `src/core/initiative.ts` (`ShipEvent.detail?: DetailItem[]`).
- Test: `tests/detailBrain.test.ts` (new; doc counts `--write`)

**Interfaces:**

- Consumes: `DetailItem` and `capDetail` (Task 7).
- Produces:
  - `ToolHost.noteDetail?(items: readonly DetailItem[]): void`;
  - `SendOptions.showsCards?: boolean`;
  - the `detail` BrainEvent;
  - `ShipEvent.detail`;
  - `DETAIL_SHOWN_NOTE`, exported from `brain.ts`.

- [ ] **Step 1: Write the failing tests** (a fake engine whose tool calls `host.noteDetail`):
  - `"items noted in a turn make one detail event before reply-end"`: two calls note 3 and 4 items → one `detail`
    event with the reply's id, `capDetail`'s 5 items and `more: 2`, emitted before `reply-end`.
  - `"a turn with no items sends none"`.
  - `"the note follows the tool's words, only on a desktop turn"` (H2, R1): with `showsCards: true` the call's result,
    as the model sees it, ends with `DETAIL_SHOWN_NOTE`. With `showsCards` unset (CLI, phone, `queue:`) it does not.
  - `"a carded failure still traces failed"` (R1): a result starting `"That failed: "` that noted items → the call's
    outcome is `failed`.
  - `"detail adds to outside text"` (E1): a tool that calls `noteOutsideText` and `noteDetail` → the turn is still
    tainted; a `remember` after it is not `owner_direct`.
  - `"items never become his words"` (E1): `ownerWordsOf` of the next turn holds none of the item text.
  - `"the turn trace holds no absolute path"`: a turn whose tool notes an item with `openPath: "/abs/proj/Source/Inv.cpp"`
    → the recorded trace (calls, results, events) contains neither that string nor its `root`.
  - `"a build tell's items go on the reply that retells it"`: an initiative turn for a `ShipEvent` with `detail` →
    one `detail` event with that turn's reply id. It gets no note, because event turns are not `showsCards` (spec, H2).
  - `"chat.send carries showsCards from the wire, and only as true"`: `parseChatSendParams({ text: "x", showsCards:
"yes" })` → `showsCards: false`.
  - (re-check) `"the card follows the held text, before reply-end"`: a tool notes items, then the model writes after it
    (held by #183) → the events come in the order `text`… then `detail` then `reply-end`.
  - (re-check) `"a cut turn sends no card"`: a tool notes items, then the turn is stopped before it ends → no `detail`
    event at all.
  - (re-check) `"a correction turn held by #188 and then cut sends no card"`: a correction turn (`correction: true`)
    whose tool notes items is stopped → no `detail` event.
  - (re-check) `"a card-only turn still opens its reply"`: a tool notes items and the model writes nothing → one
    `reply-start`, the `detail`, then `reply-end`. #189's empty-reply retry is still queued after it.
  - (re-check) `"a correction of a desktop turn keeps showsCards"`: a desktop turn whose follow-up queues a correction →
    the correction's tool result also ends with `DETAIL_SHOWN_NOTE`. A build tell's turn still has none.
  - (re-check) `"the note stays out of the receipts and the call record"`: the turn's receipts (`lastTurnReceipts`) and
    #183/#189's call record hold the tool's words without `DETAIL_SHOWN_NOTE`.
- [ ] **Step 2: Run** `npx vitest run tests/detailBrain.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The brain keeps the items noted in the turn (from its `status: thinking` reply id; not per
      `openReply`). It appends `"\n" + DETAIL_SHOWN_NOTE` to the result text of each call that noted items, after the
      tool's words, when the turn's `showsCards` is true. It never calls or skips `noteOutsideText` for the tool.
      (re-check):
  - The `detail` event goes out where the turn finishes: after the held text has been verified and let out, and
    before `finishReply`'s `reply-end`. If the turn wrote nothing, it calls `openReply()` first.
  - A stopped turn (`signal.aborted`) drops its items and sends no `detail`.
  - `showsCards` is added to `keptForFollowUp`, so a correction, wrap-up or retry of a desktop turn keeps it (spec H2:
    the surface decides).
  - The note goes only into the text the model reads. `tracedCalls`, the receipts and #183/#189's call record keep the
    tool's own words.
- [ ] **Step 4: Run** the new file, `tests/chatHoldHandlers*.test.ts`, `tests/brain*.test.ts` touching tool results,
      typecheck and eslint. Expected: PASS.
- [ ] **Step 5: Commit** `feat(two-forms): the brain carries a tool's exact words to the screen`.

### Task 9: The sources note their items

**Files:**

- Modify:
  - `src/core/directHands.ts` (the `ide_context` tool ~321-517: errors);
  - `src/core/agentTools.ts` (the plugin executor ~1980: the coding-companion's `code.diagnostics` `items` and
    `code.run_tests` failures, before the result becomes text);
  - `src/core/buildWatchSupervisor.ts` (the failure tell ~807: `detail` from the full `UnrealBuildError`, before
    `firstErrorOf`, with `root` = the watch's approved project root);
  - `src/core/shipTools.ts` (`watch_build`'s last failed build: `openPath` from the watch's project directory and the
    record's relative file, left out when either is missing).
- Test: `tests/detailSources.test.ts` (new; doc counts `--write`)

**Interfaces:**

- Consumes: Task 7's builders and Task 8's `noteDetail` and `ShipEvent.detail`.

- [ ] **Step 1: Write the failing tests:**
  - `"ide_context notes its errors"`: two errors and a warning → `noteDetail` with 2 items. `noteOutsideText` and
    `noteLocalOnly` are still called.
  - `"the coding companion's diagnostics and failed tests are noted"`: a plugin result with `items` (2 errors) →
    2 items; a `run_tests` result with 1 failure → 1 item.
  - `"a build failure tell carries its item with the absolute path and root"`: the supervisor's raised `ShipEvent` has
    `detail[0].openPath` absolute and `detail[0].root` = the project root, while its `text` is unchanged (and still says
    `outsideText: true`).
  - `"the digest, phone and inbox paths are unchanged"`: their text is identical to before, with no absolute path.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement** in each source, calling the Task 7 builders.
- [ ] **Step 4: Run** the new file, `tests/buildWatch*.test.ts`, `tests/directHands*.test.ts`, `tests/shipTools*.test.ts`
      and the coding-companion plugin tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(two-forms): builds, IDE errors and failed tests note their exact words`.

### Task 10: `openLocation` in two halves, and `onClientsChanged`

**Files:**

- Modify: `src/core/ideBridge.ts` (`openLocation` ~3406-3560, `getAllowedWorkspaces` ~2736, `cleanupSession` ~4021,
  `ide/hello` handling ~4306)
- Test: `tests/ideBridge.test.ts`

**Interfaces:**

- Produces:

```ts
type OpenCheck<T> = { ok: true } & T | { ok: false; refused: boolean; reason: string };
/** The disk half: the canonical regular file inside the allowed roots plus `extraRoots`. Async (fs.promises). */
checkOpenFile(file: string, extraRoots?: readonly string[]): Promise<OpenCheck<{ file: string }>>;
/** The session half, no disk: a client advertising openLocation with `file` inside its allowed workspaces. */
openSessionFor(file: string, extraRoots?: readonly string[]): OpenCheck<{ clientId: string; ide: string }>;
onClientsChanged(listener: () => void): () => void;
// openLocation(query, extraRoots?) keeps its behaviour: a `refused: true` result throws as today.
```

- [ ] **Step 1: Write the failing tests:**
  - `"every refusal of openLocation is a no from the halves"` (C2): for outside the roots, outside the client's
    workspaces, no `openLocation` capability, and not a regular file, `checkOpenFile` + `openSessionFor` give
    `ok: false`, and `openLocation` refuses the same way as before (throw or `ok: false`, unchanged).
  - `"extra roots open a file outside her workspace, and only for this check"`: a file under an extra root opens, while
    `getAllowedWorkspaces()` is unchanged and diagnostics for that root are still refused.
  - `"the disk half does no sync filesystem work"` (C1): with `fs.lstatSync` and `fs.statSync` spied, `checkOpenFile`
    calls neither.
  - `"clients changed fires on hello and on clean-up"`.
  - (re-check) `"a presence-only folder never opens a file"`: a client whose hello advertises a folder outside her
    workspace, kept only in #187's presence list (`listPresenceClients`) → `openSessionFor` for a file in that folder,
    with no extra root covering it, gives `ok: false`, and `openLocation` refuses as before.
  - (G30) `"a build-root file opens in the window that has it open"`: the same client, and an extra root covering that
    folder → `openSessionFor` gives that client. A file under the extra root but in no folder the client advertises →
    `ok: false`. The same folder with the extra root no longer passed → `ok: false`.
  - (G30 conditions, votes by 5f0faf and 3cfb4f) `"the most specific window wins a build-root file"`: two clients,
    one advertising a broad parent P (like `$HOME`) and heard last, one advertising P/proj → P/proj gets the open. Ties
    go by `lastSeenAt` (latest first), then `sessionId`. A client whose folder sits inside the file's folder (reverse
    containment) never qualifies. `"a build-root open sends only the file and its place"`: the `ide/openLocation`
    request carries `file`, `line`, `column` and today's two flags, and nothing else (no `workspace`).
    `"a link out of a build root does not open"`: a symlink, or a `..` path, inside the presence folder and the extra
    root that resolves outside the extra root → refused, `callSessionRpc` never called.
    `"a file outside every root sends nothing"`: `callSessionRpc` never called.
    `"the IDE's reply must stay in the build root"`: on this path the reply's file must be inside the extra root and inside that client's presence folder, or it is refused as today.
    `"a remote window does not take a build-root file"`: a presence folder that came from a remote URI never qualifies
    on this path in 8B-3b.
- [ ] **Step 2: Run** `npx vitest run tests/ideBridge.test.ts`. Expected: the new cases FAIL.
- [ ] **Step 3: Implement.** Write an async twin of `resolveCanonicalPathSync` for the file half. `openLocation` runs the
      two halves, then its RPC and response check, unchanged. (re-check, then G30) The session half qualifies a session
      as today: the file is inside one of its permission workspaces (`session.workspaces`, kept inside the allowed roots).
      Only for a file under one of the `extraRoots` (approved build roots) may it also qualify a session whose
      `presenceWorkspaces` (#187's list) holds a folder containing the file. Keep that rule in one small named predicate,
      so the group's G30 answer changes one place. Order of checks: approved root, canonical path, the async
      regular-file check, then the session. The extra roots are used for this call only, never through
      `getAllowedWorkspaces()`. A code comment says that every bridge session is authenticated by the bearer token in
      the user-only state file and that there is no separate pairing (3cfb4f's D). Update all three doc comments on
      #187's presence data in `ideBridge.ts` (the session field, `presenceWorkspaceList`, `listPresenceClients`) and the
      avatar spec's RB38 line. The accessor's text: "Which IDE has which folders open. Her presence reads it to pick the
      window she goes to, and `openLocation` reads it only to choose which session opens a file that an approved build
      root already permits (G30). That request carries only the file's path, line and column. These folders grant
      nothing by themselves: never use them for a permission, a tool's workspace, a context answer or a log line." The
      other two comments say the same in their place. #187's other lines sit nearby: merge beside them.
- [ ] **Step 4: Run** the file and `tests/ideBridge*.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `refactor(ide-bridge): one check in two halves, so "can open" matches "open"`.

### Task 11: Desktop main issues jump ids and answers the window

**Files:**

- Create: `src/main/detailJumps.ts`
- Modify:
  - `src/main/ideBridgeIpc.ts`: `ide-bridge:can-open` and `ide-bridge:open-location`, main window only ((re-check):
    the file's channels are all `ide-bridge:*`);
  - `src/main/index.ts`: brain-event fan-out, embedded ~2807 and attached ~3055, plus the clients-changed push;
  - `src/preload/index.ts` and `src/shared/ipc.ts` (`AichanBridge`);
  - `src/core/reach.ts`: drop `detail` events (~702-715);
  - the turn trace, which never records `openPath` or `root`.
- Test: `tests/detailJumps.test.ts` (new; doc counts `--write`)

**Interfaces:**

- Consumes: Task 10's halves.
- Produces:

```ts
export class DetailJumps {
  constructor(deps: {
    bridge: () => IdeBridgeServer | null;
    /** Build watch's approved roots, read live in memory (`commitments.approvedRoots()`); no disk. */
    approvedRoots: () => readonly string[];
    max?: number; // 200
  });
  /** Strips openPath and root, issues jumpIds, and settles each file half once (async). */
  issue(items: readonly DetailItem[]): Promise<DetailItem[]>;
  /** Which ids can be opened now: the stored file half plus a live session half. */
  canOpen(ids: readonly string[]): Record<string, { ide: string } | null>;
  open(id: string): Promise<{ ok: true } | { ok: false; reason: string }>;
}
// AichanBridge
ideCanOpen(ids: string[]): Promise<Record<string, { ide: string } | null>>;
ideOpenLocation(id: string): Promise<{ ok: true } | { ok: false; reason: string }>;
onIdeClientsChanged(listener: () => void): () => void;
```

- [ ] **Step 1: Write the failing tests:**
  - `"the window gets no absolute path"`: `issue` of an item with `openPath` and `root` → no `openPath` or `root`, and a
    `jumpId`.
  - `"an unknown id is refused"`.
  - `"can-open follows the editor"`: connect → `{ ide: "vscode" }`; disconnect → `null`; no `openLocation` capability →
    `null`.
  - `"a removed file answers from memory, then the click refuses in plain words"` (C1): the file is removed after
    `issue` → `canOpen` still yes, and `open` gives `ok: false` with a reason that has no stack.
  - `"a policy throw becomes a plain refusal"`.
  - `"an approved build root opens, a path outside every root does not"`.
  - `"a root counts only while it is still approved"` (adbb97): approve, issue, then withdraw (the injected
    `approvedRoots` stops listing it) → `canOpen` gives `null` and `open` refuses in plain words.
  - `"the oldest ids go past 200"`.
  - `"phone and station never get detail"`: `toStationEvent({ type: "detail", … })` → nothing forwarded.
  - IPC (`tests/ideBridge.test.ts` IPC block, ~810): `ide-bridge:open-location` from another window is refused.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement.** Main awaits `issue` before forwarding a `detail` event to the window. The voice side gets
      the stripped items too. `root` is canonicalized with `canonicalizeWorkspaceDir` and passed as `extraRoots` only while
      the live `approvedRoots()` (each canonicalized) still holds it, at `issue`, at `canOpen` and at `open` (adbb97,
      5f0faf). In attached mode desktop main has no
      build watch, so `approvedRoots` is `() => []`: a build card outside her workspace shows no jump (fails closed;
      named as a limit in Task 13's CHANGELOG).
- [ ] **Step 4: Run** the new file, the IPC tests and typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(two-forms): desktop main keeps the paths and opens by id`.

### Task 12: The card

**Files:**

- Create: `src/renderer/src/detailCard.ts`
- Modify:
  - `src/renderer/src/main.ts`:
    - `onBrainEvent` handles `detail`;
    - `LogEntry` gains `detail`;
    - `liveHasContent` (~503) counts a card (P2);
    - the balloon opens only through `showBalloon()` (P1);
  - the log entry: `entryElements`, or `logEntry.ts` `herItem` if #109 is in (unchanged). The card goes straight
    after her words with `words.after(card)`, at build time and for a late detail, so the order holds whichever of
    the detail, the mark or the caution comes first, and meta stays last (G20, f7dfc8);
  - `src/renderer/src/style.css`.
- Test: `tests/detailCardPage.test.ts` (new; doc counts `--write`), on `tests/helpers/rendererHarness.ts`

**Interfaces:**

- Consumes: the `detail` event with stripped items (Task 11), plus `bridge.ideCanOpen`, `ideOpenLocation`,
  `onIdeClientsChanged`, `copyText`.
- Produces: `detailCard(items: readonly DetailItem[], more: number, deps: DetailCardDeps): HTMLElement`, used for both
  the balloon and the log.

- [ ] **Step 1: Write the failing tests:**
  - `"the card sits under her words, before the caution, the mark and the meta"`: the log entry's children are in the
    order reply, card, caution, "Not read aloud", meta.
  - `"the balloon shows it, and a card-only reply still opens"` (P1, P2): a `detail` with no text → the balloon is shown
    via `showBalloon()`.
  - `"each item: location in code font, the exact words, Copy"`: Copy calls `copyText("Source/Inv.cpp:142: error …")`.
    An item with no file copies only its text (Review Focus 4).
  - `"the open button is named for the editor and follows it"`: `ideCanOpen` → `{ ide: "vscode" }` shows "Open in VS
    Code" ("rider" → "Open in Rider", anything else → "Open in editor"). `onIdeClientsChanged` with `null` hides it.
  - `"a refused open says why, for 4 s"`: `ideOpenLocation` → `{ ok: false, reason }` → the reason shows under the item
    and is gone after `4_000` ms (fake timers).
  - `"a late detail finds its entry; a stray one is dropped"` (Review Focus 5).
  - `"a detail after the mark still sits straight under her words"`: `unspoken` first, then `detail` → the order is
    reply, card, caution, "Not read aloud", meta.
  - `"a card that comes while she works away waits, and opens where she lands"` (3cfb4f), if #101 is in `next`: during
    a visit (a work-presence cue sets `workingAway`), a detail-only reply leaves `#balloon` hidden. After she lands
    home (`releaseFold()`) it is shown. If #101 is not in yet, whichever of the two lands second adds this test.
    (re-check) #101 and #109 are both in: this test is in scope, and the entry is built through `logEntry.ts` `herItem`.
  - `"and 2 more"`: `more: 2` → a line "and 2 more".
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **CSS:** the theme's tokens, `--font-code`, and the existing `.code-copy-btn` look for Copy. No `100vh` and no
    `position: fixed`. Cap the height with `max-height: calc(var(--window-height, 100vh) * 0.4)` and let the card
    scroll (P3).
  - **Screenshots:** take them of a spoken and a typed reply on the invisible test desktop, per
    `reference_verifying_the_window`, and look at them.
- [ ] **Step 4: Run** the new file, `tests/interruptionHoldPage.test.ts`, `tests/companionPagePointing.test.ts` and the
      e2e tier 1. Expected: PASS.
- [ ] **Step 5: Commit** `feat(two-forms): the exact detail in a card under her reply, with a jump`.

### Task 13: Reading a card, the "shown" rule, measure, open 8B-3b

**Files:**

- Modify:
  - `src/main/voiceControl.ts`: `onBrainEvent` `detail` → `readBack.noteDetail(event.reply, event.items, event.more)`,
    and, for a reply being spoken, `speaker.noteCard(event.reply)` (re-check, spec Q6);
  - `src/core/voice/speaker.ts` (re-check): `noteCard(reply: string): void` calls the existing once-per-id
    `reportUnspoken()` when `reply` is the reply being spoken (`markId`), and does nothing otherwise;
  - `src/core/persona.ts`: one line, typed and spoken alike: "A tool result marked as shown on his screen is already
    there word for word: don't repeat it, say what it means."; Dropped by G33 after Step 4's measurement; see the
    spec's Measured (8B-3b).
  - `evals/cases/character.ts` (a new case);
  - CHANGELOG, the README counts, and the spec ("Measured (8B-3b)").
- Test: `tests/twoFormsVoiceControl.test.ts`, `tests/persona.test.ts`, `tests/eval.test.ts`

**Interfaces:**

- Consumes: `ReadBackMemory.noteDetail` (Task 3) and the `detail` event (Task 8).

- [ ] **Step 1: Write the failing tests:**
  - voice: `"read me the exact error reads the card"`: a `detail` event then `reply-end`, then "read me the exact error"
    → `say` gets `"Inv.cpp, line 142. …"`.
  - voice: `"attached, a daemon detail reaches the reader"`: the same through the attached event path.
  - (re-check) voice: `"a card read-out is marked as outside text"`: the `say` call for the card line carries
    `{ outsideText: true }` (#185's `speakReadOut`).
  - (re-check, Q6) speaker and voice: `"a spoken reply with a card is marked once"`: spoken reply + `detail` → one
    `unspoken` for that id; a typed reply + `detail` → none; a reply with a block and a card → still one; a `detail` for
    another id → none.
  - (re-check, 5f0faf) voice: `"after a cut turn, the card before it is not read"`, in three forms. In each, reply A
    ends with a card. Then:
    - turn B starts (`status: thinking`, new id) and is cut with no `reply-end`;
    - turn B opens, writes words, and ends with no card;
    - turn B is a correction (`correction: true`) and is cut.

    Then "read me the exact error" → `say` never gets A's line, and the words go to the brain. The PR names this as the
    option taken: by G20 Q5 nothing is bound, so the model answers, from the tool's result left in her history
    (`stopOnAbortSignal: true`) or by asking the tool again.

  - persona: the line is present in typed and spoken forms.
  - eval: the case `character/shown-error-not-repeated` exists. Its spoken and typed turns hold a tool result ending in
    `DETAIL_SHOWN_NOTE` and an error text, and its expect has `lacks: [/<the error text>/]`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Measure** as in Task 6, with
      `--cases character/spoken,character/ja-spoken,character/shown-error-not-repeated` and labels `8b3b-base-<b>` /
      `8b3b-branch-<b>`. Merge only if no brain does worse on the old cases. Write the table into the spec.
- [ ] **Step 5: CHANGELOG bullet:** "**Build, IDE and test errors are shown word for word under her reply, with a
      button that opens the file at that line.**" The button shows only while an editor that can open the file is
      connected. "Read me the exact error" reads it. The limits: the PC only, and the phone shows her words, not the
      card. When the desktop is attached to a separate background service, a build card for a project outside her
      workspace shows no button.
- [ ] **Step 6: Run** `node scripts/check-doc-counts.mjs`, `npm run check` and `npm run test:e2e`. Expected: all pass.
- [ ] **Step 7: Commit** `feat(two-forms): she reads a card when asked; measured, changelog and counts`. Run the final
      whole-branch review. Open the PR into `next` and merge it on green + CLEAN.

**Carried from 8B-3a** (left for this task):

- (i) `ReadBackMemory.lineFor` drops the "N more" count when there are no items but `more` > 0.
- (ii) The card path's `spokenLocation(...)` prefix must go through `readExactly`, because "My_Inventory.cpp" is spoken
  "MyInventory.cpp". Add a test with an underscore file name.
- (iii) `moreWrittenDown` and `readBackAsk` are English only. Localize them together.
