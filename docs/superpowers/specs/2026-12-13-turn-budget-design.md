# Phase 7b: a per-turn time budget — design

Status: proposed to the sessions' group (G5), 2026-12-13; revised with the G5 answers. The owner is away; under his standing rule,
design calls are made by the sessions as a group (board rule 7). G4 on the coordination board holds the
13 agreed conditions this design implements; each is cited as (G4.n).

## Why

His phase-7 brief (from the 2026-12-11 outside review) asks for responsiveness: a long tool-using reply
should not keep him waiting without limit. Today nothing limits a turn's wall-clock time: there are only
14 tool steps, `MAX_REPLY_TOKENS` 8192 and the 10-minute command timeout. On a spoken turn, a slow
chain of lookups leaves him listening to silence. Phase 7a (the hearing timeline) now measures when he
hears her; 7b caps how long she keeps working before she answers with what she has.

## Goals

- Each turn gets a time budget by interaction type. When it runs out she **stops starting new tool
  calls**, answers with what she has, says what she did not get to, and (spoken) offers to finish it in
  the background.
- It works for every backend, including the default in-process node-llama-cpp brain.
- If he says yes, the rest runs as a background job he can see and cancel.
- The trace and Turn X-Ray show when a turn stopped at its budget.

## Non-goals

- Stopping anything already running: a tool call, a saved-task run or a generation in progress is
  never cut (G4: f7dfc8's rule). The one exception is the in-process prompt after a second call
  following a decline (G4.11): that ends generation, never a tool call.
- Token budgets: `MAX_REPLY_TOKENS` and the 14-step limit stay as they are.
- A settings UI for the budgets. Values are BrainDeps/config defaults, tuned later against 7a's numbers.
- Budgets for background jobs (`queue:` turns), missions or saved-task step execution: jobs already have
  `timeoutMs`; saved tasks are never budgeted (G4.1, G4.10).

## Anti-goals (a failure even if it works)

- A declined call that reads as done: "I saved it" after a refusal (G4.3).
- A saved task cut between his OK and its deletions (G4.1).
- A spoken turn on a slow PC that loses its first and only call (G4.5).
- Tests that gain a hidden wall-clock bound (G4.6).
- A background job that inherits an approval, launders outside text, or flies the avatar around his
  screen (G4.8).

## Facts this design rests on (checked on next + 7a, 2026-12-13)

- The in-process brain calls `session.prompt(prompt, { functions, signal: promptController.signal,
  stopOnAbortSignal: true, … })` (brain.ts ~3131-3195) and **never runs `runSharedToolLoop`**; it ignores
  `maxToolSteps` and `beforeModelStep`. Only openaiBackend, llamaServerBackend and the
  anthropic/gemini/mlx providers use the shared loop.
- Every tool call of every backend goes through `guarded()` (agentTools.ts ~643), which already refuses
  past `host.maxSteps` with `TOOL_STEP_LIMIT_REFUSAL`.
- `promptController` can be aborted alone, without the turn's signal: the malformed-parameter guard
  does so (brain.ts ~3185). The prompt then returns its partial text and the normal turn end runs
  (follow-through, trace, taint sync).
- A correction is a new backlog turn: `runTurn` resets steps, toolsDone, the abort controller and the
  traced calls (brain.ts ~2067-2090). Corrections copy taskId, ticket, modelOverride, consent, dryRun.
- Tools are `{}` only for plain events (`event && !correction`) or `emptyRetry && emptyRetryHadTools`;
  that predicate is duplicated (brain.ts ~2290 and ~2730). There is no general "no tools" flag.
- `askUserDecision` (brain.ts ~4788) is the turn's only wait on him; every `host.ask` goes through it.
- Workflow steps run through their own ToolHost (workflowRunner.ts ~4826), with their own step count.
- Background chat jobs run as `brain.send` with `taskId: "queue:<jobId>"`, not away
  (agencyMissionHandlers.ts ~650); brain knows them by `isQueuedBackgroundTask` (~2905). Jobs have
  `timeoutMs`, `cancel()` and a Cancel button (mission-control/agentQueue.ts ~151). Approvals inside a
  job still go through `guarded()` → `host.ask`.
- Taint latches (readOutsideText, visualTaint, audioTaint, contextPulseTaint, mcpTaint…) are Brain-wide,
  not per turn, so a job's turn in the same Brain carries them.
- The shared loop's tool-free wrap-up (`allowTools: false` + `CLOSING_WRAP_UP_PROMPT`,
  sharedToolLoop.ts ~433-448) runs when steps are exhausted.
