# Phase 7b: per-turn time budget — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cap how long a turn keeps starting tool calls, then have her answer with what she has, offer to
finish in the background, and run the rest as a job he can see and cancel.

**Architecture:** A pure `TurnBudget` (new `src/core/turnBudget.ts`) is created per originating message
and held on the Brain across its corrections and continuations. It is consulted at two seams: `gate()`
in agentTools.ts (every backend, before the step limit) and the shared tool loop before each step. A
second call after a decline aborts the in-process prompt alone and queues one tool-free wrap-up. A
spoken or typed stop leaves a 2-minute offer; "carry on" queues a chat job through a new handler-module
function, and the brain announces the job's end.

**Tech Stack:** TypeScript (strict, `erasableSyntaxOnly`), Electron main/renderer, node-llama-cpp 3.22.3,
Vitest, ESLint strict, Prettier width 100.

**Spec:** `docs/superpowers/specs/2026-12-13-turn-budget-design.md` (aa764c8c). Group decisions G4 and G5
on `.claude/coordination/BOARD.md` (untracked, primary checkout) are binding; the spec cites them as
(G4.n).

## Global Constraints

- Execution base: the 7a branch (`feat/hearing-timeline`) merges into `next` first; merge `origin/next`
  into this branch before Task 1 (pre-flight). Task 7 edits files 7a rewrote.
- Defaults, exact: spoken 20 000 ms; typed 120 000 ms; event 30 000 ms; away 600 000 ms. Offer lapse
  120 000 ms after her wrap-up reply ends. `queue:` turns: no budget.
- Kind precedence, first match wins: taskId starts `queue:` → none; away → away; event and not a
  correction → event; spoken → spoken; otherwise typed.
- The clock starts at the turn's first gated tool call; that call always goes ahead. Every wait inside
  `askUserDecision` is excluded. `remember` is never checked and does not start the clock.
