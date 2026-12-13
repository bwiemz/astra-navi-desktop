# Phase 8B-1: an interruption is an edit — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Talking over her stops her speech at once. The work of an answer to his own message waits
until his words are known. Then they decide: a stop word stops everything, "keep working" lets the work
go on unread, and anything else becomes an edit turn that knows what she was doing.

**Architecture:** A pure hold (`src/core/interruptionHold.ts`) has an injected timer seam. The Brain
owns one hold per answer, across all of that answer's `runTurn` segments. Every tool call (the wrapped
handler, both cached-dispatch paths) and every workflow step (`beforeStep`) waits on it. The voice side
owns speech. `Speaker` pauses, resumes or discards, and `voiceControl` reports the listener's state
and its releases. An edit puts his message at the front of the queue with a brain-only `interruption`
flag. The next turn then gets a typed record in a new prompt block. In attached mode the daemon owns
the hold: `chat.send` decides "held" when it arrives, in a new handler module, so `runtime.ts` shrinks.

**Tech Stack:** TypeScript (strict, `erasableSyntaxOnly`), Electron main/renderer, Node 24 type
stripping, Vitest, ESLint `tseslint.configs.strict`, Prettier width 100.

**Spec:** `docs/superpowers/specs/2026-12-13-interruption-edit-design.md`. It is binding. Group
decisions G7 and G8 are on the coordination board.

## Global Constraints

- **Prerequisites (execution base).** Refresh this branch from `origin/next` only after sync PR #58
  (head bf82cbf6) has landed, and ideally after f7dfc8's #63.
  - #58 brings 63c502's voice fixes (#59, `answeredWithoutBrain()`, on main as f20bc82d) and #61.
  - Already on next: f7dfc8's workflow-signal PR #57 as 22fd3e39 (the same content as b3ff0511), and
    #61 as 774d75c5 (`turnAsk = { words, done, keptOut }`, `carriesFiles`/`pointsAtScreen`).
  - #63 makes a stopped run's result read
    `Stopped before it finished: N of M steps of "<name>" done; nothing ran after the stop.`, listing
    each step as done, cut off ("it may have partly happened") or not started. Task 7 quotes that
    text as it is, and works without it.
  - Task 3 needs 22fd3e39. Tasks 9-10 need #58. Pre-flight: `git merge origin/next`, `npm ci` if the
    lockfile changed, then `npm test` must be green before Task 1.
- **File sizes.**
  - `src/daemon/runtime.ts` shrinks or stays level. It is 5,497 lines now and 5,499 with avatar
    part 1; `RUNTIME_MAX_LOC` is 5,500 in `tests/noUnreferencedModules.test.ts`, which counts lines as
    `split("\n").length`.
  - Each file in `src/daemon/handlers/` stays ≤ 1,750 lines (`HANDLER_MODULE_MAX_LOC`,
    `tests/p3ArchitectureBoundaries.test.ts`) and > 20 lines. Handler modules never value-import
    `runtime.ts`.
  - There are no value-import cycles across `src/core`, `src/daemon`, `src/main` and `src/shared`.
  - Every new `src` module is imported by production code (the unreferenced-modules test).
    `interruptionHold.ts` (Task 1) gets its first production importer in Task 4, and
    `interruptionPhrases.ts` (Task 2) in Task 6, so `tests/noUnreferencedModules.test.ts` is
    expected to fail on those two names between those tasks. Do not add a stray import to quiet
    it; Task 13's full check proves it green. [pre-flight F15]
- **Strict TypeScript with `erasableSyntaxOnly`:** no parameter properties, enums or namespaces. Use
  closures or classes with plain fields, in the style of `src/core/turnBudget.ts`.
- **Tests.**
  - Loopback only.
  - No real-time sleeps for timing: use injected timers or the clock. `vi.waitFor` polling for async
    work to land is fine; a `setTimeout` delay to wait time out is not.
  - Every `vi.waitFor` passes an explicit `timeout` below its own test's limit: at most `4_000` in
    an in-process test, since the test limit on Linux is 5 s. The default 1 s is too tight on a
    loaded runner. The two real-socket tests in Task 11 set an explicit per-test limit of `30_000`
    (the third argument of `it`; `tests/desktopDaemonAttach.test.ts` sets none, so the 5 s default
    would apply) and keep every wait there at or under `20_000`. [G9, adbb97; pre-flight F4]
  - A test that changes config (mute, listening, hands-off) waits on the save, never on time, and
    its cleanup awaits the save before removing the temp folder: `await config.whenSaved()` if
    `ConfigStore.whenSaved()` is on the branch (63c502's settings-flake fix to main brings it to
    next with the next sync), otherwise a `vi.waitFor` on the saved value read back from disk.
    This week's settingsWizard flake was cleanup removing the folder under a save still in flight.
    [G9, 63c502]
  - Windows CI stays deterministic: no timer-granularity or path-separator assumptions, and copy
    22fd3e39's `it.skipIf(process.platform === "win32")` only where that harness already needs it.
  - Never touch real user data directories or the real OS keyring. Use temp dirs, `dataDirOverride`,
    `cacheDirOverride`, `workspaceDirOverride` and `encryptionPassphrase`, as
    `tests/voiceStopAfterBargeIn.test.ts` and `tests/queuedTaskDaemon.test.ts` do.
- **Prompt size.** The prompt rule fits `npm run prompt-size -- --ci` (bare ≤ 4,500, coreRouted ≤ 5,500,
  full ≤ 12,000 tokens).
- **Docs.** `CHANGELOG.md` gets an entry under next's `## [Unreleased]` → `### Added`.
  - Any task that adds a `tests/*.test.ts` file runs `node scripts/check-doc-counts.mjs --write`
    before its commit, then the same command without `--write`, and commits `README.md` with it.
  - Files under `tests/helpers/` are not counted.
- **Local only.** Nothing new leaves the machine, and the record follows history's rules on an
  off-machine route.
- **Brain-only fields.** `interruption`, `ownerWords`, `continuation`, `event` and a `queue:` task id
  never come from `SendOptions` or the wire. Only `Brain.send` sets `interruption`, on an edit settle.
- **Where things go in `runTurn`.**
  - The hold fields go beside `turnAway`, under `if (!message.correction)`.
  - Never insert between `this.abort = new AbortController();` and the line after it, or between
    `this.abort = null;` and the line after it: avatar part 1 puts `resetPresenceTurn()` there
    (3cfb4f).
  - Avatar part 1 is not on next, and whoever lands second resolves the conflict. In
    `handleUtterance`, keep one point where "these words were said to her by name" is known, and
    `addressed` stays wordless.
- **Pinned values** (named constants, exported where tests read them):
  - `HOLD_IDLE_LIMIT_MS = 3_000`, `HOLD_CALLED_LIMIT_MS = 10_000`, `HOLD_CAP_MS = 45_000`;
  - `INTERRUPTION_MARK = "[when you were interrupted]"` (neutral and constant, like `[your notes]`;
    pre-flight F11);
  - `RECORD_REQUEST_MAX = 400`, `RECORD_SAID_MAX = 600`, `RECORD_RESULT_MAX = 120`,
    `RECORD_CUT_RESULT_MAX = 600`, `RECORD_CALLS_MAX = 12`;
  - pill label `Paused, listening`;
  - refused-step text `Not approved: you spoke over the question`;
  - mark text `Not read aloud`.
- **Prettier on your own lines only.** Never run a whole-file `--write`: many files are unformatted on
  next. Run `npx prettier --check` on new files only, and format touched hunks by hand.
- **Each task:** focused tests, then `npm run typecheck`, then `npx eslint` on the touched files.
- **Commits.**
  - Atomic, one per task unless a step says otherwise.
  - Messages explain why.
  - They end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **No personal names, emails or home paths** in code, tests, docs or commits. In prose the user is
  "he", and in prompt text "Captain".

## Review Focus

1. **Dispose or a new conversation while held** settles the hold and leaves no timers. Task 4 test
   `dispose or a new conversation while held settles the hold and leaves no timers`.
2. **A typed message while held** settles the hold.
   - Embedded: Task 6 test `a typed message while held settles the hold`.
   - Attached: Task 11 test `a typed chat.send while held settles the hold in the daemon`.
3. **A third barge-in in the same reply** still holds the work, but speech does not resume. Task 10
   test `a third barge-in in the same reply still holds the work, but speech does not resume`.
4. **An edit while the running call ignores the abort signal:** the edit turn starts only after the
   old answer has ended, and the record lists what finished. Task 7 test
   `an edit while the running call ignores the abort starts only after the old answer ended, and the record lists what finished`.
5. **A limit release while a call is running** lets the next call start. Task 4 test
   `a limit release while a call is running lets the next call start`.

---

### Task 1: The hold module

**Files:**
- Create: `src/core/interruptionHold.ts`
- Modify: `src/shared/ipc.ts`, to add the shared hold types beside `PermissionDecision` (~207).
- Create: `tests/helpers/fakeHoldTimers.ts`, a deterministic `HoldTimers`.
- Test: `tests/interruptionHold.test.ts`

**Interfaces:**
- Produces, in `src/shared/ipc.ts`:
  ```ts
  export type HoldForWordsResult = "held" | "interrupted" | "none";
  export type HoldListenerState = "busy" | "idle" | "called";
  export type VoiceHoldRelease = "words" | "no-words" | "not-for-her" | "answered-here";
  export type HoldEnd =
    | VoiceHoldRelease | "limit" | "cap" | "link-closed" | "edit" | "aborted" | "turn-ended";
  ```
- Produces, in `src/core/interruptionHold.ts` (it imports types only, from `../shared/ipc.ts`):
  ```ts
  export const HOLD_IDLE_LIMIT_MS = 3_000;
  export const HOLD_CALLED_LIMIT_MS = 10_000;
  export const HOLD_CAP_MS = 45_000;
  export interface HoldTimers {
    now(): number;
    setTimer(fn: () => void, ms: number): unknown;
    clearTimer(handle: unknown): void;
  }
  export interface InterruptionHold {
    isHeld(): boolean;
    listenerState(): HoldListenerState;
    setListener(state: HoldListenerState): void; // no-op once settled
    settle(end: HoldEnd): boolean;               // true only for the first settle
    wait(signal?: AbortSignal): Promise<void>;   // settle or abort, whichever first
    onSettled(listener: (end: HoldEnd, heldMs: number) => void): void; // late = called at once
    pendingWaits(): number;
  }
  export function createInterruptionHold(timers?: Partial<HoldTimers>): InterruptionHold;
  ```
- Produces, in `tests/helpers/fakeHoldTimers.ts`:
  `fakeHoldTimers(start?: number): HoldTimers & { advance(ms: number): void; active(): number }`.
  `advance` fires due timers in due order, `active()` counts timers not yet fired or cleared, and
  there are no real timers. As each timer fires, `now()` reads that timer's due time, and timers due
  at the same time fire in the order they were created. [G9, adbb97]

The behaviour this signature does not determine:
- The hold starts `busy`, and the cap timer (`HOLD_CAP_MS`) starts when the hold is created.
- `idle` starts the `HOLD_IDLE_LIMIT_MS` timer only if none is running, so a repeated `idle` does not
  restart it. `busy` clears it.
- `called` clears any limit timer and starts `HOLD_CALLED_LIMIT_MS`. A later `idle` replaces it with
  the idle limit, and `busy` clears it.
- A limit timer settles `limit`; the cap settles `cap`.
- `settle` clears every timer, resolves every pending `wait`, removes each wait's abort listener, and
  calls the `onSettled` listeners once with `heldMs = Math.max(0, now() - createdAt)`.
- `wait` with an already aborted signal, or after the settle, resolves at once and registers nothing.
- Default timers are `performance.now()` for the clock (a monotonic clock, because `heldMs` goes into
  the trace), plus `setTimeout` with `unref()` when available, and `clearTimeout`. [G9, adbb97]