- After the #51 sync, `plainTurnError` / `TOO_LONG_TO_HOLD` live in src/core/contextFit.ts.
- runtime.ts is at 5,493 of its 5,500-line cap.

## Approaches considered

1. **A budget object checked at the call boundary (chosen).** A `TurnBudget` per originating message,
   checked in `guarded()` before the handler and in the shared loop before each step. It can only
   decline to start. It works for every backend because every call passes `guarded()`.
2. **Abort the turn's signal when time runs out (rejected).** Simple, but it ends the turn with no
   reply, skips the trace and follow-through, and can stop a tool call mid-run.
3. **A timer around `session.prompt` (rejected).** It stops generation at an arbitrary moment, possibly
   while a saved task waits between his OK and its deletions; it cannot act at a call boundary.

For the offer to continue:

- **A. A deterministic yes (chosen for v1).** While an offer is pending, his next message is matched
  against a short whole-message affirmative list. A match queues the job; anything else lets the offer
  lapse. Testable, and no small-model judgement in the loop.
- B. A `carry_on_in_background` tool offered only while an offer is pending (rejected for v1: a small
  model misreads "yes, but first…").
- C. Continue automatically (rejected: no job starts unless he answers, G4.13).

## Design

### The budget (`src/core/turnBudget.ts`, new)

- `createTurnBudget({ limitMs, kind, now })` → `TurnBudget` with:
  - `noteCallStarting(): "go" | "decline" | "stop"` — the first call starts the clock and always returns
    "go" (G4.5). Past the limit it returns "decline" for the first refused call and "stop" for any call
    after a decline (G4.11).
  - `pause()` / `resume()` — around every wait on him (G4.5); presence waits are not paused (G4.12).
  - `usedMs()`, `limitMs`, `kind`, `stoppedAt` (epoch ms, the same `Date.now()` base as 7a's record, G4.12),
    `notStarted: string[]` (tool names declined), `endedBy?: "budget"`.
- `now` is injected; production passes `Date.now` (G4.6).
- Kinds and defaults (G4 (b)): spoken 20 000 ms; typed 120 000 ms; `event` (she speaks first, not a
  correction) 30 000 ms; away 600 000 ms. `queue:` turns get no budget.
- Which kind a message gets, first match wins (my call): `queue:` task → none; away → away (a phone
  voice turn is away: he is not at the PC, and nobody there can answer an offer); event and not a
  correction → event; spoken → spoken; otherwise typed.
- Budgets are **opt-in** at every level (G4.6, as refined in G5 by adbb97). Brain's default is no budget.
  `AstraDaemonOptions` gains a field (for example `turnBudgets?: "config"`); absent means no budget. Only
  the three production construction sites pass it (main/index.ts ~2757, cli/index.ts ~533 and ~2775),
  with one test per site that it does. The ~195 test files that construct `new AstraDaemon({...})`
  directly need no edit, and new tests are safe by default. The option is read where the brain deps are
  built, aiming for 0 runtime.ts lines. Budget tests pass their own clock. No environment sniffing.

### Ownership and lifetime

- The budget belongs to the originating message, not to `Brain.steps`: `QueuedMessage.budget?` is set
  when the message's first turn starts and is copied into its corrections exactly as `ticket` is (so a
  correction neither gets a fresh budget nor loses the stop).