- Elapsed time uses a monotonic clock (`performance.now`), injected; `stoppedAt` uses `Date.now`
  (7a's base), injected. No environment sniffing; no wall-clock bounds in tests.
- A budget never stops a running tool call or a `workflow:` call. The workflow step executor's ToolHost
  (workflowRunner.ts ~4826) never gets a budget; no module-level budget exists.
- Decline result, exact: `That failed: there is no time left in this reply to start this. Stop using
  tools now and answer with what you have: say what you found and what you did not get to. Do not end
  with a question.`
- Wrap-up prompt, exact: `You are out of time for this reply. Do not call any more tools. Say briefly
  what you found and what you did not get to. Do not end with a question.`
- Offer line, exact: `Say “carry on” if you want me to finish it in the background.`
- Confirmation, exact: `Carrying on in the background. You can watch or cancel it in Background jobs.`
  If the job cannot be queued: `That failed: I couldn't start it in the background.`
- Carry-on phrases (whole message, case-insensitive, trailing `.!,` ignored, optional leading her name
  and/or "please", optional trailing "please"/"thanks"): `carry on`, `keep going`, `go ahead`,
  `continue`, `finish it`, `do it`, each also with a leading `yes`/`yeah`. Bare "yes"/"sure"/"ok" do
  **not** match (my call, building on d9bb79's G5 condition that the offer names its words: a "yes" to
  some other question can never start a job).
- Budgets are opt-in: Brain default none; `AstraDaemonOptions.turnBudgets?: TurnBudgetLimits`, absent =
  none; only main/index.ts (~2768) and cli/index.ts (~2778, the `astra daemon start --foreground` site) pass
  `DEFAULT_TURN_BUDGETS`. The standalone one-shot CLI daemon (`withStandaloneDaemon`) gets none (Ruling R21).
- src/daemon/runtime.ts: at most 4 new lines (5,493 now; cap 5,500 in noUnreferencedModules.test.ts:34
  and p3ArchitectureBoundaries.test.ts:16). Handler modules stay under 1,750 lines.
- `ownerWords` and the taint snapshot are never on `SendOptions`, `AgentJobSpec` or any wire type; only
  the brain's own offer path sets them.
- Labels: mission-control panel title `Background jobs`; conversation chip `Background job` /
  `${n} background jobs`.
- Local only; no new outside services. Never touch voiceCloneStudio.ts or `setReferenceClip`. Tests
  reach loopback only and never read real user data dirs or the OS keyring.
- runTurn placement (3cfb4f, 3a98d3, G6): set `turnBudget` beside `turnAway` (~2055); never insert
  between `this.abort = new AbortController();` and the line after it, or between `this.abort = null;`
  and the line after it (avatar part 1 puts `resetPresenceTurn()` there); keep it outside memory
  provenance's turn-start push `if`. Expect textual conflicts with `feat/memory-provenance` beside
  `userAddress` in `ToolHost` and `toolHost()`; the second branch to land resolves them.
- Prettier: only lines you change (several touched files are unformatted on next). Lint, typecheck,
  focused tests, then the full unit suite. README counts via `node scripts/check-doc-counts.mjs --write`
  when the number of test files changes.

## Review Focus

1. The machine sleeps or the wall clock jumps mid-turn: elapsed must not jump, and `usedMs` is never
   negative (Task 1 test `elapsed uses the monotonic clock and never goes negative`).
2. He says "yes" to a question at the end of an ordinary turn: no job starts, because no offer is
   pending and bare "yes" never matches (Task 6 test `yes without a pending offer is a normal turn`).
3. He says "carry on" after the offer lapsed (over 2 minutes, or after another message): normal turn,
   no job (Task 6 test `a lapsed offer starts nothing`).
4. He barges in after a stop (turn signal aborted): no wrap-up correction, no offer line, no pending
   offer (Task 3 test `an aborted turn after a stop queues no wrap-up and no offer`).
5. Two budget-stopped turns in a row: only the newest offer is pending, and "carry on" starts one job
   for it (Task 6 test `only the newest offer is pending`).

---

### Task 1: The budget module

**Files:**
- Create: `src/core/turnBudget.ts`
- Test: `tests/turnBudget.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type TurnBudgetKind = "spoken" | "typed" | "event" | "away";
  export type TurnBudgetLimits = Readonly<Record<TurnBudgetKind, number>>;
  export const DEFAULT_TURN_BUDGETS: TurnBudgetLimits; // values in Global Constraints
  export const OFFER_LAPSE_MS = 120_000;
  export type CallVerdict = "go" | "decline" | "stop";
  export interface TurnBudget {
    readonly kind: TurnBudgetKind;
    readonly limitMs: number;
    noteCallStarting(tool: string): CallVerdict;
    shouldWrapUp(): boolean;
    pause(): void;
    resume(): void;
    usedMs(): number;
    isStopped(): boolean;
    stoppedAt(): number | null;
    notStarted(): readonly string[];
    onStop(listener: () => void): () => void;
  }
  export function createTurnBudget(o: { kind: TurnBudgetKind; limitMs: number;
    now?: () => number; wallNow?: () => number }): TurnBudget;
  export function budgetKindOf(m: { event: boolean; correction?: boolean; spoken: boolean;
    away?: boolean; taskId?: string }): TurnBudgetKind | null;
  export const BUDGET_DECLINE_RESULT: string;   // exact text in Global Constraints
  export const BUDGET_WRAP_UP_PROMPT: string;   // exact
  export const BUDGET_OFFER_LINE: string;       // exact
  export const CARRY_ON_CONFIRMATION: string;   // exact
  export const CARRY_ON_FAILED: string;         // exact
  export function matchesCarryOn(text: string, herName?: string): boolean;
  ```

Semantics: `noteCallStarting` starts the clock on its first call and returns "go". Afterwards: if already
stopped → record the tool in `notStarted`, fire `onStop` listeners, return "stop". Else if
`usedMs() > limitMs` → record, mark stopped, set `stoppedAt` from `wallNow`, return "decline". Else "go".
`shouldWrapUp()` is true when stopped, or when started and over the limit (then it marks stopped and sets
`stoppedAt`). `pause`/`resume` nest by count; paused time is not counted. Defaults: `now` =
`performance.now`, `wallNow` = `Date.now`. Closure or class without parameter properties.

- [ ] **Step 1: Write the failing tests** in `tests/turnBudget.test.ts`, with a fake clock:
  - `the first call always goes ahead and starts the clock` — limit 1 000; advance 5 000 before the first
    call → "go"; `usedMs()` is 0 right after.
  - `a call past the limit is declined, then the next one stops` — go; advance 1 001 → "decline"; next
    → "stop"; `notStarted()` equals both tool names; `isStopped()` true; `stoppedAt()` equals the fake
    wall clock at the decline; an `onStop` listener fired exactly once (on "stop").
  - `paused time is not counted` — go; pause; advance 10 000; resume; advance 500 → "go"; nested
    pause/pause/resume still paused.
  - `shouldWrapUp is false before the first call and true past the limit` — and it marks stopped.
  - `elapsed uses the monotonic clock and never goes negative` — monotonic clock moves backwards by
    5 000 → `usedMs()` is ≥ 0; the wall clock jumping forward changes nothing.
  - `budgetKindOf follows the precedence` — queue taskId → null; away+spoken → "away"; event (not a
    correction) → "event"; spoken → "spoken"; typed → "typed"; a correction falls through to spoken/typed.
  - `DEFAULT_TURN_BUDGETS has the agreed values` — exact numbers; `OFFER_LAPSE_MS` 120 000.
  - `the decline result reads as a failure` — starts with "That failed:" and equals the exact text.
  - `matchesCarryOn takes only the named phrases` — true: "carry on", "Carry on.", "yes, keep going",
    "Astra, go ahead please" (herName "Astra"), "please finish it"; false: "yes", "sure", "ok", "carry
    on with the email and also check X", "", "no".
- [ ] **Step 2: Run** `npx vitest run tests/turnBudget.test.ts` — FAIL (module missing).
- [ ] **Step 3: Implement** `src/core/turnBudget.ts` per the Interfaces block.
- [ ] **Step 4: Run** the test file — PASS. `npx tsc --noEmit -p .` and `npx eslint src/core/turnBudget.ts tests/turnBudget.test.ts` — clean.
- [ ] **Step 5: README counts** (`node scripts/check-doc-counts.mjs --write`, then without `--write`) and
  commit: `feat(7b): a per-turn time budget that only declines to start calls`.

### Task 2: Seam 1 — the gate, the turn host, ask waits, ownership

**Files:**
- Modify: `src/core/agentTools.ts` (`ToolHost` ~252-380; `gate()` ~588, before the step check ~642)
- Modify: `src/core/brain.ts` (`BrainDeps` ~184; `runTurn` reset block ~2050-2092; `toolHost()`
  ~4498-4764; `askUserDecision` ~4787)
- Test: `tests/turnBudgetBrain.test.ts` (new; reuse the fake-session rig pattern of
  `tests/followThrough.test.ts` `rig()` ~21), `tests/turnBudgetWorkflow.test.ts` (new)

**Interfaces:**
- Consumes: Task 1 exports.
- Produces: `BrainDeps.turnBudgets?: TurnBudgetLimits`; `BrainDeps.budgetClock?: { now(): number;
  wallNow(): number }` (tests only; production omits it); `ToolHost.turnBudget?(): TurnBudget |
  undefined`; Brain field `private turnBudget: TurnBudget | null` (set at `runTurn` only when
  `!message.correction`, from `budgetKindOf(message)` and `deps.turnBudgets`; kept as is for corrections
  and continuations, exactly as `turnAway` is kept at ~2055).

- [ ] **Step 1: Write the failing tests** (`tests/turnBudgetBrain.test.ts`, fake clock via `budgetClock`):
  - `no budget unless deps.turnBudgets is given` — a spoken turn whose handlers run past 20 s of fake
    time: every call executes.
  - `a spoken turn declines a call past its limit with the failure text` — first handler "go" (executes),
    advance 20 001, second handler returns `BUDGET_DECLINE_RESULT`, its tool did not run, and the audit
    records "refused".
  - `remember is never declined` — after a decline, `remember` still saves.
  - `time waiting on his answer is not counted` — a call that asks (`askUserDecision`) and is answered
    after 60 s of fake time, then the next call within budget → "go".
  - `the budget carries into a correction` — a correction turn queued after the stop gets the same
    budget (its first call is declined, not given a fresh clock).
  - `typed, event and away turns get their own limits` — one check each at limit−1 / limit+1.
  - `tests/turnBudgetWorkflow.test.ts`: `a saved task's second step runs although the turn's budget ran
    out during the first` — run a 2-step workflow through the daemon workflow step executor while the
    calling turn's budget expires during step 1; both steps execute, and the executor's host has no
    `turnBudget` (f7dfc8, G4.1).
- [ ] **Step 2: Run** both files — FAIL.
- [ ] **Step 3: Implement.** In `gate()`, after the `audit` closure and before `maxSteps`: skip when
  `toolName === TOOLS.remember`; else `const verdict = host.turnBudget?.()?.noteCallStarting(toolName)`;
  on "decline" or "stop" → `audit("refused", "refused", "turn time budget reached")` and return
  `BUDGET_DECLINE_RESULT`. In `toolHost()`, add `turnBudget: () => this.turnBudget ?? undefined` (anchor
  beside `step:`; stay out of any presence members). In `askUserDecision`, `this.turnBudget?.pause()` at
  entry and `resume()` in a `finally` (anchor on the method itself).
- [ ] **Step 4: Run** both files and `tests/followThrough.test.ts`, `tests/agentTools*.test.ts` — PASS;
  typecheck and lint clean.
- [ ] **Step 5: Commit** `feat(7b): decline new tool calls past the turn's time budget`.

### Task 3: The in-process stop and the wrap-up

**Files:**
- Modify: `src/core/brain.ts` (prompt call ~3131-3195; follow-through/empty-retry ~3200-3377;
  auto-continuation ~3384-3418; the no-tools predicate ~2290 and ~2730; `QueuedMessage` ~392)
- Test: `tests/turnBudgetBrain.test.ts`

**Interfaces:**
- Consumes: Task 2's `turnBudget` field.
- Produces: `QueuedMessage.wrapUp?: boolean`; a single helper `offersNoTools(message: QueuedMessage):
  boolean` (true for `event && !correction`, `emptyRetry && emptyRetryHadTools`, or `wrapUp`) used at
  both predicate sites. No new error line: if the wrap-up turn itself fails, the existing turn catch
  (`plainTurnError`, from #50) words it.

- [ ] **Step 1: Write the failing tests:**
  - The fake session behaves as LlamaChatSession 3.22.3 does on an abort inside a handler with
    `stopOnAbortSignal`: it resolves with the partial text, drops the in-flight call's result, and does
    not throw (63c502, G6).
  - `a model that obeys the decline answers once: no wrap-up correction` — after the decline the model
    answers in text and the prompt returns normally: no correction is queued (d9bb79, G6).
  - `a model that ignores the decline ends within one extra generation` — the fake session calls a
    second and a third tool after the decline: the third call returns the decline, the prompt's signal is
    aborted (the turn's own signal is not), exactly one wrap-up correction runs, and it is offered no
    tools (`functions` is `{}`) with `BUDGET_WRAP_UP_PROMPT` as its text.
  - `a stop from inside a handler returns without throwing` — the handler-triggered abort resolves the
    turn normally; a trace is emitted.
  - `no declined call reads as done` — after a stop, a reply claiming the declined action is caught by
    follow-through (the decline is in the brain's own records, though the session never saw it).
  - `a budget stop replaces the empty-reply retry` — empty partial reply after a stop → only the wrap-up
    is queued, not an `emptyRetry`.
  - `follow-through findings fold into the one wrap-up` — when follow-through would queue a correction
    after a stop, exactly one correction is queued and its text contains both the correction's text and
    the wrap-up prompt.
  - `a budget-stopped turn never auto-continues` — a typed turn that hits both the budget and the step
    limit queues no continuation.
  - `an aborted turn after a stop queues no wrap-up and no offer` (Review Focus 4).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Register `this.turnBudget?.onStop(() => { endedByBudget = true;
  promptController.abort(); })` for the prompt's lifetime (unsubscribe after it returns), the same
  prompt-only abort as the malformed-parameter guard (~3185). After the prompt, if `!signal.aborted` and
  either `endedByBudget` or the budget is stopped with an empty reply: queue one correction
  (`event: true, correction: true, wrapUp: true`, spoken, taskId, ticket and the same copied fields as
  the empty-retry push ~3362) with text `BUDGET_WRAP_UP_PROMPT`, merged with any follow-through
  correction text; skip the empty-retry. Add `&& !this.turnBudget?.isStopped()` to the continuation gate.
  Replace both no-tools predicates with `offersNoTools(message)`.
- [ ] **Step 4: Run** the file plus `tests/followThrough.test.ts`, `tests/sharedToolLoop.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(7b): after a second call past the budget, end the prompt and wrap up`.

### Task 4: Seam 2 — the shared tool loop

**Files:**
- Modify: `src/core/sharedToolLoop.ts` (`SharedToolLoopOptions` ~117-149, step loop ~340-341, wrap-up
  ~430-446, `SharedToolLoopResult` ~151-158)
- Modify: `src/core/openaiBackend.ts` (`ChatSessionPromptOptions` ~938-967, call ~1459),
  `src/core/llamaServerBackend.ts` (~2828), `src/core/providers/anthropic.ts` (~180),
  `src/core/providers/gemini.ts` (~171), `src/core/providers/mlx.ts` (~116)
- Modify: `src/core/brain.ts` (pass the option in the `session.prompt` call ~3144-3170)
- Test: `tests/sharedToolLoop.test.ts`

**Interfaces:**
- Produces: `SharedToolLoopOptions.shouldWrapUp?: () => boolean`;
  `ChatSessionPromptOptions.turnTimeBudget?: { shouldWrapUp(): boolean }` (not `budgets`, which is the
  thought-token budget); `SharedToolLoopResult.endedBy?: "budget"`.

- [ ] **Step 1: Write the failing tests** in `tests/sharedToolLoop.test.ts` (existing
  `runSharedToolLoop` harness ~166):
  - `the loop wraps up with the budget prompt once shouldWrapUp is true` — true before step 2: no further
    tool step; one wrap-up step with `allowTools: false`; `appendWrapUpPrompt` got
    `BUDGET_WRAP_UP_PROMPT`; `endedBy` is "budget".
  - `shouldWrapUp is not consulted before the first step`.
  - `a tool error still goes through the error branch unchanged` — an existing tool-error case still
    passes with `shouldWrapUp` supplied and false.
  - `the OpenAI-compatible session forwards turnTimeBudget` — via the existing SSE fake (~251), the
    loop wraps up when the option says so.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Beside the abort check, from step 1 on: `if (options.shouldWrapUp?.())`
  → set a budget flag and leave the step loop; the existing wrap-up block runs with
  `BUDGET_WRAP_UP_PROMPT` when the flag is set (else `CLOSING_WRAP_UP_PROMPT`). The tool-error branch
  (~400) is untouched. Each of the five backends forwards `options.turnTimeBudget?.shouldWrapUp` as
  `shouldWrapUp`. Brain passes `turnTimeBudget: this.turnBudget ?? undefined` (inside the existing
  `as Record<string, unknown>` spread, since node-llama-cpp ignores unknown options).
- [ ] **Step 4: Run** `tests/sharedToolLoop.test.ts` and the backend test files it covers — PASS.
- [ ] **Step 5: Commit** `feat(7b): the shared tool loop wraps up when the turn budget runs out`.

### Task 5: The trace and the daemon opt-in

**Files:**
- Modify: `src/core/trace.ts` (`TurnTrace` ~61-104), `src/core/brain.ts` (trace build ~3754-3806)
- Modify: `src/daemon/runtime.ts` (`AstraDaemonOptions` ~381; the `new Brain({` deps ~3798) — ≤ 2 lines
- Modify: `src/main/index.ts` (~2757), `src/cli/index.ts` (~533, ~2775)
- Test: `tests/turnBudgetBrain.test.ts`, `tests/turnBudgetWiring.test.ts` (new), `tests/trace.test.ts`

**Interfaces:**
- Produces: `TurnTrace.budget?: { kind: TurnBudgetKind; limitMs: number; usedMs: number; stoppedAt:
  number; notStarted: string[] }`, present only on budget-stopped turns;
  `AstraDaemonOptions.turnBudgets?: TurnBudgetLimits`.

- [ ] **Step 1: Write the failing tests:**
  - `a budget-stopped turn's trace says so` — `trace.budget` has kind, limit, used (≥ limit), the
    wall-clock `stoppedAt` and the not-started tool names; an unbudgeted turn has no `budget` key.
  - `training export never carries the budget` (`tests/trace.test.ts`) — `correctedPairs`,
    `cleanExamples`, `cleanNoToolExamples` outputs have no `budget` key.
  - `tests/turnBudgetWiring.test.ts`: `a daemon built without turnBudgets gives its brain none` (construct
    `new AstraDaemon({...})` as existing daemon tests do and drive one spoken multi-tool turn: the host's
    `turnBudget?.()` is undefined during the turn, every call runs, the trace has no `budget` key; no
    time passes and no test-only hook is added (adbb97, G6)); `each production site passes DEFAULT_TURN_BUDGETS`
    — source-text checks on main/index.ts and both cli/index.ts sites (no importable seam, as in 7a's
    hearingWiring test).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Add the field to the trace literal only when stopped. In runtime.ts add the
  option field and pass `turnBudgets: this.options.turnBudgets` into the Brain deps (≤ 2 lines). The
  three production sites pass `turnBudgets: DEFAULT_TURN_BUDGETS`.
- [ ] **Step 4: Run** the files, `tests/noUnreferencedModules.test.ts`,
  `tests/p3ArchitectureBoundaries.test.ts` — PASS; `wc -l src/daemon/runtime.ts` ≤ 5,495.
- [ ] **Step 5: README counts** and commit `feat(7b): trace budget stops; budgets on only in the app and CLI`.

### Task 6: The offer, "carry on", the background job and its report

**Files:**
- Modify: `src/core/brain.ts` (`BrainDeps`; `QueuedMessage`; `runTurn` near the hands-off short-circuit
  ~2160; turn end; a taint snapshot near the snapshot helper ~1030-1070; `announce` ~1250)
- Modify: `src/daemon/handlers/agencyMissionHandlers.ts` (new `continueInBackground` beside
  `runQueuedTask` ~650)
- Modify: `src/daemon/runtime.ts` (one line: the Brain dep; plus at most one to give the handler the
  queue if it lacks `getAgentQueue`)
- Test: `tests/turnBudgetOffer.test.ts` (new), `tests/turnBudgetJob.test.ts` (new)

**Interfaces:**
- Consumes: Tasks 1-5.
- Produces:
  ```ts
  // BrainDeps
  continueInBackground?(job: { title: string; task: string },
    onSettled: (o: { status: "done" | "failed" | "cancelled"; output?: string; error?: string;
      readOutsideText: boolean }) => void): Promise<{ id: string; title: string } | null>;
  // QueuedMessage (internal, never on SendOptions)
  ownerWords?: string;
  ```
  Brain fields: `pendingOffer: { words: string; done: string; endedAt: number } | null`;
  `continuations: Map<string, { ownerWords: string; taint: TaintSnapshot }>`.

Behaviour: at the end of the turn that gives the final answer to a budget-stopped spoken or typed
message (the wrap-up correction when one ran; otherwise the stopped turn itself — the model obeyed the
decline, or the shared loop wrapped up) with
`notStarted().length > 0` and `!signal.aborted`: push `BUDGET_OFFER_LINE` into the reply stream and set
`pendingOffer` (his original words; `done` = the calls that ran, one line each: tool name and a short
result summary; `endedAt` = wall clock). At the start of `runTurn` for a non-event, non-correction,
non-away, non-`queue:` message: if `pendingOffer` is set, not older than `OFFER_LAPSE_MS`, and
`matchesCarryOn(text, herName)` (her configured name) → short-circuit like the hands-off line (`openReply`, push, `flush`,
return): call `continueInBackground({ title: words.slice(0, 80), task: words + "\n\nAlready done:\n" +
done + "\n\nCarry on from there. Do not redo a change that already went through." }, onSettled)`; on an
id, store `continuations.set(id, { ownerWords: words, taint: snapshot })` and say
`CARRY_ON_CONFIRMATION`, else `CARRY_ON_FAILED`. Any other such message clears `pendingOffer` first.
When a turn starts with taskId `queue:<id>` and `continuations.has(id)`: OR the snapshot into the
Brain's latches (readOutsideText, visualTaint, audioTaint, contextPulseTaint, mcpTaint — use the
existing field names) and set `message.ownerWords`. `onSettled`: done/failed → `announce()` a one-line
report naming the job title and its output or error (≤ 300 chars), `outsideText` when the job or the
snapshot read outside text; cancelled → nothing; delete the map entry either way. The handler function
enqueues `{ title, task, idempotent: false, run: ({ job, signal, noteOutsideText }) =>
runQueuedTask(task, signal, job.id, noteOutsideText) }` with **no** `payload.task` (so restart recovery
cannot re-run it without its context), subscribes `queue.onEvent` for that job id, calls `onSettled` on
done/failed/cancelled and unsubscribes; returns null when the queue is null or enqueue throws.

- [ ] **Step 1: Write the failing tests** (`tests/turnBudgetOffer.test.ts`, fake clock and a fake
  `continueInBackground`):
  - `a spoken stop ends with the offer line` and `a typed stop ends with the offer line`; `an event or
    away stop has no offer`; `a model that obeys the decline answers once and its reply ends with the
    offer line` (d9bb79, G6).
  - `no save offer on a budget-stopped turn` — only if saved tasks (`shouldOfferSave(` in brain.ts) is on
    next when this task runs; otherwise f7dfc8 adds the guard and its test in their merge (G6).
  - `carry on queues one job with his words and what was done` — title and task as specified; the reply
    is `CARRY_ON_CONFIRMATION`; no model generation ran for that message.
  - `yes without a pending offer is a normal turn` (Review Focus 2).
  - `a lapsed offer starts nothing` — after 120 001 ms, and after an intervening other message
    (Review Focus 3).
  - `only the newest offer is pending` (Review Focus 5).
  - `events, away messages and queue turns neither answer nor clear the offer`.
  - `a failed enqueue says so` — null → `CARRY_ON_FAILED`.
  - `the job's turn carries his words and the turn's taint, even after a new conversation` — offer after
    outside text → carry on → `newConversation()` → the `queue:<id>` turn has `ownerWords` and
    `readOutsideText` set (f7dfc8, G5).
  - `a finished or failed job is announced; a cancelled one is not`.
  - `tests/turnBudgetJob.test.ts` (real `AgentQueueManager`): `continueInBackground enqueues a chat job
    and reports how it settled`; `an external job spec carrying ownerWords arrives without it` — enqueue
    through the `queue.enqueue` RPC path with an extra `ownerWords` property; the resulting job and its
    turn have none (3a98d3, G5); `an offer job is not re-run after a restart` — recover the durable
    record; no runner is rebuilt.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** per Behaviour. runtime.ts: the Brain dep line
  (`continueInBackground: (job, onSettled) => this.agencyMission.continueInBackground(job, onSettled),`
  or the equivalent handle) and, only if needed, the queue getter for the handler.
- [ ] **Step 4: Run** both files, `tests/workflowQueueWiring.test.ts`, the agent queue tests,
  `tests/noUnreferencedModules.test.ts`, `tests/p3ArchitectureBoundaries.test.ts` — PASS; runtime.ts
  ≤ 5,497 lines in total.
- [ ] **Step 5: README counts** and commit `feat(7b): offer to carry on in the background, and report back`.

### Task 7: Turn X-Ray line and the "Background jobs" name

**Files:**
- Modify: `src/main/settingsHandlers/companionSoulIpc.ts` (the `settings:turn-xray-diagnostics` handler,
  as rewritten by 7a), `src/renderer/src/settings/turnXrayPanel.ts` (snapshot type and render),
  `src/renderer/src/settings/phase3Panels.css`
- Modify: `src/renderer/src/mission-control/agentQueue.ts` (~48), `src/renderer/src/conversation.ts` (~377)
- Test: `tests/p3ControlCenterUi.test.ts`, `tests/p3IntegrationWiring.test.ts`, `tests/uxPolish.test.ts` (~208)

**Interfaces:**
- Produces: `TurnXrayDiagnosticsSnapshot.budgetStop?: { kind: TurnBudgetKind; limitMs: number; usedMs:
  number; notStarted: string[] } | null` — from the latest turn's trace (7a's latest-turn rule) when it
  has `budget`; null otherwise.

- [ ] **Step 1: Write the failing tests:**
  - `the budget line shows only on a budget-stopped latest turn` — text exactly `Stopped at the time
    budget: 20 s for a spoken turn, 21.4 s used` (limit in whole seconds, used to one decimal; kind words:
    spoken turn / typed turn / turn she started / turn while you were away); the element uses the
    `--beacon` colour class and the seconds sit in a `--font-code` span; its details list `Not started:`
    and the tool names; absent when `budgetStop` is null.
  - the handler test: a latest user trace with `budget` yields `budgetStop`; an older one does not.
  - `uxPolish`: the chip reads `Background job` for one job and `3 background jobs` for three; the panel
    title is `Background jobs`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** with theme.css tokens only, sentence case, no all-caps (d9bb79's 7a
  conventions). The `--beacon` rule must not lose to a later rule of equal specificity: use a compound
  selector (the 7a lesson). The panel's "New background agent task..." placeholder and its aria-label
  say "background job" instead (d9bb79, G6). Ruling (to G6): v1 does not show "Carried on in the background" in the row. The
  carry-on message is a short-circuit turn that emits no trace, so there is nothing to link the stopped
  turn to its job without new plumbing. The job is still listed in Background jobs under his words.
- [ ] **Step 4: Run** the three files — PASS; typecheck and lint clean.
- [ ] **Step 5: Commit** `feat(7b): show budget stops in Turn X-Ray; one name for background jobs`.

### Task 8: Docs and the full check

**Files:**
- Modify: `CHANGELOG.md` ([Unreleased] → Added, line ~8), `README.md` (counts only),
  `docs/superpowers/specs/2026-12-13-turn-budget-design.md` (append a "Decisions made while building"
  section listing each ruling from the ledger)

- [ ] **Step 1:** One CHANGELOG entry: what the budget does by turn type, that it never stops a running
  call or a saved task, the "carry on" offer and Background jobs, and that it is off unless the app or CLI
  turns it on.
- [ ] **Step 2: Run** `node scripts/check-doc-counts.mjs`, `npm run typecheck`, `npm run lint`,
  `npm test`, `npm run test:e2e` — all pass (a timing test that fails only under load is re-run alone and
  noted). `wc -l src/daemon/runtime.ts` ≤ 5,497.
- [ ] **Step 3: Commit** `docs(7b): changelog and build decisions`.