- [ ] **Step 1: Write the failing tests** in `tests/interruptionHold.test.ts`, every one on
  `fakeHoldTimers()`:
  - `the words and the limit landing in the same tick give exactly one outcome`:
    - `setListener("idle")`, then advance to 2_999;
    - in one synchronous block, `settle("words")` (→ `true`) and then `advance(1)`;
    - the listener was called once, with `"words"`, and `active()` is 0;
    - the reverse order, with the limit firing first, gives `"limit"`, and `settle("words")` returns
      `false`.
  - `the first settle wins`: `settle("edit")` is `true`, then `settle("aborted")` is `false`, and
    `onSettled` was called once with `"edit"`. A listener added after the settle is called at once
    with the same outcome.
  - `wait resolves on settle or on abort and leaves no listener behind`:
    - after each path, `getEventListeners(signal, "abort")` (from `node:events`) has length 0 and
      `pendingWaits()` is 0;
    - an already aborted signal resolves without registering a listener.
  - `a hold starts busy`: `listenerState()` is `"busy"`. Advancing 44_999 settles nothing, and
    `active()` is 1 (the cap only).
  - `the fallback limit needs 3 s of unbroken idle, and busy resets it`:
    - `idle`, advance 2_999, `busy`, `idle`, advance 2_999: still held; `advance(1)` → `"limit"`;
    - `idle` at 0 and again at 2_000 → it settles at 3_000.
  - `called uses the called limit`: `called`, advance 9_999, still held; `advance(1)` → `"limit"`.
    `called` then `idle` uses 3_000.
  - `called, then idle, counts the idle limit from the idle` [G9, adbb97]: `called` at 0, `idle` at
    5_000; still held at 7_999; it settles `"limit"` at 8_000, with `heldMs` 8_000.
  - `timers due together fire in creation order, at their due time`: on `fakeHoldTimers()` alone,
    two timers due at 100 fire in creation order, and each callback reads `now()` as 100 even after
    `advance(250)`.
  - `the cap runs regardless`: `busy` throughout; advance 45_000 → `"cap"`, and `heldMs` is 45_000.
  - `settling clears every timer`: `active()` is 0 after any settle, and `setListener` after the
    settle changes nothing.
- [ ] **Step 2: Run** `npx vitest run tests/interruptionHold.test.ts`. It must FAIL (module missing).
- [ ] **Step 3: Implement** the types in `ipc.ts`, then `interruptionHold.ts` and
  `fakeHoldTimers.ts`, as specified above.
- [ ] **Step 4: Run** the file (PASS), then typecheck and eslint on the three files.
- [ ] **Step 5: Commit.** First refresh the README counts. Subject:
  `feat(8b): a bounded hold that waits for his words`.

### Task 2: The phrase module

**Files:**
- Create: `src/shared/interruptionPhrases.ts`. It is shared because the brain, `voiceControl` and the
  renderer can all import `src/shared`, and it has no imports.
- Test: `tests/interruptionPhrases.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function isWorkPhrase(words: string, herName?: string): boolean;
  export function isSpeechPhrase(words: string, herName?: string): boolean;
  ```
  The work phrases are `keep working`, `keep going`, `carry on`, `go on`, `continue` and `go ahead`.
  The speech phrases are `stop reading` and `stop talking`.

The matching algorithm, shared by both functions:
1. Lowercase the text, drop commas and collapse whitespace.
2. Strip trailing `.`, `!`, `?`, `…` and spaces, then strip trailing tokens in any order, each at
   most once: ` please`, ` thanks` or ` thank you`, and her name (only when `herName` is given).
   [pre-flight F20]
3. Strip leading tokens in any order, each at most once: her name (only when `herName` is given),
   `please` and `just`.
4. The rest must equal a phrase exactly.

`matchesCarryOn` in `turnBudget.ts` is left as it is.

- [ ] **Step 1: Write the failing tests**:
  - `work phrases match the whole utterance`:
    - true: "keep working", "Keep going.", "carry on!", "go on", "continue", "go ahead", "please
      keep working", "Astra, keep working please" (herName "Astra"), "just keep going", "Astra just
      carry on", "please just continue…", "carry on, Astra" (herName "Astra"), "keep going
      thanks", "Astra keep going, thank you";
    - false: "keep working, and remember the port is 8080", "keep working on the email", "carry on
      with that", "yes carry on", "finish it", "do it", "go", "", "don't keep going".
  - `speech phrases match only stop reading and stop talking`:
    - true: "stop reading", "Stop talking.", "Astra, stop reading please", "just stop talking";
    - false: "stop", "stop reading the file and open it", "stop reading and delete it", "keep
      working".
  - `her name counts only when it is given`: "Astra keep working" with no herName → false.
  - `each leading word counts once`: "please please keep working" → false.
- [ ] **Step 2: Run** the file. It must FAIL.
- [ ] **Step 3: Implement** it.
- [ ] **Step 4: Run** (PASS), then typecheck and eslint.
- [ ] **Step 5: Commit.** First refresh the README counts. Subject:
  `feat(8b): the work and speech phrases, matched as a whole`.

### Task 3: The runner waits in `beforeStep`

Start only once 22fd3e39 (the workflow-signal PR) is on this branch: it adds the `signal` plumbing
that this task sits beside.

**Files:**
- Modify: `src/core/workflowRunner.ts`:
  - `ExecuteWorkflowOptions` (~446, beside `signal?` ~468);
  - `execute`: the step check `if (signal?.aborted) return stopped(idx);` at the top of each step
    (~3933), and the check at the top of each repair attempt inside the repair loop (~4018). Anchor
    on the text, not the line numbers: #63 moves this region. [G9, f7dfc8]
- Modify: `src/core/savedTaskRun.ts` (`RunSavedTaskDeps`, the `runner.execute` call, and the
  `runPreviewListings` call) and `src/core/savedTaskPreview.ts` (`runPreviewListings` args, beside
  the `signal?` that 22fd3e39 added).
- Test: `tests/workflowBeforeStep.test.ts`, new. Copy the `WorkflowRunner` construction and the fake
  step executor from `tests/workflowRepairSecurity.test.ts` (~87, with `repairModel` and
  `approveRepair`).
- Test: `tests/savedTaskRun.test.ts`, extended. Copy 22fd3e39's `stoppingRunner` style there.

**Interfaces:**
- Produces:
  - `ExecuteWorkflowOptions.beforeStep?: (index: number) => Promise<void>`. Its doc comment: "Awaited
    before every step and every repair attempt, before the stop check. A hold for his words waits
    here: the step in flight finishes, and none starts until this resolves."
  - `RunSavedTaskDeps.beforeStep?: (index: number) => Promise<void>`, passed to the run's
    `runner.execute` and to `runPreviewListings({ …, beforeStep })`, which passes it to its own
    `runner.execute`.

- [ ] **Step 1: Write the failing tests**:
  - `beforeStep is awaited before every step, and a pending one holds the next step`:
    - a 2-step workflow, with `beforeStep(1)` returning a deferred;
    - after step 0, step 1 has not run;
    - resolve the deferred → step 1 runs, and the `beforeStep` indices seen are `[0, 1]`.
  - `an abort while beforeStep waits stops the run before the next step`: abort, then resolve. The
    result is the stopped result, and step 1 never ran.
  - `a repair attempt waits for beforeStep`: a failing step with `repairModel`, and `beforeStep`
    pending at that index after the first try. `repairModel` is not called until it resolves. With
    one failed try and one repair attempt, `beforeStep` was called exactly twice at that index (the
    step's top and the attempt's top, never after the failed try).
  - In `tests/savedTaskRun.test.ts`, `the preview listings and the run both get beforeStep`: the fake
    runner records each `execute` options object, and both the listing run and the real run received
    the same `beforeStep`.
- [ ] **Step 2: Run** both files. They must FAIL.
- [ ] **Step 3: Implement.** `await options.beforeStep?.(idx)` goes immediately before those two
  signal checks, the only two places where the runner starts new work. The step in flight is never
  awaited on. Two checks get no `beforeStep`, because each only reports and a wait there would just
  delay a failure report [G9, f7dfc8]:
  - the check after a failed first try (~3985), which is followed either by a repair attempt that
    waits at its own top, or by a failure return;
  - #63's check after the repair loop, `if (!stepRepaired && signal?.aborted) return stopped(…)`.
- [ ] **Step 4: Run** both files, and also `tests/savedTaskOffer.test.ts`,
  `tests/workflowRepairSecurity.test.ts` and `tests/durableCheckpoints.test.ts` (all PASS). Then
  typecheck and lint.
- [ ] **Step 5: Commit.** First refresh the README counts. Subject:
  `feat(8b): workflows can wait between steps for his words`.

### Task 4: Brain hold lifecycle

**Files:**
- Modify: `src/core/brain.ts`:
  - `BrainDeps` (~256);
  - the fields near `turnAway`/`turnBudget` (~960);
  - `interrupt()` (~1649) and `cancelTask` (~1672);
  - `runTurn`: the head (~2353), the segment start after `const { signal } = this.abort;` (~2442),
    the resets beside `tracedCalls` (~2397), and the trace write (~4304);
  - `finally` (~4398, before `finishReply`);
  - `dispatchCachedToolThroughGates` (~2778) and the wrapped handler (~3137);
  - the skill, workflow and saved-task handlers (~4990-5100);
  - `toolHost()` (~5480-5560).
- Modify: `src/core/agentTools.ts`, adding `ToolHost.waitWhileHeld?` (~380-405) away from `presence?`.
- Modify: `src/core/trace.ts`, adding `TurnTrace.holds?` (~69).
- Modify: `src/shared/ipc.ts`, adding the `hold` events to `BrainEvent` (~229).
- Create: `tests/helpers/scriptedBrain.ts`. It is a copy of `rig()` from
  `tests/turnBudgetBrain.test.ts:52` (leave that file as it is), with options
  `{ budgets?: boolean; holdTimers?: HoldTimers; maxToolSteps?: number }`, also returning its
  `MemoryStore` as `memory` and the engine's `setActiveTask` calls as `activeTasks`. Keep its
  `afterEach` thrown-errors check in the helper, exported as `expectNoThrownErrors()`.
- Test: `tests/interruptionHoldBrain.test.ts`, new, on `scriptedBrain` + `fakeHoldTimers`.
- Test: `tests/savedTaskOffer.test.ts`, extended with 22fd3e39's `harness({ onStep })`.
- Test: `tests/turnBudgetOffer.test.ts`, extended with its own `rig` (with carry-on).

**Interfaces:**
- Consumes: Task 1, and Task 3's `beforeStep`.
- Produces:
  ```ts
  // BrainDeps
  holdTimers?: Partial<HoldTimers>; // tests only; production omits it
  // Brain (public)
  holdForWords(link?: AbortSignal): HoldForWordsResult;
  isHeldForWords(): boolean;
  releaseHold(how: VoiceHoldRelease | "link-closed"): boolean;
  holdListenerState(state: HoldListenerState): void;
  // ToolHost
  waitWhileHeld?(signal?: AbortSignal): Promise<void>;
  // TurnTrace
  holds?: { endedBy: HoldEnd; ms: number }[];
  // BrainEvent
  | { type: "hold"; state: "held" }
  | { type: "hold"; state: "settled"; how: HoldEnd }
  ```
- Private Brain state:
  - `wordsHold: InterruptionHold | null`;
  - `answerIsHis: boolean`, set under `!message.correction` as
    `!message.event && !(message.taskId ?? "").startsWith("queue:")`;
  - `currentMessage: QueuedMessage | null`;
  - `segmentHolds: { endedBy: HoldEnd; ms: number }[]`, reset with `tracedCalls`;
  - `waitWhileHeld(signal: AbortSignal | undefined): Promise<void>`.