- Auto-continuations (`continuation`/`continuationIndex`, brain.ts ~3384) carry the same budget, and a
  budget-stopped turn never auto-continues (my call): otherwise a continuation would get a fresh budget
  or revive a stopped turn.
- A job's turn never has a budget: `runQueuedTask` sends a new message (not a correction or a
  continuation), and `queue:` messages are given none.
- The brain's turn host exposes it (`ToolHost.turnBudget?(): TurnBudget | undefined`). The workflow step
  executor's host does not define it, and no module-level budget exists (G4.1).

### Seam 1: `guarded()` (agentTools.ts)

- Right beside the step-limit refusal, before the handler runs and before any presence call (G4.2):
  - `remember` is never checked (G4.4).
  - "decline" → audit it as refused and return a result that starts with `That failed:` (G4.3), for
    example: "That failed: there is no time left in this reply to start this. Stop using tools now and
    answer with what you have: say what you found and what you did not get to." For a spoken turn it
    adds: "Offer to finish it in the background."
  - "stop" → decline the same way, then ask the turn to end its prompt (a callback the turn registered).
- `workflow:` calls are not declined in v1 (G4.10). Seam 1 never sees them, and a saved-task re-run is
  one call.

### Seam 2: the shared loop (sharedToolLoop.ts)

- Before each step, beside the abort check, if the budget has declined or is past its limit after the
  first call, the loop goes straight to its existing tool-free wrap-up with a budget wrap-up prompt
  instead of `CLOSING_WRAP_UP_PROMPT`. The tool-error branch (~400) is untouched (G4 (a)).
- `SharedToolLoopResult` gains `endedBy?: "budget"`.
- The five callers pass the turn's budget through their options.

### The in-process stop (brain.ts)

- On "stop", the turn aborts `promptController` alone (not the turn signal), as the malformed-parameter
  guard does. The partial reply and the normal turn end then run (G4.7).
- A budget-stopped turn queues exactly one tool-free **wrap-up correction** (`wrapUp: true`, same budget,
  same ticket). It replaces any empty-reply retry for that turn. The no-tools predicate becomes one
  helper used at both sites, and it includes `wrapUp`.
- The wrap-up asks her to say what she found, what she did not get to, and (spoken or typed) to offer
  to finish it in the background. If the wrap-up itself fails, the error goes through `plainTurnError`, with a new
  plain line beside `TOO_LONG_TO_HOLD` only if one is needed (G4.9).
- Test (G4.11): a model that ignores the decline and calls again ends within one extra generation.
- The stop comes from inside a tool handler, while node-llama-cpp (3.22.3) awaits
  `Promise.race([results, abort])`. With `stopOnAbortSignal` it returns without throwing; the in-flight
  call's result is not appended, the partial text comes back, and earlier calls stay in the history. So
  the declined "That failed:" result never reaches the session history, and follow-through reads the
  decline from the brain's own records. Test: a stop from inside a handler returns without throwing,
  and no declined call reads as done (63c502, G5). The wrap-up turn offers no tools.

### The offer and the background job

- When a **spoken or typed** turn ends at its budget with calls not started, the brain keeps one pending
  offer (typed turns were added by G5 (a)):
  his original words, a short note of what was done (the calls that ran, by tool name and a one-line
  summary of each result; my call), and the time her wrap-up reply ended. It lapses at his next message
  that is not a yes, or 2 minutes after that time.
- The offer itself is fixed text the brain adds after her wrap-up, naming the words that work, for
  example "Say “carry on” if you want me to finish it in the background." The wrap-up prompt tells her
  not to end with a question of her own, so a "yes" to her own question ("Want me to open it?") can
  never start a job he did not mean, and he never has to guess which words count (d9bb79, G5).
- Only his own next message at the PC can answer it, spoken or typed (my call). Events, `queue:` tasks
  and away or phone messages neither answer nor clear it. The match runs in the brain where a message
  is taken in, not in the voice layer.
