# 8B-2 "make that fifteen" (fast edits) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After a fast voice timer action, a bare follow-up ("make that fifteen", "the pasta one") changes that timer for
60 s with no model call. The model can move a reminder by id and can see running voice timers.

**Architecture:** A new pure core module, `src/core/fastFollowUps.ts`, holds one binding (the last timer action) or one
open "which one?" question, on an injected clock. It reads a bare utterance into the same `ParsedFastVoiceCommand` an
explicit command would produce, plus a by-id plan, so every existing gate and the existing timer branch handle it. The
daemon owns one instance next to its `FastVoiceTimerManager`. Every route reaches it: embedded voice, the attached daemon,
the phone, and `voice.fastCommand`. `ReminderStore` gains an injected clock and `reschedule`, and the `reminders` tool
gains `move` and lists voice timers.

**Tech Stack:** TypeScript (strict, `erasableSyntaxOnly`), Node 24, Electron main + daemon, Vitest, ESLint, Prettier
(width 100).

**Spec:** `docs/superpowers/specs/2026-12-13-fast-edits-design.md` (G14 approach, G15 design; read it with this plan).

## Global Constraints

- **Window: `FOLLOW_UP_WINDOW_MS = 60_000`,** for a binding and for an open question alike. Expiry is checked at read time
  against the injected `now`. The memory starts no timers.
- **Tests step the clock** (59 s binds, 61 s does not). They await the handler's promise and use no real sleeps and no
  `vi.waitFor`. Reminder tests never await a real save while `setTimeout` is faked (G16 F1: the durable writer's
  Windows retry sleeps on `setTimeout`, so it would hang at the test limit). Tests that need firing use the injected
  writer; tests that read the real file use real timers. Every test awaits `flush()` before `rm`.
- **Bind by id.** A gone id binds nothing and never falls through to another timer. Ordinals count only the timers she
  spoke (at most 4).
- **Edit markers:** "make that …", "make it …", "actually …", "change it to …", "… instead", "no, …". After the
  marker, only a pure time value binds: a time, a bare number, or "N more". A lone number never binds.
- **Her own lines carry no edit marker** and must never bind when fed back.
- **Exact copy:**
  - "Changed the pasta timer to 15 minutes." (the existing replace branch);
  - "The pasta timer isn't running any more.";
  - "Added 10 minutes to the pasta timer, not 5. 30 minutes left." (mixed units: "…, not 1 minute.");
  - "Okay, I left them as they are." / "Okay, I'm still watching them.";
  - "Voice timer (pasta): 4 minutes left (change or cancel it by voice)";
  - "Moved reminder [id] to 18:00, repeating daily: take the bins out";
  - "That one can't be moved; cancel it and set a new one.";
  - "Move this reminder?".
- **Clears:**
  - Every turn he sends to the brain clears the memory, at the hand-off after the fast miss and never at a handler's
    entry. The five sites: runtime.ts `brain.send(effectiveText` (~5073), chatHoldHandlers.ts `brain.send(words`
    (~225), desktopIpc.ts `localBrain.send(bounded)` (~136), voiceControl.ts `localBrain.send(promptText` (~1651) and
    runtime.ts `onAwayMessage` (~3368).
  - Never on a dry run. Never for brain-started turns, nor self-repair reports, retries or stops.
- **No brain.ts hunk.** runtime.ts stays ≤ 5,500 lines (now 5,418). New modules must be imported by real code. No
  value-import cycle: fastFollowUps.ts may import values from fastVoiceCommands.ts, and fastVoiceCommands.ts imports
  only `type`s from fastFollowUps.ts (tests/noUnreferencedModules.test.ts).
- **`ReminderStore` file format stays `version: 1`.** New fields are optional. One injected clock across the store.
- **8B-1:** a bound edit or answer said while she is held for words is a fast answer and releases `answered-here`. A
  non-time edit ("make it shorter") is an edit of her work.
- **Test limits:** every per-test limit is `testLimit(...)`, `exactLimit(...)` with a why-comment, or ≥ 60_000 (G10).
  Tests reach loopback only.
- **Prettier only on your own hunks** (many files are unformatted on next). A new test file means running
  `node scripts/check-doc-counts.mjs --write`.

## Review Focus