What `holdForWords` does (pinned order; the first match wins):
1. If no turn is active → `"none"`.
2. If `activeTaskId` starts with `queue:` → `"none"`.
3. If `!answerIsHis` → `this.interrupt()` → `"interrupted"`.
4. If already held → `"held"`, with no second hold.
5. If `turnBudget?.isStopped()`, or `currentMessage` cannot start a tool call
   (`offersNoTools(currentMessage)`, which covers a wrap-up and an empty retry after a tool ran)
   → `"none"`. [pre-flight F5]
6. Otherwise create a hold with `deps.holdTimers`, then:
   - `denyAllPending()` (Task 5 adds the reason);
   - pause the budget it captures (`turnBudget?.pause()`);
   - emit `hold held`;
   - link the segment signal's abort to `settle("aborted")`;
   - link `link`'s abort to `settle("link-closed")`, or settle at once if it is already aborted.
   On the settle, it resumes that same budget, removes both listeners, emits
   `hold settled {how}`, pushes `{ endedBy, ms }` to `segmentHolds`, and sets `wordsHold = null`.
   Then it returns `"held"`.

Across segments:
- At each segment start, if the brain is held, the new segment's signal is linked in place of the
  old one.
- The hold settles `turn-ended` just before the trace write, and again in `finally` as a safety net,
  unless `backlog[0]` is a `correction` that can still start a tool call
  (`!offersNoTools(backlog[0])`; the spec settles `turn-ended` when the next segment cannot).
  Only this answer unshifts corrections, so one at the front belongs to it. [pre-flight F5]
- `interrupt()` and the aborting branch of `cancelTask` call `wordsHold?.settle("aborted")` before
  `abort()`. This covers the gap between segments; `dispose`, `newConversation` and
  `forgetLastTurn` reach it through `interrupt()`.

Where calls wait:
- The first statement of the wrapped `handler` is `await this.waitWhileHeld(signal)`. If `signal` is
  then aborted, it returns `NOT_STARTED_AFTER_STOP` without running anything:
  `"Not done: the reply was stopped before this call started."`
- The first statement of `dispatchCachedToolThroughGates` is the same wait. If aborted, it returns
  `null`.
- The tool host gets `waitWhileHeld: (signal) => this.waitWhileHeld(signal)`.
- The three handlers pass `beforeStep: () => this.waitWhileHeld(stop)`, where `stop` is
  `host.signal()` from 22fd3e39.
- The saved-task handler also wraps the `ask` it gives `runSavedTask`:
  `async (r) => { await this.waitWhileHeld(stop); return stop?.aborted ? false : host.ask(r); }`.
  So "Let Astra look first?" and "Run …?" never open during a hold.
- The trace record gets `...(segmentHolds.length > 0 ? { holds: [...segmentHolds] } : {})`.
  If the trace export or `ShownTrace` lists keys explicitly, leave `holds` out of what is shown:
  there is no X-Ray row.