- His next message is a yes if, as a whole, it matches a short list ("yes", "yeah", "sure", "go ahead",
  "do it", "keep going", "carry on", "please do", "finish it", with an optional "please"/her name). Then,
  instead of a normal turn, the brain:
  - asks the daemon to enqueue a chat job through the existing queue (`AgentQueueManager.enqueue`),
    titled with his words (trimmed) and carrying his original words verbatim (G4.8, G4.13);
  - the job's task is his original words plus the note of what was done, with the instruction to carry
    on from there and not redo a change that already went through (my call: re-running his request
    verbatim could repeat writes or sends);
  - says one short line that it is carrying on, and that he can see or cancel it in "Background jobs".
- One name for where the job is: the mission-control panel title ("Concurrent Background Agents",
  mission-control/agentQueue.ts ~48) and the conversation chip ("Background Job", conversation.ts ~377)
  both become "Background jobs", in sentence case, and her confirmation line uses the same words
  (d9bb79, G5).
- Reporting back (G4 (c), d9bb79's G5 question). Nothing does this today: the queue emits `done` and
  `failed`, but no listener tells her. For a job the offer started, the daemon listens for that job's
  `done` or `failed` and calls the brain's existing `announce()` ("a job finished … so she can tell the
  user in her own words"), with `outsideText` set when the job read outside text. A cancelled job
  announces nothing: he stopped it himself. Jobs started any other way keep today's behaviour.
- The job runs as today's chat jobs do (`queue:<id>`, `runQueuedTask`):
  - it inherits no approval: each changing step asks again through `guarded()` → `host.ask` (G4.8);
  - the turn's taint latches go with the job (G4.8). The Brain-wide latches alone are not enough, because
    a new conversation and the excision path clear them. So at enqueue the turn's latches are snapshotted
    into the job spec, and when the job's turn starts they are ORed into its state. Test: enqueue after
    outside text, start a new conversation, run the job; its turn is still tainted (f7dfc8, G5);
  - his original words travel as a separate field to the job's turn, so memory provenance can record
    them as his. That field is not on next; 7b adds it (an optional `ownerWords` on the job spec, on
    `runQueuedTask`'s send and on the queued message), and 3a98d3 reads it when their branch merges (my
    call). It is passed verbatim. Only the brain's own offer path may set it: the local API, phone, MCP
    and daemon RPC enqueue paths strip it, so outside text can never count as his words. Test: an
    external job spec carrying `ownerWords` arrives without it (3a98d3, G5). The taint snapshot is set
    the same way, by the offer path only;
  - no avatar presence for `queue:` turns (G4.8). This uses 3cfb4f's "no presence port" option rather
    than `away`, because an away turn refuses approval asks and the job could not make the changes he
    agreed to. 7b builds no presence code: 3cfb4f's part 1 gives the presence host
    `away = turnAway || activeTaskId.startsWith("queue:")`, a presence-only flag that leaves the brain's
    `turnAway` and approval asks untouched, with its own test (3cfb4f, G5).
- The brain reaches the queue through a new optional dep (for example
  `continueInBackground?(job): Promise<{ id; title } | null>`). It is wired in a daemon handler module,
  not in runtime.ts (cap).

### Trace and Turn X-Ray

- `TurnTrace.budget?: { kind; limitMs; usedMs; stoppedAt; notStarted: string[]; continuedAs?: string }`,
  set only when a turn stopped at its budget. The training export strips it, as it strips `endedAt`.
- Turn X-Ray (settingsHandlers/companionSoulIpc.ts and settings/turnXrayPanel.ts) shows one sentence-case
  line, only on budget-stopped turns, coloured `--beacon` with seconds in `--font-code`, for example
  "Stopped at the time budget: 20 s for a spoken turn, 21.4 s used". Its details list the calls that
  were not started and, if the work moved on, "Carried on in the background" with the job's title
  (G4.13). d9bb79 reviews it.

## Constraints

- runtime.ts: no new lines (5,493 of 5,500).
- Tests reach loopback only, inject the clock, and add no wall-clock speed bounds.
- The edits near the ask wait anchor on `askUserDecision`, not on line numbers, and stay out of the
  presence members (3cfb4f, G4.7).
- f7dfc8 reviews the `guarded()` and sharedToolLoop hunks before they land.
- Local only; no new outside services. No text in the budget record beyond tool names.
- README counts and the CHANGELOG [Unreleased] entry are updated with the change.

## Left to the builder

- The exact wording of the decline result and the wrap-up prompt, within the rules above.
- Where `pause()`/`resume()` sit around `askUserDecision`.
- The affirmative list's exact entries and how her name is stripped.
- How the five shared-loop callers receive the budget (an option beside `maxToolSteps`).
- Whether `TurnBudget` is a class or a closure (no parameter properties: `erasableSyntaxOnly`).

## Decisions made while building

These calls were made during the build, where the design left room. Each says what was decided and why.

- **Aborted-turn test is split (R1).** The "no wrap-up after an aborted turn" check stays with the budget stop. The "no offer, no pending offer" half moved to the offer task, because the offer does not exist before then.
- **Every task that adds a test file regenerates the README counts (R2).** The doc-count checks stay green between tasks, at the price of the README changing in several commits.
- **Absence of a budget is tested by behaviour (R3).** If a daemon-level test cannot see the budget without a test-only hook, it checks that every call runs and the trace has no budget key. No time passes and no hook is added.
- **The "carry on" matcher is tolerant but exact about "yes" (R4).** It trims, lowercases, collapses spaces, drops commas and trailing `.`/`!`, and accepts her name or "please" before and "please"/"thanks" after. "yes" or "yeah" may precede a phrase. A bare yes, yeah, sure or ok never matches, so a "yes" to some other question cannot start a job.
- **Stop handling details (R5).** Every "stop" result fires the stop listeners, listening returns an unsubscribe, and used time never goes negative when the clock steps backward.
- **One red intermediate state is accepted (R6).** The unreferenced-module check fails until the second task imports the new module. The PR is squash-merged, so no red commit reaches `next`.
- **The saved-task test moves later (R7).** The check that a saved task's second step runs although the turn's budget ran out in the first needs a real daemon with limits, which arrives with the daemon option.
- **A budget stop folds follow-through corrections into the one wrap-up, without tools (R8).** The wrap-up prompt forbids tools, so a lookup flag is dropped. After a stop she answers from what she has instead of looking something up.
- **A wrap-up never queues another wrap-up (R9).** This bounds the case where a stopped turn ends with an empty reply, which could otherwise queue wrap-ups forever.
- **Follow-through findings become tool-free lines in the wrap-up (R10).** Folding the normal correction text would tell her to use tools while another line forbids them, which confuses small models. Each finding (claimed, looked, unchecked, stopped, sum) has its own short line. "No way to check" folds nothing, since it is moot when out of time.
- **The wrap-up stays when a typed message is waiting (R11).** It only closes what was done, briefly and without tools. Skipping it, as the empty-reply retry does, would leave the stopped turn without an honest ending.
- **The wrap-up also covers a budget stop that follow-through wants to correct (R12).** It replaces a tool-allowed correction that would be stopped anyway, with the retraction line. It adds no extra turn, so she does not answer twice.
- **A new "wrap-up" check value in the trace (R13).** Turn X-Ray describes it as "out of time, so she was told to say plainly what was not done". Replay accepts the value, and budget wrap-ups never become training pairs.
- **The stop listener is written in Prettier's form (R14).** The one-line `.finally` chain was not Prettier output, so it was split into a named run and an await.
- **The daemon option adds as few lines as possible to the large runtime file (R15).** It reuses the existing brain import and types the option from the brain's own dependencies, which keeps the file under its line cap.
- **The saved-task workflow test prefers a real turn (R16).** Failing that, it runs a two-step workflow on a daemon with 0 ms limits and checks both steps ran and neither was declined, which shows structurally that saved tasks have no budget.
- **She offers to carry on only when she declined a call (R17).** On backends where the model asks for each next call (llama-server, cloud), the loop stops before the model asks for its next call, so nothing proves work was left. There she rarely offers. The default in-process engine does decline a real call.
- **A background job keeps the restrictions the conversation earned (R18).** The job's turn copies every per-conversation restriction that starting a new conversation would reset (outside-text reading, pulse and LAN limits, and the visual, audio, context-pulse and MCP taints). A job must not shed a restriction the conversation had.
- **The saved job text is only his words (R19).** The "Already done" list lives only in memory and reaches only the job's turn. Done-lines can carry outside text, and the queued event and record are visible to local listeners before the job is marked tainted.
- **A forged `queue:` task id is tolerated (R20).** A chat send with such an id could pick up a continuation, but it only adds restrictions and his own offer-time words, and ids are random. The session building the "own words" consumer (3a98d3) was told as a note.
- **The one-shot CLI has no budget (R21).** `astra chat` with no daemon running exits after one reply, so "carry on" could never be taken up and a job would die with the process. The app and `astra daemon start --foreground` keep budgets. This overrides the plan for that one site.
- **Done-lines and web addresses are guarded (R22).** A done-line keeps a result only for calls that read no outside text, and a continuation learns web addresses only from his words, never from the task text. The cost is that a job may redo a lookup it could have reused.
- **Titles and cuts are by code point (R23).** The job title is built from the cleaned words, and the done-line (120) and job report (300) cuts use the same code-point cut instead of a plain slice, so no character is split.
- **No offer on a dry run (R24).** A dry-run turn changes nothing, so offering to carry it on would be wrong. This has a test.
- **Turn X-Ray does not link the stopped turn to its job.** The spec's `continuedAs` field and its "Carried on in the background" line are not built in v1. The carry-on message is a short-circuit turn that emits no trace, so linking would need new plumbing. The job is still listed in Background jobs under his words.
- **Only a message sent after the offer can take it up (R26).** A message he sent while she was still working waits in line behind her answer, so it cannot be an answer to the offer. It is put to her as usual, and the offer goes with it. The brain numbers the messages it is sent for this; the number never leaves the brain.
- **A carry-on job fails after a restart (R26).** What his turn gave the job is kept in memory only, so after a restart the job cannot go on. Its record is marked as a carry-on job, and on recovery it fails at once with "Stopped when the app closed; ask her again to finish it." instead of showing as running and holding one of the queue's slots.
- **A job the queue took but could not save is cancelled (R26).** She then says it could not start, so it must not run on with no report.
- **No offer without a queue (R26).** She offers to carry on only while a background queue can take the job; otherwise "carry on" could only fail.
- **A turn stopped at its budget is never trained on (R26).** Its reply answers the app's "no time left", not his message, so the training export leaves it out, and a second go stopped at its budget makes no corrected pair.
- **The report counts any outside text (R26).** Her report of a finished job is marked as outside text whenever her turn read anything from outside, by the same rule that keeps a done line to the tool's name.
- **A stopped turn never asks to save the job.** Once saved tasks (#54) are merged in, a turn stopped at its budget gets no "Did I get that right?" save offer, because it did not finish the job. Its carry-on offer still applies.
- **A carry-on job knows which saved tasks already ran (R30).** A saved task runs as a `workflow:` or `skill:` call, which writes no trace record, so it used to be missing from the job's "Already done" list. A successful run now joins the list by the same done-line rule (the tool's name only, once the turn read outside text). On the job's turn the "He may mean the task he saved" hint is dropped for a saved task the list already names. A failed run, including one that failed partway, is not listed.
- **A repeat of a saved task on the job's turn still asks (R31).** The job's words can still bring that saved task's tool on offer. Calling it again puts the high-impact "Run …?" question to him again, and it runs only on his yes. A test pins this rather than new routing code.