1. **Two timers with the same label, answered by label.** "pasta" fits both, so she asks again naming them with time
   left (as `whichTimerQuestion` already does for colliding labels), and an ordinal then binds. Test in Task 3.
2. **Number words and digits.** "make that fifteen" and "make that 15" both bind to 15 minutes after a 10-minute timer.
   Test in Task 2.
3. **"make that five more" with a binding** extends the bound timer by 5 minutes; it does not replace it with 5. Test in
   Task 2.
4. **Her own question echoed back** while it is open ("3 timers are running: pasta, tea and eggs. Which one do you
   mean?") binds nothing. Answers match the whole utterance, not words inside it. Test in Task 3.
5. **A bound edit at the PC while the screen is locked** is swallowed silently, exactly as an explicit "change my timer
   to 15 minutes" is, and the timer is unchanged. Test in Task 5.

---

### Task 1: The memory (`FastFollowUps`)

**Files:**

- Create: `src/core/fastFollowUps.ts`
- Test: `tests/fastFollowUps.test.ts` (new; run the doc-counts `--write`)

**Interfaces:**

- Consumes: `import type { TimerUnit } from "./fastVoiceCommands.ts"` (export `TimerUnit` there if it is not exported).
- Produces:

```ts
export const FOLLOW_UP_WINDOW_MS = 60_000;
export interface TimerBinding {
  timerId: string;
  label: string;
  action: "set" | "replace" | "extend";
  durationMs: number;
  unit: TimerUnit | null;
  /** extend only: the amount added and the expiry before the extend (epoch ms). */
  addMs?: number;
  expiresBeforeExtendMs?: number;
  at: number;
}
export type TimerAskCommand =
  | { kind: "extend"; addMs: number }
  | { kind: "replace"; durationMs: number }
  | { kind: "cancel" }
  | { kind: "status" };
export interface TimerQuestion {
  kind: "timer";
  command: TimerAskCommand;
  candidateIds: string[]; // spoken order
  spokenCount: number; // at most 4
  at: number;
}
export interface WatchQuestion {
  kind: "watch";
  candidates: { id: string; name: string; type: "build" | "order" }[]; // spoken order
  spokenCount: number;
  at: number;
}
export class FastFollowUps {
  constructor(options?: { now?: () => number });
  bind(binding: Omit<TimerBinding, "at">): void; // replaces whatever is held
  ask(question: Omit<TimerQuestion, "at"> | Omit<WatchQuestion, "at">): void; // replaces whatever is held
  binding(): TimerBinding | null; // null and dropped once expired
  question(): TimerQuestion | WatchQuestion | null; // null and dropped once expired
  isLive(): boolean;
  clear(): void;
}
```

- [ ] **Step 1: Write the failing tests** in `tests/fastFollowUps.test.ts`, with a stepped clock
      `const clock = { now: 1_700_000_000_000 }; new FastFollowUps({ now: () => clock.now })`:
  - `"a binding reads back until 60 s and not after"`: `bind(...)`, then `clock.now += 59_000` → `binding()?.timerId`
    is the id; then `clock.now += 2_000` → `binding()` is null and `isLive()` is false.
  - `"a question replaces a binding and the other way round"`: bind, then ask → `binding()` null, `question()?.kind`
    "timer"; ask, then bind → `question()` null.
  - `"a binding is renewed by binding again"`: bind at t, step 50 s, bind the same id, step 50 s → still live.
  - `"clear drops both"`.
  - `"the memory starts no timers"`: `vi.spyOn(globalThis, "setTimeout")` is never called by any method.
- [ ] **Step 2: Run** `npx vitest run tests/fastFollowUps.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the class in `src/core/fastFollowUps.ts` (default `now` is `Date.now`).
      `tests/noUnreferencedModules.test.ts` may stay red until Task 2 references the module. That is expected, as in
      8B-1; say so in the report.
- [ ] **Step 4: Run** the test file, `npx tsc --noEmit -p .` and `npx eslint src/core/fastFollowUps.ts
tests/fastFollowUps.test.ts`. Expected: PASS and clean.
- [ ] **Step 5: Commit** `feat(8b-2): a short-lived memory of her last timer action and open question`.

### Task 2: Bare edits

**Files:**

- Modify: `src/core/fastVoiceCommands.ts`. Ctx field after `timers?` (~365); `tryHandleFastVoiceCommand` null parse
  (~2599-2604); timer branch (~2743); the extend/replace branch (~2838); `FastVoiceTimerPlan` (~424); `previewTimerPlan`;
  `timerPlanSucceeds`; exports.
- Modify: `src/core/fastFollowUps.ts` (`read`, `noteOutcome`).
- Test: `tests/fastFollowUps.test.ts` and `tests/fastVoiceCommands.test.ts` (reuse `timerRig`, `expectMatched`, `MINUTE`).

**Interfaces:**

- Consumes: Task 1's class and types.
- Produces:

```ts
// fastVoiceCommands.ts
export interface FastVoiceCommandContext { /* … */ followUps?: FastFollowUps | null; } // type import
// a new FastVoiceTimerPlan member:
| { action: "amend_extend"; timerId: string; label: string; oldAddMs: number; addMs: number; remainingMs: number }
// pure, exported for fastFollowUps.ts:
export function readTimeValue(
  text: string,
  reference?: { ms: number; unit: TimerUnit | null },
): { ms: number; unit: TimerUnit | null; more: boolean } | { unclear: true } | null;
// also export (types/values as needed): ParsedFastVoiceCommand, FastVoiceTimerPlan, FastVoiceCommandResult,
// UNCLEAR_CORRECTION_REPLY, TIMER_RANGE_WORDS, timerInRange, timerName, formatDurationWords, TIMER_UNIT_MS.

// fastFollowUps.ts
export interface FollowUpReading {
  parsed: ParsedFastVoiceCommand; // what the explicit command would parse to: gates and telemetry use it
  plan?: FastVoiceTimerPlan; // by id; the timer branch uses it instead of planTimerCommand
  watchTarget?: { id: string; name: string; type: "build" | "order" }; // Task 3
}
class FastFollowUps {
  read(utterance: string, timers: FastVoiceTimerManager | null): FollowUpReading | null; // no side effects
  noteOutcome(result: FastVoiceCommandResult, reading: FollowUpReading | null, dryRun: boolean): void;
}
```

`readTimeValue` returns null when the text is not a pure time value. It returns `{ unclear: true }` for a bare number
whose `bareTimeFrom` is null. `more` is true for "N more". It reuses `tokenizeTimerText`/`scanTimerItems`/
`readTimerDuration` and `bareTimeFrom`. `read` strips the PC's decorations first with `ownerWordsOf` (from
`./memoryProvenance.ts`, which imports only types). It caps the input at the parser's 180 characters.

- [ ] **Step 1: Write the failing tests** in `tests/fastVoiceCommands.test.ts`. Use `describe("bare edits after a fast
timer")`, each test with `const followUps = new FastFollowUps({ now: () => clock.now })` on `timerRig`'s clock and ctx
      `{ timers: mgr, followUps }`:
  - `"make that fifteen changes the timer just set, by id"`: "set a 10 minute timer for pasta", then "make that
    fifteen" → `reply` "Changed the pasta timer to 15 minutes.", same id, expiry `clock.now + 15 * MINUTE`. Also "make
    that 15" (Review Focus 2).
  - `"every edit marker binds"`: one case each for "make it 12", "actually 20", "change it to 8 minutes", "25 minutes
    instead", "no, 20".
  - `"a lone number never binds"`: "fifteen" → `matched` false; the timer is unchanged.
  - `"only a pure time binds after a marker"`: "actually, make it shorter" and "make it three paragraphs" → `matched`
    false. "no, cancel it" → not a replace (it parses or misses as today, and never changes the length).
  - `"binds at 59 s and not at 61 s"`: step `clock.now`.
  - `"a timer that fired is not running any more"`: "set a 30 second timer for pasta" and a 10-minute tea timer.
    Step 31 s (the binding is still live) and assert pasta is gone from `listActive()`, then "make that 45" → "The
    pasta timer isn't running any more."; the tea timer is untouched. (The `listActive()` check proves the gone-id
    path, not one that merely looks the same; G16.)
  - `"unclear and out of range change nothing"`: "make that 900" after 10 minutes → `UNCLEAR_CORRECTION_REPLY`. "make
    that 30 hours" → the range refusal "Timers can run from 1 second to 24 hours, so I left your timers as they were.".
  - `"after an extend, a bare edit fixes the amount added"`: set 20 minutes, "add 5 minutes to the pasta timer" (25
    left), "actually, make that ten" → 30 left, reply "Added 10 minutes to the pasta timer, not 5. 30 minutes left.".
    "make that two" instead → 22 left. "make that 90 seconds" after "add a minute" → "…, not 1 minute.".
  - `"N more extends the bound timer"` (Review Focus 3): "make that five more" → 5 minutes added, not replaced.
  - `"give it 5 more minutes goes to the bound timer when several run"`: two timers, the second just set → it extends
    the second, with no question.
  - `"her own lines never bind"`: once with a live binding and once with an open timer question, assert
    `followUps.read(line, timers) === null` for each of her lines: "Timer set for 10 minutes.", "Changed the pasta
    timer to 15 minutes.", "Added 10 minutes to the pasta timer, not 5. 30 minutes left.", "The pasta timer isn't
    running any more.", "I couldn't tell which time you meant, so I didn't change anything. Please say it again.",
    "Timers can run from 1 second to 24 hours, so I left your timers as they were.", "Okay, I left them as they
    are." and "Okay, I'm still watching them.". Assert on `read()`, not on the whole handler: "Timer set for 10
    minutes." already parses as an explicit set on next (the echo follow-up 3a98d3 takes after 8B-2), which is not
    this task's to change. (G16.)
  - `"what binds and what clears"`: set one → bound. `set_many`, cancel, undo and stop → cleared. Status ("how long is
    left on the timer") → still bound. A dry run of a bare edit replies "[Dry-run preview] Would change the pasta timer
    to 15 minutes." and leaves the memory as it was.
  - `"decorated words still bind"`: "<pointed_element …>…</pointed_element>" appended, or the
    `[Interrupted mid-sentence at word 3; user heard: "…"]\n` prefix → still binds.
- [ ] **Step 2: Run** `npx vitest run tests/fastVoiceCommands.test.ts tests/fastFollowUps.test.ts`. Expected: the new
      cases FAIL.
- [ ] **Step 3: Implement.**
  - In `tryHandleFastVoiceCommand`, when the parse is null, take `ctx.followUps?.read(utterance, ctx.timers ?? null)`.
    If it is null, return `{ matched: false }` as today. Otherwise continue with `parsed = reading.parsed`, so the lock
    gate at ~2662 applies.
  - In the timer branch, use `reading.plan ?? planTimerCommand(parsed, …)`.
  - Execute `amend_extend` by setting the remaining time to `expiresBeforeExtendMs - now + addMs` (with `extendTimer` by
    the difference when it is ≥ 1 s, else `replaceTimer(id, remaining)`; your choice). The "left" figure comes from
    `remainingMsOf` after the change.
  - Wrap the function so `ctx.followUps?.noteOutcome(result, reading, dryRun)` runs on every matched result. Bind after
    a single set (`createdTimers.length === 1`), an extend, a replace or an amend_extend. Leave it after a status or a
    watch list. Clear after every other matched command. Do nothing on a dry run.
  - A binding's `unit` is the largest unit that divides the duration evenly (h, then m, else s). After an extend, it is
    that of the amount added.
- [ ] **Step 4: Run** the two test files, typecheck, eslint and `npx vitest run tests/noUnreferencedModules.test.ts`.
      Expected: PASS.
- [ ] **Step 5: Commit** `feat(8b-2): a bare "make that fifteen" changes the timer she just set`.

### Task 3: Answers to "which one?"

**Files:**

- Modify: `src/core/fastFollowUps.ts`, `src/core/fastVoiceCommands.ts`. `runWatchCommand` (~2477; its "Which one" at
  ~2512 returns candidates). The watch branch (~3111) runs a `watchTarget` by id.
- Test: `tests/fastVoiceCommands.test.ts` (`describe("answers to which one")`).

**Interfaces:**

- Consumes: Tasks 1-2.
- Produces: `FastVoiceCommandResult` (matched) gains `watchCandidates?: { id: string; name: string; type: "build" |
"order" }[]`. `runWatchCommand` returns it on the "Which one: …?" ask where ids are in scope (target null). The
  named-target ambiguous branch (names only) records no question. A timer `ask` records a `TimerQuestion` from
  `timerPlan.candidateIds`, with `spokenCount = Math.min(4, candidateIds.length)`. Its `command` comes from the command
  that asked (extend `addMs` / replace `durationMs` / cancel / status).

- [ ] **Step 1: Write the failing tests:**
  - `"a label among the candidates finishes the command"`: pasta, tea, eggs running, "add 5 minutes" → the question.
    Then "the pasta one" → "Added 5 minutes to the pasta timer. …". "pasta" and "the pasta timer" work the same.
  - `"same label twice asks again, then an ordinal binds"` (Review Focus 1).
  - `"ordinals count only the timers she named"`: 3 named, "the second one" → the second id. 2 named, "the third one" →
    `matched` false and the question dropped. With 6 running ("2 more"), "the last one" → `matched` false.
  - `"both or all of them only for cancel"`: cancel asked → "both" cancels each candidate still running. Extend asked →
    "both" is `matched` false.
  - `"neither leaves them"`: "neither" / "none of them" / "leave them" → "Okay, I left them as they are.". The watch
    question → "Okay, I'm still watching them.".
  - `"never mind stays a stop"`: with a question open, "never mind" parses as stop and the question is gone.
  - `"a candidate that fired is not running any more"`: nothing else is touched.
  - `"her question echoed back binds nothing"` (Review Focus 4).
  - `"anything else drops the question and goes on"`: "what time is it" → no binding; the next "pasta" → `matched`
    false.
  - `"the watch question finishes by id"`: two build watches and one order, "stop watching" → "Which one: A, B or C?".
    "the second one" → `buildWatch.cancel` called with the second build's id.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement** answer reading in `read()`:
  - Whole-utterance match after stripping a leading "the", trailing "one"/"timer"/"please", and punctuation. Labels use
    the `timersNamed` whole-word rule over the candidate ids only. Ordinals: first … fourth and last.
  - A reading for an answer carries the explicit-equivalent `parsed` and a by-id plan (or `watchTarget`).
  - A label that fits several asks again with the narrower list (a new question).
- [ ] **Step 4: Run** the file and typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(8b-2): her "which one?" hears its answer`.

### Task 4: Daemon wiring, clears and held work

**Files:**

- Modify: `src/daemon/runtime.ts`:
  - the field next to `fastVoiceTimers` (~671);
  - created next to it (~3308);
  - the getter next to `getFastVoiceTimers` (~1411);
  - voiceAudio deps (~944);
  - the clear before `brain.send(effectiveText` (~5073, only when not a dry run);
  - the clear in `onAwayMessage` (~3368) when the message is taken.
- Modify: `src/daemon/handlers/voiceAudioHandlers.ts`: deps `getFastFollowUps` (~75); ctx `followUps:` next to `timers:`
  (~221).
- Modify: `src/daemon/handlers/chatHoldHandlers.ts`: a dep `clearFastFollowUps?: () => void`, called before
  `brain.send(words` (~225) when not a dry run.
- Test: `tests/fastEditsDaemon.test.ts` (new; doc-counts `--write`). Use the real `AstraDaemon` over the `chat.send`
  RPC on loopback, following tests/chatHoldHandlers.test.ts and tests/attachedInterruptionHold.test.ts.

**Interfaces:**

- Consumes: Tasks 1-3.
- Produces: `AstraDaemon.getFastFollowUps(): FastFollowUps | null`. The deps `getFastFollowUps` (voiceAudio) and
  `clearFastFollowUps` (chatHold).

- [ ] **Step 1: Write the failing tests:**
  - `"a phone timer is edited at the PC inside the window"`: `handleFastVoiceUtterance("set a 10 minute timer for
pasta", { source: "phone" })`, then `chat.send { text: "make that fifteen", spoken: true }` → reply "Changed the
    pasta timer to 15 minutes.".
  - `"attached words with a pointer element or the interruption prefix still bind"`, through `chat.send`.
  - `"held: a bound edit is a fast answer and releases answered-here"`: hold her with the existing
    attachedInterruptionHold rig. "make that fifteen" → the reply above, and the hold settles `answered-here`.
  - `"held: make it shorter is an edit of her work"`: same rig, with a binding live → not a fast answer; her held work
    gets the words (`holdSettleFor` "edit").
  - `"a typed chat.send clears the memory, a dry run does not"`: typed `{ text: "set the font to 12" }` after a timer
    → a following spoken "make that fifteen" is not a fast answer. With `dryRun: true` on the typed turn → it still
    binds.
  - `"a phone message to the brain clears the memory"`: via `onAwayMessage`.
  - `"a brain-started turn does not clear it"`: between the set and the edit, start a brain turn directly through the
    entry a firing reminder uses (its `onDue` callback, or the brain's own proactive send) and await that promise,
    then assert the binding is still live and "make that fifteen" binds. Do not go through `Initiative`'s drain
    (`MIN_GAP_MS` 20 s plus `whenIdle`, the #77 flake path) and do not use `vi.waitFor`. (G16 F2.)
  - `"locked: the daemon treats a bound edit like the explicit one"`: with `isScreenLocked` true, a PC-source
    `handleFastVoiceUtterance("make that fifteen")` and `("change my timer to 15 minutes")` both refuse ("Cannot use
    timers while the screen is locked."). From `source: "phone"` both are carried out (PR #36's phone rule).
- [ ] **Step 2: Run** `npx vitest run tests/fastEditsDaemon.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the wiring above. Keep the ctx line apart from any self-repair hook (merge order with
      feat/self-repair). If self-repair is on next when this runs, add
      `"a failed bound edit starts no repair"`: for a gone timer, an out-of-range edit and an unclear "which one?"
      answer, no listener given to `voiceAudio.repair.onError(...)` is called and the subsystem's `RepairHintSink.hint`
      receives nothing (a spy on each). If it is not, say so in the report; whichever of 8B-2 and self-repair lands
      second writes it (G16, f7dfc8).
- [ ] **Step 4: Run** the new file, `tests/chatHoldHandlers.test.ts`, `tests/attachedInterruptionHold.test.ts`,
      `tests/noUnreferencedModules.test.ts` and `tests/p3ArchitectureBoundaries.test.ts`, plus typecheck. Expected:
      PASS; runtime.ts ≤ 5,500.
- [ ] **Step 5: Commit** `feat(8b-2): the daemon holds the fast memory for every route`.

### Task 5: Embedded wiring and gates

**Files:**

- Modify: `src/main/voiceControl.ts`:
  - `VoiceControllerDeps` gains `fastFollowUps?: FastFollowUps | (() => FastFollowUps | null)` beside `fastVoiceTimers`
    (~596), plus a resolver like `resolveFastVoiceTimers` (~822);
  - `parsedFast` (~1377) becomes `parseFastVoiceCommand(said) ?? followUps?.read(said, timers)?.parsed ?? null`;
  - ctx `followUps,` next to `timers,` (~1491);
  - the clear before `localBrain.send(promptText` (~1651) when not a dry run.
- Modify: `src/main/desktopIpc.ts`: a dep `clearFastFollowUps?: () => void`, called before `localBrain.send(bounded)`
  (~136).
- Modify: `src/main/index.ts`: `fastFollowUps: () => daemon?.getFastFollowUps() ?? null,` next to `fastVoiceTimers`
  (~1572), and the desktopIpc dep.
- Test: `tests/fastEditsVoiceControl.test.ts` (new; doc-counts `--write`). Use the VoiceController rig from
  tests/hearingVoiceControl.test.ts or tests/voiceStopAfterBargeIn.test.ts.

**Interfaces:**

- Consumes: Tasks 1-4 (`AstraDaemon.getFastFollowUps`).
- Produces: nothing new for later tasks.

- [ ] **Step 1: Write the failing tests:**
  - `"embedded: make that fifteen is answered here"`: a spoken set, then a spoken "make that fifteen" → route
    "answered-here", the timer changed, and the brain not called.
  - `"locked: the bound form is swallowed like the explicit one"` (Review Focus 5): with `isScreenLocked` true,
    "change my timer to 15 minutes" and "make that fifteen" both give "answered-here" with no reply and an unchanged
    timer.
  - `"approval pending: the bound form is swallowed like the explicit one"`.
  - `"a typed window message clears the memory"`: via the desktopIpc dep.
  - `"attached: the PC holds no memory and forwards the words"`: `fastFollowUps` resolves to null → the words go to
    `onSpokenSend` unchanged.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement** the wiring. With the parsed fallback, the existing lock gate (~1388), `blockedMutation`
      (~1456) and step 7 (~1454) see the bound form unchanged. If self-repair is on next, add the embedded side of
      Task 4's no-repair test: a failed bound edit does not call voiceControl's `deps.onRepairHint`.
- [ ] **Step 4: Run** the new file, `tests/hearingVoiceControl.test.ts`, `tests/voiceStopAfterBargeIn.test.ts` and
      `tests/pr22VoiceDelegation.test.ts`, plus typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(8b-2): embedded voice reads the same memory, behind the same gates`.

### Task 6: Voice timers visible to the model (H1)

**Files:**

- Modify: `src/core/shipTools.ts`: `ShipServices` (~65-91) gains `timers?: Pick<FastVoiceTimerManager, "listActive" |
"remainingMsOf">` (type import). The `reminders` list (~212-227) changes.
- Modify: `src/daemon/runtime.ts`: `timers: this.fastVoiceTimers ?? undefined,` in `ship:` (~3959). First confirm that
  the timers are created (~3308) before this point.
- Test: `tests/keepWatch.test.ts` or a new `describe` in `tests/ship.test.ts`.

**Interfaces:** Consumes nothing new; produces nothing for later tasks.

- [ ] **Step 1: Write the failing tests:**
  - `"the reminders list shows voice timers without ids"`: a fake `timers` with one "pasta" timer, 4 minutes left →
    the list contains "Voice timer (pasta): 4 minutes left (change or cancel it by voice)". An unlabelled timer reads
    "Voice timer: … left (change or cancel it by voice)". No `tmr-` id appears.
  - `"no reminders is said only when no voice timers either"`: with a timer running, the output never contains "No
    reminders or standing orders are set.". The existing empty-string assertions (keepWatch.test.ts ~309,
    buildWatchTool.test.ts ~684) still pass.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Use `formatDurationWords(remainingMsOf(t))`. Cancelling a voice timer stays out.
- [ ] **Step 4: Run** the touched test files and typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(8b-2): the model sees running voice timers`.

### Task 7: `ReminderStore` — one clock and `reschedule`

**Files:**

- Modify: `src/core/reminders.ts`:
  - constructor options (~168) gain `now?: () => number`, used in `fire()`, `schedule()` and `add()`;
  - `reschedule`;
  - `settleWhen` takes an optional tool word for its problem text.
  - constructor options also gain `write?: (payload: string) => Promise<void>`, the save seam; the default writes the
    file (sealed or plain) as `persist()` does today. Tests inject it; nothing in src passes it.
- Test: `tests/reminderReschedule.test.ts` (new; doc-counts `--write`). Firing tests follow the fake-timer pattern of
  tests/ship.test.ts ~216-295 but with the injected writer, never the real one (G16 F1). In `afterEach`,
  `vi.useRealTimers()` comes before `flush()`, as ship.test.ts does.

**Interfaces:**

- Produces:

```ts
constructor(file: string, onDue: (reminder: Reminder, lateByMs: number) => void,
            options?: { encryptedStore?: EncryptedStore; now?: () => number;
                        write?: (payload: string) => Promise<void> });
reschedule(id: string, change: { due?: Date; text?: string }):
  Promise<{ ok: true; reminder: Reminder } | { ok: false; reason: "not-found" | "not-saved" }>;
now(): Date; // the store's clock, for callers that settle a time
export function settleWhen(when: WhenInput & { daily?: boolean }, now: Date,
                           tool?: "set_reminder" | "move"): Settled; // default "set_reminder"
```

- [ ] **Step 1: Write the failing tests:**
  - `"reschedule keeps the id, createdAt and what isn't changed"`: blank `text` keeps the old text; `daily` is
    untouched.
  - `"a moved reminder fires at its new time"`: with the injected writer and fake timers, move earlier than the next
    30 s check → it fires on time (the `schedule()` re-arm), with `advanceTimersByTimeAsync`.
  - `"not saved means not moved"`: an injected writer that rejects once (never an unwritable path: chmod does nothing
    on Windows or for root, so the test would pass without testing anything) → `{ ok: false, reason: "not-saved" }`
    and the old due time is back. The catch-up save is queued before `reschedule` resolves, so after `await
store.reschedule(…); await store.flush()` the writer holds no pending call and has been called for the catch-up
    (adbb97 (b): a save queued after the caller's `flush()` is #87's ENOTEMPTY race).
  - `"fired during the write is not resurrected"`: hold the injected writer on a deferred; while the reschedule's
    write is pending, advance the fake clock past the new due time (it fires and the one-off is gone), then reject
    the write → `not-saved`, and the reminder is not put back. (adbb97 (a): the only deterministic way.)
  - `"a fired one-off is not found"`.
  - `"the file stays version 1"`: read the JSON → `version` 1.
  - `"one injected clock"`: `now` drives `createdAt` and firing.
  - Tests that read the real file ("keeps the id", "version 1", "a fired one-off is not found") use the injected
    `now` with real timers and no fakes at all (G16 F1).
  - `"settleWhen names move when asked"`: the mismatch problem with `"move"` says "Nothing was moved" and does not
    contain "set_reminder". The default keeps today's text (tests/watchDeadline.test.ts unchanged).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** `reschedule` saves through `persist()`, then calls `schedule()`. On a failed save it undoes
      only if the reminder still holds the new values, re-arms, and queues one more `persist()`.
- [ ] **Step 4: Run** the new file, `tests/ship.test.ts`, `tests/watchDeadline.test.ts` and `tests/sealedLists.test.ts`.
      Expected: PASS.
- [ ] **Step 5: Commit** `feat(8b-2): reminders can be moved, keeping their id`.

### Task 8: The `reminders` tool moves a reminder

**Files:**

- Modify: `src/core/shipTools.ts`: the `reminders` params and handler (~186-230). Params: `move` (id), `at`,
  `in_minutes`, `text`; no `daily`.
- Modify: `src/core/permissions.ts`: ~581 `|| stringField(input, "move") !== null`; ~1927 `const undo =
stringField(input, "cancel") ?? stringField(input, "stop") ?? stringField(input, "move");`.
- Modify: `src/core/requestWords.ts`: a move card before the cancel card (~190).
- Test: `tests/reminderMoveTool.test.ts` (new; doc-counts `--write`), with a real `ReminderStore` in `createShipTools`,
  following tests/keepWatch.test.ts ~131-175. Plus a case in tests/ship.test.ts ~1183 (permissions) and
  tests/keepWatch.test.ts ~120 (cards).

- [ ] **Step 1: Write the failing tests:**
  - `"move replies with the stored time"`: "Moved reminder [id] to 18:00: …". A daily one → ", repeating daily". It is
    settled on the store's clock (`store.now()`).
  - `"move never makes a second reminder"`: `list()` length unchanged, same id.
  - `"an order or build watch id can't be moved"` → "That one can't be moved; cancel it and set a new one.".
  - `"a missing id"` → "No reminder has the id …".
  - `"an ambiguous clock moves with the note"`, as in set_reminder.
  - `"a settleWhen mismatch from move never says set_reminder"`.
  - `"move is gated by cancel's rule"`: allowed with a clean context; "ask" after `readOutsideText: true`;
    `changesSomething` is true.
  - `"the move card"`: title "Move this reminder?", detail the id, note "New time: at 18:00." (or "in 20 minutes" when
    `in_minutes > 0`), plus " New words: …" when text is given.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the new file, tests/ship.test.ts, tests/keepWatch.test.ts, tests/trust.test.ts and
      tests/mcpIntegration.test.ts. Expected: PASS.
- [ ] **Step 5: Commit** `feat(8b-2): she can move a reminder when asked`.

### Task 9: Docs and the full check

**Files:**

- Modify: `CHANGELOG.md`: a bullet in `## [Unreleased]` / `### Added` after the 8B-1 bullet, in the second person (like
  its neighbours).
- Modify: `README.md` counts (`node scripts/check-doc-counts.mjs --write`).
- Modify: the spec, with a short "Decisions made while building" list from the ledger's rulings.

- [ ] **Step 1: Write the CHANGELOG bullet:** "**Quick corrections land on what she just did.**" Cover: a minute to
      correct a voice timer with "make that fifteen"; her "which one?" hears the answer; reminders can be moved; she can
      see voice timers. Also the limits: spoken only, a 60 s window, watches not editable.
- [ ] **Step 2: Run** `node scripts/check-doc-counts.mjs`, `npm run check` (typecheck, lint, unit) and `npm run
test:e2e`. Expected: all pass.
- [ ] **Step 3: Commit** `docs(8b-2): changelog, counts and the decisions made while building`.