- [ ] **Step 1: Write the failing tests** in `tests/interruptionHoldBrain.test.ts`. Scripts call
  `prompt.functions[name].handler(...)` with deferred handlers, as the rig does.
  - `a running call finishes during the hold, its result is kept, and no new call starts before the settle` (b):
    - call A is running; `holdForWords()` → `"held"`;
    - resolve A; the script calls B, which is `remember` (a hold is a pause, not a decline) → B's
      handler body has not run;
    - there is no `status idle`, `reply-start` or `reply-end` between the hold and the release;
    - `releaseHold("no-words")` → B runs, and A's result is in `traces[0].calls`.
  - `the button, phone /stop or the fast stop during the hold aborts at once, with no wait left pending` (c):
    - held while the script awaits B's wrapper, for each of `interrupt()` and
      `cancelTask("default")` (the task id of a plain `send`; `activeTaskId` is private);
    - the hold settles `aborted`;
    - B's handler body never ran, and the script's await of B settled rather than hanging;
    - `timers.active()` is 0.
  - `the model ends the answer while held: the hold settles turn-ended` (d), seen in the events and in
    the trace's `holds[0].endedBy`.
  - `a second barge-in while held makes no second hold` (e): the second call returns `"held"`, and
    there is exactly one `hold held` event.
  - `the hold carries into a queued correction segment, and no tool call starts there before the settle`.
    Make the second segment with the follow-through correction route of
    `makes her do what she said was under way…` (`tests/followThrough.test.ts` ~132): segment 1
    says "Remembering that now" without calling a tool, which queues a correction that still offers
    tools. Budgets off. (An empty-reply retry after a tool ran offers no tools, so it cannot carry a
    hold.) [pre-flight F6]
  - `the hold does not carry into a segment that cannot start a tool call: it settles turn-ended`:
    segment 1 calls a tool and returns empty, which queues the tool-free retry; held during segment
    1 → `hold settled turn-ended` before the retry runs. [pre-flight F5]
  - `the budget does not run while held`: with budgets on, hold, advance the budget clock 60_000,
    release, then a call within budget gets "go".
  - `holdForWords results`:
    - an `announce()`d event turn → `"interrupted"`, and its prompt signal is aborted;
    - no active turn → `"none"`;
    - a running `queue:` job → `"none"`, and after `send("thanks")` and a second `holdForWords()` its
      prompt signal is not aborted and its next call runs.
  - `the trace records how each hold ended`: a release, then `turn-ended`, give
    `holds` = `[{endedBy:"no-words",…},{endedBy:"turn-ended",…}]`.
  - `ToolHost.waitWhileHeld resolves on settle and on abort`: through the `hosts` captured by the
    rig.
  - `dispose or a new conversation while held settles the hold and leaves no timers` (Review Focus 1):
    for each of `dispose()` and `newConversation()`, the hold settles `aborted`,
    `fakeHoldTimers().active()` is 0, and `isHeldForWords()` is false.
  - `a limit release while a call is running lets the next call start` (Review Focus 5):
    - call A is running; held; `holdListenerState("idle")`; `timers.advance(3_000)` → settled
      `limit`;
    - A resolves; the script calls B → B runs with no further release.
  - `the link's abort listener is removed on every settle` [G9, adbb97]: the daemon passes its
    long-lived connection signal, so a listener left behind would leak one per hold. For each of
    `releaseHold("no-words")`, an edit, `interrupt()`, `turn-ended` and the cap,
    `getEventListeners(link, "abort")` (from `node:events`) has length 0 after the settle.
  - In `tests/savedTaskOffer.test.ts` (`harness({ onStep })`). Build both tests on a saved task whose
    local command holds no blank, so they run on Windows too, with no `skipIf` (22fd3e39's skip
    exists only because a Windows command can't hold a blank) [G9, adbb97]:
    - `a barge-in during step 1 of a saved task, then stop: step 2 never runs`: `onStep` on step 1
      calls `brain.holdForWords()` then `brain.interrupt()`.
    - `a held saved task's "Run …?" opens only after the settle`: hold during a preview listing
      step; no `permission` event until `releaseHold("no-words")`, then exactly one.
    - `a held server task's "Let Astra look first?" opens only after the settle` [G9, f7dfc8]: in a
      server task that question opens before any listing runs, so no `beforeStep` precedes it, and
      only the ask wrapper keeps it out of a hold. Hold before the question; no `permission` event
      until `releaseHold("no-words")`, then exactly one. If a remote saved task is awkward in this
      harness, make the wrapper a named export,
      `askAfterHold(wait: () => Promise<void>, signal: AbortSignal | undefined, ask: (r: AskRequest) => Promise<boolean>): (r: AskRequest) => Promise<boolean>`,
      and unit-test it instead in `tests/interruptionHoldBrain.test.ts`: it waits for `wait()`; after
      an abort it answers false without calling `ask`; otherwise it passes the request to `ask`
      unchanged and returns its answer. (`AskRequest` is whatever type `runSavedTask`'s `ask`
      parameter already takes.)
  - In `tests/turnBudgetOffer.test.ts`:
    `a stopped budget returns none, and then "carry on" over the offer line starts the job`.
- [ ] **Step 2: Run** the three files. They must FAIL.
- [ ] **Step 3: Implement** as specified above.
- [ ] **Step 4: Run** the three files plus `tests/turnBudgetBrain.test.ts`, `tests/followThrough*.test.ts`,
  `tests/savedTaskRun.test.ts`, `tests/gate.test.ts` and `tests/offMachineGate.test.ts` (all PASS;
  pre-flight F18). Then typecheck and lint.
- [ ] **Step 5: Commit.** First refresh the README counts. Subject:
  `feat(8b): a barge-in holds her work instead of throwing it away`.

### Task 5: Approvals spoken over (brain side)

The plumbing is chosen here: a per-request reason the gate reads, not a new `PermissionDecision`.
The off-machine consent check (~1457) compares `decision === "deny"`, so `askUserDecision` must
keep returning plain `"deny"`.

**Files:**
- Modify: `src/core/brain.ts`:
  - `pendingPermissions` (~947);
  - `denyAllPending` (~2334);
  - `putQuestion` (~5600);
  - `toolHost()`;
  - `holdForWords`, which calls `denyAllPending("spoke-over")`.
- Modify: `src/core/agentTools.ts`: `ToolHost`, a new `SPOKE_OVER_DECLINED` beside `DECLINED`
  (~133), and the ask branch of `gate()` (~827-855).
- Modify: `src/shared/ipc.ts`, adding `reason?` to `permission-resolved`.
- Test: `tests/interruptionApprovals.test.ts`, new, on `scriptedBrain` with a tool that asks.

**Interfaces:**
- Produces:
  ```ts
  // BrainEvent
  | { type: "permission-resolved"; id: string; allowed: boolean; reason?: "spoke-over" }
  // ToolHost
  wasSpokenOver?(request: object): boolean;
  // brain.ts (private)
  pendingPermissions: Map<string, (d: PermissionDecision, why?: "spoke-over") => void>;
  denyAllPending(why?: "spoke-over"): void;
  readonly spokenOver: WeakSet<object>;
  ```
- `putQuestion` behaviour:
  - When `why === "spoke-over"`, it emits `permission-resolved` with `allowed: false` and
    `reason: "spoke-over"`, adds the request object to `spokenOver`, and resolves `"deny"`.
  - The object `gate()` passes reaches `putQuestion` unchanged, through `ask` → `askUser` →
    `askUserDecision`.
  - The brain host's `ask` still sets `turnRefused` on a false answer, so follow-through treats the
    call as not run.
- `gate()` binds the question object to a `const` before `host.ask(question)`. When the answer is
  false and `host.wasSpokenOver?.(question)` is true:
  - `audit("declined", "ask-declined", "he spoke over the question")`;
  - it does **not** add to `ledger.declined` or set `declinedAWay`;
  - it returns `adapt(SPOKE_OVER_DECLINED)`.
- Exact text:
  `SPOKE_OVER_DECLINED = "Not done, and not approved: Captain spoke over this question, so it was closed unanswered. No one refused it and nothing failed. If it is still wanted after you hear what they say, you may ask again."`

- [ ] **Step 1: Write the failing tests**:
  - `a pending approval, a barge-in, then yes: the old id is denied as spoke-over, and only a new question can be approved`:
    - `answerPermission(oldId, "allow")` after the hold changes nothing;
    - the event is `{type:"permission-resolved", id: oldId, allowed:false, reason:"spoke-over"}`;
    - after `releaseHold("words")` the model asks again, a new id appears, and allowing it runs the
      tool.
  - `the model's text does not say he said no`: the tool result equals `SPOKE_OVER_DECLINED`; it does
    not contain "said no", and it is not `DECLINED`. The audit records gate `ask-declined` with
    reason "he spoke over the question".
  - `a spoken-over question does not count as declined for the same way`: right after the release,
    the same call is asked again, not refused as already declined.
  - `a question opened during the hold is denied when his words become an edit turn`: a rig tool
    started before the hold awaits a deferred and then calls `host.ask(...)`, so the question opens
    while held (`scriptedBrain` has no workflow runner) [pre-flight F14]; `send("use the other folder")` (Task 6) →
    `permission-resolved allowed:false`. Mark this case `it.todo` until Task 6, which turns it on.
  - `a plain deny still reads as he said no`: there is no regression to `DECLINED`.
- [ ] **Step 2: Run** the file. It must FAIL.
- [ ] **Step 3: Implement** as specified above.
- [ ] **Step 4: Run** the file plus `tests/permissions.test.ts`, `tests/turnBudgetBrain.test.ts` and
  `tests/interruptionHoldBrain.test.ts` (all PASS). Then typecheck and lint.
- [ ] **Step 5: Commit.** First refresh the README counts. Subject:
  `feat(8b): talking over a question closes it without calling it a no`.

### Task 6: Settling by his words

**Files:**
- Modify: `src/core/brain.ts`:
  - `QueuedMessage` (~440-492): add `interruption?`;
  - `send()` (~1484): the held branch;
  - a new `holdSettleFor`.
- Test: `tests/interruptionSettleBrain.test.ts`, new, on `scriptedBrain`.
- Test: `tests/savedTaskOffer.test.ts`, extended.
- Test: `tests/interruptionApprovals.test.ts`, which turns on Task 5's todo.

**Interfaces:**
- Consumes: Task 2 `isWorkPhrase`, `ownerWordsOf` (`memoryProvenance.ts`), and `herName()`.
- Produces:
  ```ts
  // QueuedMessage (brain-only: set by send() on an edit settle, never from SendOptions or the wire;
  // not in the recorder skip list)
  interruption?: boolean;
  // Brain (public). The settle that send() would make for this text now, without making it.
  // Callers use it synchronously right before send(text, …).
  holdSettleFor(text: string): "released" | "edit" | null;
  ```
- The held branch of `send()`:
  - It runs synchronously, after `wouldTake` passes, when `wordsHold?.isHeld()` and
    `!options.taskId?.startsWith("queue:")`.
  - It computes `words = ownerWordsOf(trimmed)`.
  - **Work phrase** (`isWorkPhrase(words, this.herName())`): `settle("words")`, then
    `options.ticket?.settle("finished")`, enqueue nothing, return `true`.
  - **Anything else (edit)**, in this order:
    1. `dropWaiting((m) => !m.event && !m.correction)`: his queued messages only; their tickets
       settle `"dropped"`. Never `interrupt()`'s predicate, which also drops continuation segments
       and would settle the held answer's ticket `"dropped"`, so an attached `chat.send` caller
       would get an error for an answer that was edited. [pre-flight F3]
    2. Remove every queued `correction` segment (continuation segments included) without settling a
       ticket; their ticket is the held answer's and settles at its `finishReply`.
    3. `denyAllPending()`.
    4. `settle("edit")`.
    5. `backlog.unshift({ …the message send() builds, interruption: true, taskId: options.taskId ?? this.activeTaskId })`.
    6. `this.abort?.abort()`.
    7. Return `true`.
  - Build the message once, for both the normal and the edit path.

- [ ] **Step 1: Write the failing tests**:
  - `a work phrase while held releases the hold and is not run`:
    - `send("keep working", { ticket })` → `true`;
    - `hold settled words`;
    - no new prompt for it;
    - `await ticket.settled` is `"finished"`;
    - the held answer's next call runs.
  - `a work phrase when not held is an ordinary message`: "carry on" with no hold runs as a turn.
  - `the barge prefix and a pointed element do not decide the phrase`: the text
    `[Interrupted mid-sentence at word 3; user heard: "so the"]\nkeep working` → released.
  - `"keep working, and remember the port is 8080" runs as an edit`:
    - `hold settled edit`;
    - the old prompt's signal is aborted;
    - the next prompt's text contains "remember the port is 8080";
    - its `status thinking` has `initiated: false`.
  - `queued messages are kept on release and dropped on edit or stop`: queue "and the logs too"
    behind the held answer, then:
    - release → it runs later;
    - edit → its ticket is `"dropped"`;
    - `interrupt()` → its ticket is `"dropped"`.
  - `an edit removes a queued correction segment, and the held answer's ticket finishes`.
  - `a queue: message does not settle the hold`: `send("x", { taskId: "queue:1" })` while held → still
    held.
  - `a typed message while held settles the hold` (Review Focus 2, embedded): held during a spoken
    answer, then
    - `send("use the other folder", { spoken: false })` → `edit`;
    - and on a fresh hold, typed "keep going" → `words`.
  - `holdSettleFor matches what send() does`: "keep going" → `"released"`, other text → `"edit"`,
    not held → `null`.
  - In `tests/savedTaskOffer.test.ts`:
    `a barge-in during step 1 of a saved task, then "keep working": step 2 runs`.
  - In `tests/interruptionApprovals.test.ts`: turn on
    `a question opened during the hold is denied when his words become an edit turn`.
- [ ] **Step 2: Run** the files. They must FAIL.
- [ ] **Step 3: Implement** as specified above.
- [ ] **Step 4: Run** them plus `tests/turnBudgetOffer.test.ts` and `tests/rememberProvenance.test.ts`
  (all PASS). Then typecheck and lint.
- [ ] **Step 5: Commit.** First refresh the README counts. Subject:
  `feat(8b): his words settle the hold: keep working, or an edit`.

### Task 7: The interruption record and the prompt rule

**Files:**
- Create: `src/core/interruptionRecord.ts`. It is pure. It imports `type { TracedCall }` from
  `./trace.ts` and `{ cutWhole, oneLine }` from `./turnBudget.ts` (no cycle: turnBudget imports only
  `unseen.ts`). `doneLine` moves here from brain.ts (~558), exported, and brain.ts imports it, so 7b's
  done list and the record share one formatter, including its invisible-character stripping.
  [pre-flight F8]
- Modify: `src/core/brain.ts`:
  - `turnAsk` (it grows `calls`, `shown`, `readUnsaved`, `readLocalOnly` and `readOutside`);
  - new `inFlight` and `cutCall` fields;
  - the wrapped handler (~3137-3216);
  - `finally` (before `finishReply`);
  - the `runTurn` head;
  - the prompt line (~3449);
  - the compaction `notesMark` list (~4589), the `trimOldResults` mark list in
    `loadSavedConversationOnce` (~5672), and the moodStream `sideMarks` list (~1167);
  - the trace record.
- Modify: `src/core/persona.ts`, one line under "# Lines from the ship" (~490).
- Modify: `src/core/trace.ts`, adding `afterInterruption?: true`.
- Test: `tests/interruptionRecord.test.ts`, new and pure.
- Test: `tests/interruptionRecordBrain.test.ts`, new, on `scriptedBrain`. Its provenance assertions
  copy `tests/rememberProvenance.test.ts:149` and `:167` (`provenanceClass`).
- Test: `tests/persona.test.ts`, extended.

**Interfaces:**
- Produces:
  ```ts
  export const INTERRUPTION_MARK = "[when you were interrupted]";
  export const RECORD_REQUEST_MAX = 400;
  export const RECORD_SAID_MAX = 600;
  export const RECORD_RESULT_MAX = 120;
  export const RECORD_CUT_RESULT_MAX = 600;
  export const RECORD_CALLS_MAX = 12;
  export interface InterruptionRecordInput {
    request: string;                  // the held answer's turnAsk.words
    said: string;                     // turnAsk.shown, across all segments
    saidWithheldNote: string;         // SAID_NOT_KEPT without its leading mood tag
    calls: readonly Pick<TracedCall, "tool" | "result" | "outcome">[];
    cut: { tool: string; result: string | null } | null;
    readUnsaved: boolean;
    readLocalOnly: boolean;
    readOutside: boolean;
    offMachine: boolean;              // the edit turn's route leaves this PC
    nameOnly: ReadonlySet<string>;    // NEVER_SAVED ∪ LOCAL_ONLY_RESULT_TOOLS
    addressLine?: (line: string) => string; // applied to the fixed lines only; brain passes
                                            // (l) => replaceInternalCaptain(l, userAddress)
  }
  export function buildInterruptionRecord(input: InterruptionRecordInput): string;
  ```
- The rules this signature does not determine:
  - **Said text** is withheld (`saidWithheldNote` takes its place) when `readUnsaved`, or when
    `offMachine && readLocalOnly`.
  - **Every result** is dropped when `readUnsaved || readOutside`, which is `doneLine`'s `withheld`
    flag, or when `offMachine && readLocalOnly`.
  - **One exception: a done `remember` keeps its note id** when results are dropped, on every route.
    The id carries no outside text, and without it an edit like "no, 8081" after "the port is 8080"
    has no id to pass as `replaces`, so she would save a second, conflicting "you told me" note.
    [G9, 3a98d3] The match is anchored to the reply's head, because a reply can name a second note
    (the similar-note tail, or his kept note):
    - `/^(?:Saved(?: \(kept untrusted and local-only\))?|Already knew that; refreshed|Corrected:) \[([0-9a-f]{8})\]/`
      → `- remember: saved [<id>]`. These are the heads `agentTools.ts` writes for a note she saved,
      refreshed or corrected; `formatMemory` puts the id right after the head.
    - `/^Kept what .{1,80}? told you; your reading is on the review list\./` (the `held` correction
      outcome: she saved nothing, and the id there is his kept note) → `- remember: held for their
      review`, with no id (neutral wording, pre-flight F11).
    - Anything else, including a head whose id is not 8 lowercase hex characters (an imported or
      synced note can carry another id), → plain `- remember`.
    Nothing else of the result appears.
  - `request`, `said` and every result go through `oneLine` before clipping, so the layout stays
    one line per entry and invisible characters are stripped. [pre-flight F8]
  - A tool in `nameOnly` shows its name and status only.
  - **The Done list** shows outcomes `done` and `failed`, the second marked ` (failed)`.
  - Outcomes `declined` and `refused` go on a separate "Not run" line, never under Done.
  - Beyond `RECORD_CALLS_MAX` lines, the list ends `- …and N more`.
  - The cut call's result is quoted, clipped to `RECORD_CUT_RESULT_MAX`, under the same withholding.
    A stopped workflow's own text (#63) is quoted without rewording, but still under the same
    withholding as any result: workflow steps read pages and files, so it is dropped under
    `readUnsaved`/`readOutside`, and off-machine after a local-only read. [G9, 3a98d3]
- Exact layout. Lines are joined with `\n`, and the block starts with `\n\n` so that `withoutTails`
  cuts it:
  ```text
  [when you were interrupted] Your own notes on the answer Captain cut in on. Only the request line is their words.
  Captain's request, as they said it: "<request>"
  What you had said so far (your words, not proof that anything was done): "<said>" | <saidWithheldNote>
  Done (only these really happened): nothing yet | then one "- tool[ (failed)][: result]" per line
  Not run (not approved or refused): tool, tool          ← only when there are any
  Was running when Captain cut in, and may have partly happened: - tool[: result]   ← only with a cut call
  ```
  The fixed text of each line goes through `addressLine` before the quoted values are inserted, so
  his own words, her said text and results are never rewritten. Prompt text says "Captain" and
  "they", never "he" (Global Constraints). [pre-flight F11]
- Brain state:
  - `turnAsk` gains `calls`, `shown`, `readUnsaved`, `readLocalOnly` and `readOutside`.
  - These accumulate in each segment's `finally`, before `finishReply`:
    `callsInOrder(tracedCalls, untracedRuns)` minus `cutCall?.traced`, then `replyText`, then
    `turnReadUnsaved`, `turnReadLocalOnly` and `readFromOutside(this.taintSnapshot())`.
  - `turnAsk.done` and `keptOut` stay as #61 left them.
- The cut call:
  - In the wrapped handler, after the hold wait, set `inFlight = { tool, startedAt }`, and clear it in
    a `finally`.
  - When `origHandler` returns or throws with `signal.aborted`, the call is cut unless it added a
    traced entry with outcome `done` or an untraced run.
  - A cut call sets `cutCall = { tool, result: <its traced result, or the handler's returned string>, traced: <that entry, if any> }`.
- The record's input is snapshotted at the very top of `runTurn` for a message with `interruption`,
  before any reset:
  - from the held answer's `turnAsk`;
  - `cut` is `cutCall`, or `inFlight` (with a `null` result) if a call is somehow still running;
  - `nameOnly` is `NEVER_SAVED` ∪ `LOCAL_ONLY_RESULT_TOOLS`;
  - `saidWithheldNote` is `replaceInternalCaptain(SAID_NOT_KEPT, userAddress)` with its `[[mood]] `
    prefix removed.
  Then `inFlight` and `cutCall` are cleared.
- `buildInterruptionRecord` is called at the prompt line, once `offMachine` is known, and the block
  goes between `aside` and `notes`:
  `${mark}${text}${aside…}${record}${notes?.text ?? ""}${form}`.
  It never goes into `message.text`, and the prefix line stays exactly as it is.
- The edit turn's trace record gets `afterInterruption: true`.
- `INTERRUPTION_MARK` is added to both trim lists and to `sideMarks`.
- Exact prompt line, in `persona.ts` under "Lines from the ship", after the `NOTES_MARK` line:
  `- ${INTERRUPTION_MARK} starts your notes on an answer ${userRef} cut in on; their message is what they said then. Change only what their words change and keep the rest of their request. Only calls listed as done really happened: what you had said is not proof, so do not redo a done call unless asked. If they want it different, say what happened and offer the new action. A call marked as running may have partly happened: say so. Apart from the request line, the notes are yours.`

- [ ] **Step 1: Write the failing tests.**
  `tests/interruptionRecord.test.ts` (pure):
  - `the record is its own block under its mark`: it starts with `\n\n${INTERRUPTION_MARK} `.
  - `his request is quoted and clipped`: a 500-character request is clipped to 400 plus "…".
  - `what she said is labelled as her words, not proof`.
  - `a false "I've saved it" in what she said does not appear as done`: with
    `said: "I've saved it to your notes."` and no calls, Done reads "nothing yet", and "remember"
    does not appear.
  - `only done and failed calls are listed as done; declined and refused are listed as not run`.
  - `NEVER_SAVED and local-only calls appear as name and status only`.
  - `results are withheld after outside text or an unsaved read`, including a stopped workflow's
    own text as a done call and as the cut call.
  - `under withholding a done remember shows only its note id`: `readOutside`, and a done
    `remember` whose result is
    `Saved [a1b2c3d4] (fact, you told me, 2026-12-13) the port is 8080` → the line is exactly
    `- remember: saved [a1b2c3d4]`, and "8080" and "port" appear nowhere in the record. A result
    whose bracket is not 8 hex characters (`Saved [imported-note] …`) gives plain `- remember`. A
    failed `remember` under withholding shows no id. `Saved (kept untrusted and local-only)
    [a1b2c3d4] …` and `Corrected: [a1b2c3d4] …` each give `- remember: saved [a1b2c3d4]`.
  - `a held correction shows no id and never says saved` [G9, 3a98d3]: result
    `Kept what Captain told you; your reading is on the review list. [b2c3d4e5] (fact, you told me, 2026-12-13) …`
    → the line is exactly `- remember: held for their review`, and neither "b2c3d4e5" nor "saved"
    appears.
  - `a Saved reply with a non-hex id and a hex similar-note id shows no id`: result
    `Saved [imported-note] (fact, …) … A similar note is already there: [c3d4e5f6] …` → plain
    `- remember`, and "c3d4e5f6" does not appear.
  - `what she said is replaced after an unsaved read, and after a local-only read on an off-machine route`.
  - `the cut call may have partly happened, and a stopped workflow's own text is quoted`.
  - `more calls than the limit end with a count of the rest`.
  - `old history drops the record`: two exchanges, each with a record block;
    `trimOldResults(items, 1, [INTERRUPTION_MARK])` leaves the older exchange's user text without
    the block and the newest one with it. (`recent = 0` trims nothing.) [pre-flight F10]

  `tests/interruptionRecordBrain.test.ts`:
  - `the edit turn carries the record, covering done calls and said text from all segments, and the cut call`:
    - segment 1 calls A (done) and then queues a second segment that still offers tools: use the
      follow-through correction route (`tests/followThrough.test.ts` ~111/~132) or a step-limit
      continuation (`maxToolSteps`), whichever lets segment 1 run A first. An empty-reply retry
      after a tool ran offers no tools, so segment 2 could not call B or C. Keep every assertion.
      [pre-flight F1]
    - segment 2 says "Looking now." and calls B (done), then C, which hangs;
    - hold; send "use the other folder"; C ends with the abort and reports failed;
    - the next prompt has A and B under Done, C under "Was running", and "Looking now." in the said
      line.
  - `a false "I've saved it" in an earlier segment's said text does not appear as done`. Produce the
    correction segment by the follow-through false-claim route (`tests/followThrough.test.ts` ~132,
    "Remembering that now"), with budgets off. The `turnBudgetBrain.test.ts:511` route is a wrap-up
    with the budget stopped, where `holdForWords` returns `"none"`. [pre-flight F6]
  - `local-only and tainted results stay out of the record`. Use a tool from
    `LOCAL_ONLY_RESULT_TOOLS` that the rig offers, plus an outside read that sets the taint.
  - `an edit while the running call ignores the abort starts only after the old answer ended, and the record lists what finished`
    (Review Focus 4):
    - call A ignores its signal;
    - hold, then edit;
    - an order log shows `A resolved` → `old answer finished` → `edit prompt started`;
    - A is under Done in the record, and nothing is under "Was running".
  - `the edit turn's trace carries afterInterruption`.
  - `after an outside read, the record keeps a done remember's note id and none of its text` [G9,
    3a98d3]: the held answer reads outside text (setting the taint), then `remember("the port is
    8080")` is done; hold, then the edit "no, 8081". The edit prompt's record has
    `- remember: saved [<the saved note's id>]`, and "8080" does not appear in the record block.
  - `after a barge-in, the edit turn's remember of his words saves you told me, and a note from her heard line saves I gathered`:
    - the held answer's request is "tidy my downloads". It must share no content words with "the
      backup is done", or the note could fairly be "you told me" from the request and the "I
      gathered" check would stop isolating the heard line [G9, 3a98d3];
    - the edit text is `[Interrupted mid-sentence at word 2; user heard: "the backup is"]\nremember the port is 8080`;
    - `remember("the port is 8080")` → `owner_direct`;
    - `remember("the backup is done")` → `agent_inferred`.

  `tests/persona.test.ts`: add `INTERRUPTION_MARK` to the marks loop in
  `always explains the lines the app writes…`, and add `explains the interruption record`: the bare
  prompt contains "Only calls listed as done really happened".
- [ ] **Step 2: Run** the three files. They must FAIL.
- [ ] **Step 3: Implement** as specified above.
- [ ] **Step 4: Run** the three files plus `tests/compaction*.test.ts`, `tests/moodStream*.test.ts`,
  `tests/rememberProvenance.test.ts` and `tests/turnBudgetOffer.test.ts` (all PASS).
  Then run `npm run prompt-size -- --ci`. If it is over budget, shorten the line; do not drop a
  clause the spec lists. Then typecheck and lint.
- [ ] **Step 5: Commit.** First refresh the README counts. Subject:
  `feat(8b): the edit turn knows what she was doing when he cut in`.

### Task 8: Speaker pause, resume and discard

How the speaker learns the reply id: the brain stamps every `runTurn`'s `status thinking` with
`reply: randomUUID()`. `voiceControl` calls `speaker.beginReply(id)` and the renderer stamps its
entry with the same id (Task 12). This works the same in both modes, because the event is broadcast
as it is.

**Files:**
- Modify: `src/core/voice/speaker.ts`:
  - `SpeakerOptions` (~111);
  - `QueuedSpeechItem` and timeline entries (a `seq` per sentence);
  - `push` and `end` (~257-285);
  - `interrupt` (~321), keeping it, with the report computed by a shared private helper;
  - `enqueue` and `enqueueDualPairs`;
  - `work` (remember the item being synthesised).
- Modify: `src/core/brain.ts`, the `status thinking` emit (~2444).
- Modify: `src/shared/ipc.ts`: `reply?` on `status thinking`, and the new `VoiceEvent`.
- Test: `tests/speakerPause.test.ts`, new. Copy the `new Speaker({ backend })` construction from
  `tests/voiceBargeInWiring.test.ts:48`, with `synthesize` resolving at once. Drive playback with
  `ackChunkPlaybackStart`, and wait with `vi.waitFor` (explicit `timeout`, at most 4_000), never
  `setTimeout`. Every test passes `nowMs` to `pauseForBargeIn` explicitly, never relying on its
  `Date.now()` default. [G9, adbb97]
- Test: `tests/interruptionHoldBrain.test.ts`, extended for the reply id.

**Interfaces:**
- Produces:
  ```ts
  // BrainEvent status thinking
  reply?: string;
  // VoiceEvent
  | { type: "unspoken"; reply: string }
  // SpeakerOptions
  onUnspoken?: (reply: string) => void;
  // Speaker
  beginReply(reply: string | null): void;   // null: this reply is not spoken
  endReply(): void;                         // the brain's reply is complete
  pauseForBargeIn(nowMs?: number): { fullText: string; heardText: string; spokenWordOffset: number; elapsedMs: number } | null;
  resume(): void;
  discardRest(): void;
  get paused(): boolean;
  ```
- Behaviour:
  - **`pauseForBargeIn`** computes the same report as `interrupt()`. It keeps, in `seq` order, every
    sentence item with a `seq` after the interrupted entry's: from the timeline, the item being
    synthesised, and the queue. If nothing has played yet, it keeps every sentence. It keeps the
    splitter, the think stripper and the dual segmenter as they are. Then it bumps `generation`,
    clears the queue and the timeline, sets `paused`, and calls `onBargeIn`.
  - **While paused**, `push` and `end` run the same splitting, but append to the kept items instead
    of enqueueing, on both the plain and the dual-language path.
  - **`resume`** re-enqueues the kept items with fresh chunk ids, clears `paused`, and starts work.
  - **`discardRest`** calls `onUnspoken(currentReply)` first, when there is a current reply id and any
    of these is true: kept or queued items remain, an item is being synthesised, the splitter or
    stripper holds text, the timeline is not empty, or `endReply` has not been called. Then it does
    `stop()` and clears `paused` and the kept items.
  - **`stop()`, `say()` and `rest()`** never report unspoken text.
  - **The paused state** [pre-flight F17]:
    - `quiet` reads false while paused, so idle-memory release never unloads the voice engine during
      a hold and a resume is not slow;
    - `stop()` clears `paused` and the kept items, so `say()` (a voice change) and `discardRest()`
      both inherit that;
    - `pauseForBargeIn` while already paused returns `null` and changes nothing.
    Tests: `quiet is false while paused`, `stop clears the pause and the kept sentences`, and `a
    second pause while paused returns null and keeps the first snapshot`.
  - **`beginReply`** sets the current reply id and resets `seq` and the reply-ended flag.

- [ ] **Step 1: Write the failing tests**:
  - `pause keeps the sentences after the interrupted one, and resume speaks from the next sentence`:
    - three sentences; ack chunk 1 at t0 with a duration of 1_000;
    - pause at t0+300 → `report.fullText` is sentence 1;
    - resume → the texts synthesised after are `[s2, s3]`.
  - `text that arrives while paused is spoken after resume`.
  - `a sentence half-written when paused is finished and spoken after resume`.
  - `discardRest reports the paused reply as unspoken`: `beginReply("r1")` → `onUnspoken` is called
    once with "r1", and nothing is synthesised after.
  - `discardRest reports nothing when the reply ended and every sentence was played`.
  - `a reply that is not spoken never reports unspoken` (`beginReply(null)`).
  - `a discard at the next reply's start names the old reply`: `beginReply("r1")`, push,
    `discardRest()`, `beginReply("r2")` → the calls are `["r1"]`.
  - `stop and say never report unspoken`.
  - `the dual-language path pauses and resumes the same way`.
  - In `tests/interruptionHoldBrain.test.ts`:
    `every reply segment's thinking status carries a fresh reply id`, so the ids of two segments
    differ.
- [ ] **Step 2: Run** the files. They must FAIL.
- [ ] **Step 3: Implement** as specified above.
- [ ] **Step 4: Run** them plus `tests/voiceBargeInWiring.test.ts`, `tests/p4VoiceSub500ms.test.ts`,
  `tests/subSecondVoiceAndAsr.test.ts` and `tests/voiceHotplugAndExpressiveTts.test.ts` (all PASS).
  Then typecheck and lint.
- [ ] **Step 5: Commit.** First refresh the README counts. Subject:
  `feat(8b): her speech pauses on a barge-in and can pick up again`.

### Task 9: Voice side: speech

This task builds on 63c502's `answeredWithoutBrain()` (#59, arriving through #58). It adds no second
read-and-clear of the snapshot. `triggerSpeechInterruption` still calls `deps.interruptBrain()` here;
Task 10 swaps that call.

**Files:**
- Modify: `src/core/voice/listener.ts`: `ListenerOptions` (~946), the `!wasSpeech` exit (~1438), and
  after the STT `finally` when `hasRecognizedSpeechText` is false (~1488).
- Modify: `src/main/voiceControl.ts`:
  - `stopSpeaking` (~846);
  - `triggerSpeechInterruption` (~1059);
  - `answeredWithoutBrain`;
  - `handleUtterance` (~1081): the call-hush gate, the wake-room gate, `rest === null`, the bare
    wake word, and after the wake handling;
  - the speaker construction (~1570);
  - the listener wiring (~1640-1680);
  - `setMuted` (~1721);
  - `onBrainEvent` (~1773): thinking and idle.
- Test: `tests/voiceInterruptionSpeech.test.ts`, new. Copy only the construction in `standaloneVoice()`
  from `tests/voiceStopAfterBargeIn.test.ts`, and give its `vi.waitFor` an explicit `timeout: 4_000`.
  Do not copy `cutHerOff()`: it sleeps 25 ms and calls `speaker.interrupt()` directly, so it would
  bypass the pause and the hold. Write a `bargeIn()` helper instead that sets the speaker playing and
  drives the listener's `onBargeIn`/`onSpeechStart` callbacks, so the real
  `triggerSpeechInterruption` runs. [pre-flight F9]
- Test: `tests/listenerEndedWithoutWords.test.ts`, new. Copy the `new Listener({...})` setup from
  `tests/voiceBargeInWiring.test.ts:119`, and drive frames with `listener.evaluateScoredFrame(frame, p)`.
  STT is a stub `multilingualAsrClient: { transcribePcm: async () => ({ text }) }`.

**Interfaces:**
- Produces:
  ```ts
  // ListenerOptions
  onEndedWithoutWords?: () => void;  // the !wasSpeech exit, and recognised text that is not words
  // voiceControl.ts (internal)
  type UtteranceRoute = "to-brain" | "answered-here" | "not-for-her" | "called" | "speech-phrase";
  async function handleUtterance(...): Promise<UtteranceRoute>;
  ```
- Behaviour:
  - **`triggerSpeechInterruption`** keeps its gate and its once-per-speech guard. It calls
    `speaker.pauseForBargeIn()` in place of `interrupt()`, and stores the snapshot as today. Then it
    runs `silenceNow()`, the audio-stopping half of `stopSpeaking`: cancel the filler,
    `bargeIn.endSpeaking()`, reset the legacy AEC and ring, and `sendVoice({ type: "stop" })`.
    It leaves `speakThisReply` as it is, and does not discard.
  - **`stopSpeaking()`** is `silenceNow()` plus `speakThisReply = false` plus `speaker.discardRest()`.
  - **`resumeSpeaking()`** runs only when `speaker.paused`: it sets
    `interruptedForCurrentSpeech = false` and calls `speaker.resume()`.
  - **`onEndedWithoutWords`**, when paused, increments `noWordResumes` and clears the snapshot. The
    first time it resumes; at 2 or more it calls `stopSpeaking()`. `noWordResumes` resets at
    `status thinking`.
  - **The not-addressed drops** (call hush, wake-room rejection, and `rest === null && !conversationOpen()`)
    resume and clear the snapshot, but only when paused. Otherwise they behave as today. They return
    `"not-for-her"`.
  - **A bare wake word** keeps the pause and the snapshot, and returns `"called"`.
  - **Speech phrases.** After the wake handling and before `deps.hearing?.begin`, the check is
    `(speakerPlaying || speaker?.paused) && isSpeechPhrase(said, shortName)`, where `shortName` is the
    same resolved name the wake handling uses (never the raw `displayName`, which defaults to `""`
    while the brain's `herName()` gives "Astra"). Add a case with the default character: "Astra,
    stop reading" is taken here and never sent to the brain. [pre-flight F16] When it matches:
    `stopSpeaking()`, then `answeredWithoutBrain(said)`, then return `"speech-phrase"`. It is never
    sent to the brain.
  - **Any other routed utterance:** `if (speaker?.paused) stopSpeaking()` right after the speech-phrase
    check. Handled-here returns give `"answered-here"`, and brain-bound ones give `"to-brain"`.
  - **Mute, mic off and listener errors:** `setMuted(true)`, turning listening off, and the
    listener's `onError` each call `stopSpeaking()` when paused.
  - **`status thinking`:** `stopSpeaking()` as today, which discards and names the old reply. After
    `speakThisReply` is computed, call `speaker.beginReply(speakThisReply ? event.reply ?? null : null)`.
  - **Idle status:** `speaker.endReply()` always, plus the existing `end()`.
  - **`reply-end`:** `speaker.endReply()` as well, since every segment ends with one. A segment then
    counts as unspoken only when text really remained. Test: `a finished segment followed by a
    correction segment sends no unspoken`. [pre-flight F13]
  - **The speaker** gets `onUnspoken: (reply) => sendVoice({ type: "unspoken", reply })`.
  - **The barge prefix** keeps its format. `heardText` has its whitespace collapsed to single spaces
    when the prefix is built, so it stays one line, which `ownerWordsOf` relies on.
  - The deictic pointer rule is unchanged.

- [ ] **Step 1: Write the failing tests.**
  `tests/voiceInterruptionSpeech.test.ts`:
  - `a barge-in pauses speech instead of discarding it`: a voice `stop` is sent, `paused` is true, and
    no `unspoken` is sent.
  - `no words: speech resumes from the next sentence, with text that arrived meanwhile`. The next
    utterance has no prefix, because the snapshot is used up.
  - `a second no-word release in a reply does not resume`: `unspoken` is sent with the reply id.
  - `every discard with unspoken text sends unspoken with the paused reply's id, including at the next reply's start`:
    - thinking `r1` → text → barge → thinking `r2`;
    - exactly one `unspoken`, for `r1`.
  - `stop reading with nothing held discards the rest, sends nothing and she says nothing`: no
    `localBrain.send` and no audio after.
  - `stop talking with nothing playing or paused passes through as normal words`.
  - `words discard the rest`.
  - `words not for her resume speech and use up the snapshot`: an initiated reply, name required, the
    conversation not open, then "no, I'm on the phone".
  - `answered here discards, with no resume`: a fast "what time is it".
  - `voice while resumed stops her again`: a second `pauseForBargeIn`.
  - `mute, a listener error or the microphone turning off discard paused speech`.
  - `the prefix voiceControl builds, run through ownerWordsOf, is exactly his words`. The heard text
    holds `"]` and a line break, and the result equals "use the other one".

  `tests/listenerEndedWithoutWords.test.ts`:
  - `onEndedWithoutWords fires on the no-speech exit`: a blip under `MIN_SPEECH_MS`, then
    `END_SILENCE_MS` of silence.
  - `onEndedWithoutWords fires when the recogniser returns no words` (`"[BLANK_AUDIO]"`).
  - `onEndedWithoutWords does not fire on recognised text`.
- [ ] **Step 2: Run** both files. They must FAIL.
- [ ] **Step 3: Implement** as specified above.
- [ ] **Step 4: Run** both files plus `tests/voiceStopAfterBargeIn.test.ts`,
  `tests/hearingVoiceControl.test.ts`, `tests/voiceBargeInWiring.test.ts`,
  `tests/buildWatchVoiceControl.test.ts` and `tests/fastVoiceCommands.test.ts` (all PASS). Then
  typecheck and lint.
- [ ] **Step 5: Commit.** First refresh the README counts. Subject:
  `feat(8b): a cough costs nothing: she picks up from the next sentence`.

### Task 10: Voice side: hold signals

**Files:**
- Modify: `src/main/voiceControl.ts`:
  - `VoiceControllerDeps` (~537);
  - `triggerSpeechInterruption`;
  - `answeredWithoutBrain` and its call sites;
  - `handleUtterance`: the dry-run fast path, and the fast `interruptTurn` (~1296);
  - the listener wiring;
  - `onBrainEvent`: the `hold` events.
- Modify: `src/main/index.ts`, the embedded deps beside `interruptBrain()` (~2384).
- Test: `tests/voiceInterruptionHold.test.ts`, new. Copy the construction in `standaloneVoice()` and
  `attachedVoice({ stopAttachedTask, hasPendingApproval })` from
  `tests/voiceStopAfterBargeIn.test.ts`, with an explicit `timeout: 4_000` on every `vi.waitFor`, and
  reuse Task 9's `bargeIn()` helper (never `cutHerOff()`). [pre-flight F9] `holdBrain` is a fake that returns a deferred, to model a
  `chat.hold` still in flight.

**Interfaces:**
- Produces:
  ```ts
  // VoiceControllerDeps
  holdBrain?: () => Promise<HoldForWordsResult>;   // absent: today's interruptBrain()
  releaseHold?: (how: VoiceHoldRelease) => void;
  holdListenerState?: (state: HoldListenerState) => void;
  // voiceControl.ts (internal)
  function answeredWithoutBrain(said: string, release: VoiceHoldRelease | null): void;
  ```
- State:
  - `brainHeld`, `holdInFlight` and `settledWhileInFlight`;
  - `heldNow() = brainHeld || holdInFlight`;
  - the last reported listener state, so repeats are not sent again.
- Behaviour:
  - **`triggerSpeechInterruption`** calls `deps.holdBrain()` in place of `deps.interruptBrain()`:
    - it sets `holdInFlight` first;
    - on the result: `brainHeld = result === "held" && !settledWhileInFlight`;
    - on a rejection, nothing is held.
  - **`onBrainEvent` `hold`:**
    - `held` → `brainHeld = true`;
    - `settled` → `brainHeld = false`, plus `settledWhileInFlight = true` if a call is in flight;
    - `how` of `limit`, `cap` or `link-closed` → `stopSpeaking()`.
  - **Releases** go through `release(how)`, which calls `deps.releaseHold?.(how)` only when
    `heldNow()`:
    - no words → `"no-words"`;
    - not for her → `"not-for-her"`;
    - a speech phrase → `"words"`, passed as `answeredWithoutBrain(said, "words")`;
    - every other handled-here call passes `stopWord ? null : "answered-here"` to
      `answeredWithoutBrain`, where `const stopWord = parsedFast?.kind === "stop"`.
  - **A stop while held:**
    - The fast `interruptTurn` becomes `if (heldNow() || (!pendingApproval && !isLocked)) deps.interruptBrain()`.
    - In dry-run, before the fast path, `heldNow() && parsedFast?.kind === "stop"` does
      `deps.interruptBrain()`, `stopSpeaking()`, `deps.hearing?.setRoute("fast")` (as the other
      answered-here sites do since 7a) and `answeredWithoutBrain(said, null)`, then returns
      `"answered-here"`, so there is no preview reply. [G9, 63c502]
  - **Listener state**, reported only while `heldNow()`:
    - `busy` on `onState("hearing")`, `onSpeechStart`, `onState("transcribing")` and at the start of
      `handleUtterance`;
    - `idle` after `onEndedWithoutWords` (after its release), after a listener error (my call), and
      when `handleUtterance` resolves with any route but `"called"`;
    - `called` for `"called"`;
    - never on `onState("listening")`.
    `onUtterance` becomes
    `void handleUtterance(...).then((route) => { if (route !== "called") report("idle"); }, () => report("idle"))`.
    A rejected `handleUtterance` must still report `idle`, or the hold sits `busy` until the 45 s cap.
    [G9, adbb97]
  - The listener-state reports hook beside the existing `state` handling and never replace it: every
    `state` event still reaches the window through `sendVoice()`, never a direct `sendToWindow`.
    Avatar part 1 adds `forHer` to each state event inside `sendVoice()`. [G9, 3cfb4f]
  - **`index.ts` (embedded):**
    - `holdBrain` returns `brain.holdForWords()`, and calls `toldStopped()` when the result is
      `"interrupted"`;
    - `releaseHold` → `brain?.releaseHold(how)`;
    - `holdListenerState` → `brain?.holdListenerState(state)`;
    - when attached, `holdBrain` runs today's `interruptBrain()` and returns `"interrupted"`, until
      Task 11;
    - with neither, it returns `"none"`.

- [ ] **Step 1: Write the failing tests**:
  - `a barge-in pauses speech and holds the brain without interrupting it`.
  - `no words: the hold is released with no-words and speech resumes`: the order log is
    `release(no-words)` then `idle`.
  - `no words with nothing held resumes the same way`: `holdBrain` → `"none"`, and no release.
  - `stop reading while held releases with words`.
  - `words not for her release with not-for-her and resume`.
  - `answered here releases with answered-here, with no resume`.
  - `a bare wake word reports called and keeps the snapshot`: the next words carry the prefix.
  - `idle is reported only after routing finishes or after onEndedWithoutWords, never on listening`.
    The order log is `busy` → words sent → `idle`, and `onState("listening")` alone sends nothing.
  - `a rejected handleUtterance still reports idle`: while held, make routing throw (for example
    `sendToBrain` rejects); the order log ends with `idle`.
  - `stop while held aborts, even with a question pending, the screen locked, or chat.hold still in flight`:
    three cases, each with `interruptBrain` called.
  - `stop never sends a release`.
  - `a held stop in dry-run aborts and does not reply with the preview text`; the hearing route is
    set to `"fast"`.
  - `hands off said while held: the release follows the setting` [G9, 63c502]: the order log shows
    `setHandsOff` resolved before `release(answered-here)`. (The released work's next call is then
    refused by the tool host's live `handsOff` read, which is existing behaviour.)
  - `a third barge-in in the same reply still holds the work, but speech does not resume` (Review Focus 3):
    - barge 1, not for her → resume;
    - barge 2, no words → resume;
    - barge 3: `holdBrain` is called a third time and the brain reports `held`, then no words →
      `release(no-words)` is sent;
    - the speaker discards, `unspoken` is sent, and nothing is synthesised after.
  - `a settled event that arrives before the chat.hold reply wins`: no release is sent afterwards.
  - `limit, cap or link-closed discard speech`.
  - `a rejected chat.hold leaves nothing held`.
- [ ] **Step 2: Run** the file. It must FAIL.
- [ ] **Step 3: Implement** as specified above.
- [ ] **Step 4: Run** it plus Task 9's two files and `tests/voiceStopAfterBargeIn.test.ts` (all
  PASS). Then typecheck and lint.
- [ ] **Step 5: Commit.** First refresh the README counts. Subject:
  `feat(8b): the voice side tells the brain when his words are known`.

### Task 11: Attached mode: the daemon owns the hold

The handler **can** see the `chat.hold` connection close. `DaemonRpcContext.signal`
(`src/daemon/ipcServer.ts` ~477) "aborts when the caller's connection closes"; it is passed as
`holdForWords(ctx.signal)`. The 45 s cap is the backstop when it is absent.

**Files:**
- Create: `src/daemon/handlers/chatHoldHandlers.ts`.
- Modify: `src/daemon/runtime.ts`:
  - remove the `"chat.send"` entry from `buildCoreRpcHandlers` (~5213-5249);
  - replace `sendChat`'s spoken fast block (~4896-4916) with a call to `answerFastVoiceFirst`;
  - type `sendChat`'s params as `ChatSendInput`;
  - construct `this.chatHold = createChatHoldHandlers({...})` beside `createCompanionHandlers`
    (~880);
  - add `...this.chatHold.buildRpcHandlers()` to the spread (~5262).
- Modify: `src/daemon/attachedClient.ts`, beside `interruptChat` (~558).
- Modify: `src/main/index.ts`, the attached branches of the three voice deps.
- Test: `tests/chatHoldHandlers.test.ts`, new: the handlers on a real `Brain` from `scriptedBrain`,
  with fake deps.
- Test: `tests/attachedInterruptionHold.test.ts`, new, over a real socket. Copy the
  `socketPath`/`tokenFile`/`DaemonIpcClient` + `events.subscribe` setup from
  `tests/desktopDaemonAttach.test.ts:68-88`, and `startDaemon()`'s loopback `fetchImpl` with its
  USER-HOLD pattern from `tests/queuedTaskDaemon.test.ts:55-110`. Use `encryptionPassphrase` and the
  temp-dir overrides.

**Interfaces:**
- Produces, in `chatHoldHandlers.ts`. It imports `type { Brain }` and `parseFastVoiceCommand` from
  core and `type { DaemonRpcHandler }` from `../ipcServer.ts`, and never `runtime.ts`.
  ```ts
  export interface ChatSendInput { /* the fields of today's sendChat params, moved here */ }
  export interface ChatSendResult { ok: true; taskId: string; reply: string; dryRun?: boolean; held?: "released" | "edit" }
  export function parseChatSendParams(params: Record<string, unknown>): ChatSendInput;
  export async function answerFastVoiceFirst(
    handleFast: ChatHoldHandlerDeps["handleFastVoiceUtterance"],
    input: { text: string; away: boolean; dryRun: boolean },
    onEvent?: (event: string, params: unknown) => void,
  ): Promise<{ reply: string; dryRun: boolean } | null>;
  export interface ChatHoldHandlerDeps {
    getBrain(): Brain | null;
    getSpatialBinder(): SpatialContextBinder | null; // as createCompanionHandlers has it [pre-flight F12]
    sendChat(input: ChatSendInput, onEvent?: (event: string, params: unknown) => void): Promise<ChatSendResult>;
    handleFastVoiceUtterance(text: string, options: { source: "voice" | "phone"; dryRun: boolean;
      onAudioFrame?: (frame: FastVoiceAudioFrame) => void }): Promise<FastVoiceCommandResult>;
  }
  export function createChatHoldHandlers(deps: ChatHoldHandlerDeps): {
    buildRpcHandlers(): Record<string, DaemonRpcHandler>;
  };
  ```
- Handlers:
  - **`chat.send`:**
    - `parseChatSendParams` is today's allow-list, plus one new rule: a `taskId` starting with
      `queue:` is dropped.
    - **Synchronously at arrival**, it checks `deps.getBrain()?.isHeldForWords()`. If held, it takes
      the held path; otherwise it calls `deps.sendChat(input, emit)`, unchanged.
  - **The held path:**
    1. Empty text throws the same error as `sendChat`.
    2. When spoken and `parseFastVoiceCommand(text)?.kind === "stop"`, it calls `brain.interrupt()`
       first, before `answerFastVoiceFirst`. In dry-run it then returns `"Stopped."` as the reply in
       place of the fast path's preview text. The daemon's dry-run fast stop returns its preview
       before `ctx.interruptTurn`, so without this a held dry-run stop would neither abort nor release
       and the work would carry on after the 3 s limit. [G9, 63c502]
    3. When spoken, `answerFastVoiceFirst` runs. On a match, it calls
       `brain.releaseHold("answered-here")` unless `parseFastVoiceCommand(text)?.kind === "stop"`,
       and returns the fast reply.
    4. Otherwise, re-check `brain.isHeldForWords()`: the fast path is awaited, and the hold may
       have settled meanwhile (the limit, the cap, or another client's release). If it is no longer
       held, fall back to `deps.sendChat(input, emit)`, so the turn gets its task id, ticket and
       queue slot. Test: `a hold that settles while the fast path runs falls back to the queued
       path` (a fast path that resolves after `timers.advance(3_000)`). [pre-flight F7]
       If still held, it calls `outcome = brain.holdSettleFor(text)`, then **in the same tick**
       `brain.send(text, { spoken, vocalTone, vocalToneConfidence, away, dryRun, cloudConsent, cloudConsentTarget, allowHistoryTransfer })`.
       That call has no `taskId`, no `ticket` and no `setActiveTask`.
       - **`pointerContext` is honoured exactly as on the queued path.** Move `sendChat`'s pointer
         formatting (runtime.ts ~4945-4955: `formatRawPointerContext` / `binder.formatForPrompt`) into
         a helper in `chatHoldHandlers.ts` that both paths call, and append its result to `text` before
         `holdSettleFor`/`send`. The helper uses `deps.getSpatialBinder()` and falls back to a fresh
         binder only when that is `null`, exactly as runtime does, so the excluded-window list still
         applies. Test: `an excluded window gives no pointer text on the held path`.
         [pre-flight F12] A deictic edit typed by another client then keeps what he pointed at.
         (Desktop voice already carries `<pointed_element>` in the text.)
       - `modelOverride` is ignored on the held path: the edit turn runs on the held answer's route.
       - Add a test: `a held chat.send with pointerContext keeps the pointed element in the edit turn`.
    5. It returns
       `{ ok: true, taskId: input.taskId ?? "default", reply: "", ...(outcome ? { held: outcome } : {}) }`.
       The reply streams by the `brain:event` broadcast. A `send` that returns `false` returns the
       same empty result without `held`, as `executeTurn` does when the brain does not take a
       message.
  - **`chat.hold`** → `{ result: deps.getBrain()?.holdForWords(ctx.signal) ?? "none" }`.
  - **`chat.holdListener { state }`:** `state` must be one of `busy`, `idle` or `called`, otherwise
    it throws; then `holdListenerState`.
  - **`chat.releaseHold { how }`:** `how` must be one of `words`, `no-words`, `not-for-her` or
    `answered-here` (never `link-closed` from the wire), otherwise it throws; then
    `{ ok: true, released }`.
- `AttachedDaemonClient`:
  - `holdChat(): Promise<HoldForWordsResult>`, which maps any unknown result to `"none"`;
  - `holdListener(state: HoldListenerState): Promise<void>`;
  - `releaseHold(how: VoiceHoldRelease): Promise<void>`.
- `index.ts` attached branches:
  - `holdBrain` → `attachedClient.holdChat()`, calling `toldStopped()` on `"interrupted"`;
  - `releaseHold` and `holdListenerState` are fire-and-forget, with `.catch(() => undefined)`.
  - `chat.send`, `chat.holdListener` and `chat.releaseHold` must reach the daemon in call order on
    the one connection. Confirm by reading `call()` that it writes frames in call order, not only
    through the socket test: a shape that awaits `connect()` only when disconnected can let a later
    call's frame overtake an earlier one. If it can reorder, fix it so frames are written in call
    order, and say so in the report. [G9, adbb97]

- [ ] **Step 1: Write the failing tests.**
  `tests/chatHoldHandlers.test.ts`:
  - `a daemon-owned fast command sent while held is answered by the daemon's fast path and releases with answered-here`.
    There is no new prompt, and `deps.sendChat` is not called.
  - `a stop word answered by the daemon's fast path while held never releases`.
  - `a held stop in dry-run over chat.send aborts and does not reply with the preview text` [G9,
    63c502]: held, `chat.send` with `spoken: true, dryRun: true` and text "stop" → the hold settles
    `aborted`, no release is sent, and the reply is `"Stopped."`, not the preview text.
  - `chat.send cannot set interruption or the other brain-only fields`. The params carry
    `interruption: true`, `ownerWords`, `continuation: true`, `event: true` and `taskId: "queue:9"`.
    - not held: `deps.sendChat` receives none of them, and `taskId` is undefined;
    - held: the edit turn's prompt has exactly one record and its trace has `afterInterruption`, both
      from the brain;
    - the brain never sees `queue:9`.
  - `the held path runs no engine.setActiveTask`: `deps.sendChat` is never called, and `activeTasks`
    holds only the held answer's id.
  - `chat.send arriving after the hold settled queues as today`.
  - `a typed chat.send while held settles the hold in the daemon` (Review Focus 2, attached):
    `spoken: false` → `held: "edit"`, and on a fresh hold "keep going" → `held: "released"`.
  - `a dropped link the handler cannot see is settled by the daemon's own limit`: `chat.hold` with
    no `ctx.signal`, then `timers.advance(45_000)` → settled `cap`.
  - `chat.holdListener and chat.releaseHold refuse values outside their lists`.

  `tests/attachedInterruptionHold.test.ts`. Each test sets an explicit limit of `30_000` (the third
  argument of `it`), and its `vi.waitFor` timeouts stay at or under `20_000`. [pre-flight F4]
  The fake endpoint holds only requests that contain `USER-HOLD` and not `INTERRUPTION_MARK`: the
  record quotes "USER-HOLD", so without that exclusion the edit turn's own request would be held
  too. [G9, adbb97]
  - `barge-in, chat.hold, then chat.send with edit words while held: the edit turn runs with a record`:
    - `chat.send "USER-HOLD list my notes"` is in flight;
    - wait until the fake endpoint has received the USER-HOLD request, and only then send
      `chat.hold`: before `brain.send` has started the turn, `holdForWords` returns `"none"`;
    - `chat.hold` → `"held"`;
    - `chat.send "no, the other folder"` → `held: "edit"`;
    - the next request the fake endpoint gets contains `INTERRUPTION_MARK` and
      `request, as they said it: "USER-HOLD list my notes"` (the line's head depends on the
      address setting) [pre-flight F11];
    - the events arrive in the order `hold held`, `hold settled edit`;
    - this asserts order, never milliseconds.
  - `closing the connection that sent chat.hold settles it link-closed`: a second client calls
    `chat.hold` and closes, and the first client's subscription sees `settled link-closed`.
  - `a timer said while held sets a real daemon timer and starts no turn` [G9, 63c502]: the one
    check of the real `runtime.ts` wiring into `createChatHoldHandlers` (the handler test's fake
    `handleFastVoiceUtterance` cannot catch the wrong function or options passed there). While
    held, spoken `chat.send "set a timer for 5 minutes"` → the daemon has exactly one timer, the
    reply is the timer's confirmation, and the fake endpoint receives no new request.
  - `attached keeps a queued chat.send on interrupt; embedded drops it`:
    - attached: A is held by USER-HOLD, B is queued, `chat.interrupt` → B's text still reaches the
      endpoint;
    - embedded (`scriptedBrain`): `send` A and B, `interrupt()` → B's ticket is `"dropped"`.
- [ ] **Step 2: Run** both files. They must FAIL.
- [ ] **Step 3: Implement** as specified above. Note `wc -l src/daemon/runtime.ts` before and after.
- [ ] **Step 4: Run** both files plus `tests/noUnreferencedModules.test.ts`,
  `tests/p3ArchitectureBoundaries.test.ts`, `tests/desktopDaemonAttach.test.ts`,
  `tests/queuedTaskDaemon.test.ts` and `tests/voiceStopAfterBargeIn.test.ts` (all PASS). `runtime.ts`
  must be shorter than before the task. Then typecheck and lint.
- [ ] **Step 5: Commit.** First refresh the README counts. The body gives both `runtime.ts` line
  counts. Subject: `feat(8b): attached, the daemon holds the work and decides when words arrive`.

### Task 12: On screen

**Files:**
- Modify: `src/renderer/src/conversation.ts`: `computeStatusPill` (~337), `Step`, `stepAnswer`,
  `stepAnswered`, and a new `settleWaiting`.
- Modify: `src/renderer/src/main.ts`:
  - `updateStatusPill` (~411);
  - `onBrainEvent` (~1823): the `hold` events, the `permission-resolved` reason, and `replyId` on
    thinking;
  - `LogEntry` (~838) and `entryInProgress`;
  - `entryElements` (~966), for the `.log-her` element;
  - `onVoiceEvent` (~2020), for `unspoken`.
- Modify: `src/renderer/src/style.css`, adding `.not-read-aloud` (small, sentence case,
  `color: var(--nebula)`).
- Test: `tests/conversation.test.ts`, extended.
- Test: `tests/interruptionHoldPage.test.ts`, new. Copy `openCompanionPage()` from
  `tests/helpers/rendererHarness.ts` as `tests/companionPageBadge.test.ts` uses it, with
  `page.push(channel, …)`, `settle()` and `until()`.

**Interfaces:**
- Produces:
  ```ts
  computeStatusPill(input: { …; held?: boolean }): StatusPillState;
  // after hands-off, before busy: { kind: "listening", label: "Paused, listening", showStop: true }
  interface Step { …; refusal?: "said-no" | "not-answered" | "spoke-over" }
  stepAnswer(step): string;  // spoke-over → "Not approved: you spoke over the question"
  stepAnswered(steps, id, allowed, pressed, reason?: "spoke-over"): Step[] /* existing return */;
  export function settleWaiting(waiting: SaidWaiting, how: HoldEnd, heldSince: number): void;
  ```
- `settleWaiting` (my call, so captions stay matched):
  - `words` removes the entries in both lists with `at >= heldSince`, which is the consumed work
    phrase;
  - `edit` keeps only the entries with `at >= heldSince`, because the brain dropped the older
    queued ones. Attached, it changes nothing: the daemon keeps queued `chat.send`s on an edit,
    so their captions must stay. [pre-flight F19]
  - every other outcome changes nothing.
- Renderer state:
  - `held` and `heldSince` are set from `hold` events, and `held` is cleared on `status idle`;
  - after a `hold settled edit`, the next `status thinking` calls `finishEntry()` first when
    `entryInProgress` exists: no `status idle` comes between the aborted answer and the edit turn,
    so without this the interrupted reply never gets a log element and its "Not read aloud" mark has
    nowhere to go. Only after an edit, so other logging is unchanged. Page test: `an edited reply is
    logged and carries the mark`: thinking r1, text, `hold held`, `hold settled edit`, `unspoken r1`,
    thinking r2 (no idle) → r1's `.log-her` exists and holds the mark. [pre-flight F2]
  - `entryInProgress.replyId = event.reply`;
  - the `.log-her` element gets `dataset.replyId`;
  - `unspokenReplies: Set<string>` is capped at the newest 50.
  - The mark sits under the reply text, placed as the `.caution` note is: after the reply div and
    any `.caution`, and before `.log-meta` (the time and Copy button), never after them. [G9, d9bb79]
  - The `unspoken` voice event adds the id to the set, and inserts
    `<p class="not-read-aloud">Not read aloud</p>` before the `.log-meta` of the matching `.log-her`
    element (found by iterating and comparing `dataset.replyId`), once only.
  - `entryElements` adds the mark, after the caution and before `meta`, when its id is already in
    the set. `renderLog` rebuilds through `entryElements`, so the live path and the rebuild path
    must never both add it. The mark goes only on the `.log-her` element, never on the balloon.

- [ ] **Step 1: Write the failing tests.**
  `tests/conversation.test.ts`:
  - `the pill shows Paused, listening while held, over thinking and listening`: `held` + `busy` +
    `voiceState: "hearing"` → label "Paused, listening" and `showStop: true`.
  - `after release the pill shows Thinking`.
  - `hands off still outranks held`.
  - `a step denied because he spoke over it reads Not approved: you spoke over the question`.
  - `settleWaiting drops the consumed work phrase on words and keeps only the edit on edit`.

  `tests/interruptionHoldPage.test.ts`:
  - `the Not read aloud mark is on the right reply's element`:
    - replies `r1` and `r2` (thinking with `reply`, text, idle), then `unspoken r1` → the mark is only
      inside `r1`'s `.log-her`;
    - `unspoken r3` arriving before `r3`'s entry is finished → the mark is on `r3` once it renders.
  - `the mark sits right before the time and Copy line, and appears once after a re-render`
    [G9, d9bb79]: after `unspoken r1`, the mark is the element immediately before `r1`'s
    `.log-meta` (also when `r1` has a `.caution`); after a `renderLog` re-render, `r1`'s `.log-her`
    holds exactly one `.not-read-aloud`.
  - `the pill reads Paused, listening while held and Thinking after release`.
  - `a spoken-over approval shows its step text`.
- [ ] **Step 2: Run** both files. They must FAIL.
- [ ] **Step 3: Implement** as specified above.
- [ ] **Step 4: Run** both files plus `tests/companionPage*.test.ts` and `tests/hologramMode.test.ts`
  (all PASS). Then typecheck and lint.
- [ ] **Step 5: Commit.** First refresh the README counts. Subject:
  `feat(8b): show the pause, and mark replies she did not finish reading`.

### Task 13: Docs and the full check

**Files:**
- Modify: `CHANGELOG.md`, adding an entry under `## [Unreleased]` → `### Added`.
- Modify: `docs/superpowers/specs/2026-12-13-interruption-edit-design.md`, filling in
  `## Decisions made while building`.
- Modify: `README.md`, but only through the script.

- [ ] **Step 1: CHANGELOG entry**, in the plain style of the entries around it. It covers:
  - speech stops at once, and the work waits for his words;
  - "stop" still stops everything, "keep working" lets the work go on unread, and anything else
    becomes an edit that knows what was done;
  - a cough or noise costs nothing: she picks up from the next sentence, and gives up after a second
    no-words pause in one reply;
  - "stop reading" or "stop talking" only silences her;
  - talking over a question closes it as "Not approved: you spoke over the question", and she may
    ask again;
  - "Paused, listening" on the pill, and "Not read aloud" under a reply she did not finish;
  - it works the same when attached to the background service.

  Limits for now:
  - reminders, announcements and screen-watch notices still stop outright;
  - background jobs are never held;
  - voice satellites keep the old behaviour;
  - approvals are still answered only by a click or the phone;
  - there is no Turn X-Ray row for pauses yet, though the trace records them.
- [ ] **Step 2: Fill in the spec's "Decisions made while building"** from the SDD ledger's rulings
  (`.superpowers/sdd/2026-12-13-interruption-edit/progress.md`, including the pre-flight rulings).
  One line each.
- [ ] **Step 3: Full check:**
  - `node scripts/check-doc-counts.mjs --write`, then `node scripts/check-doc-counts.mjs`;
  - `npm run typecheck`;
  - `npm run lint`;
  - `npm test`;
  - `npm run test:e2e`;
  - `npm run prompt-size -- --ci`;
  - `wc -l src/daemon/runtime.ts` (shorter than at the base), and
    `wc -l src/daemon/handlers/chatHoldHandlers.ts` (≤ 1,750).
  Every one must pass. "Skipped" is not "passed": state any skip and its reason.
- [ ] **Step 4: Independent review.** Run `feature-dev:code-reviewer` on the branch diff against
  `origin/next`, with the Review Focus list. Fix the high-priority findings, and re-run Step 3.
- [ ] **Step 5: Commit.** Subject: `docs(8b): changelog, counts and the decisions made while building`.
