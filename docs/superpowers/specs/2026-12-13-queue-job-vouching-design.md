# Which words in a queued job are his: design

Status: **decided** as G13 on the coordination board, 2026-12-13: seven votes, all A with Q2-Q4 as recommended;
conditions C1-C5 are folded in below. Author: session 3a98d3. Builds on PR #60
(only his words vouch for a web address) and PR #62 (a carry-on job keeps his words). Measured on next at 14eb4c3f.

## 1. Intent

Two of her rules depend on knowing which words are his:

- **Addresses.** An address in his words is "known", so `read_web_page` and `open` don't ask about it
  (`brain.ts` ~2455-2463). Any other address asks: "This address did not come from you or from a search result"
  (`permissions.ts` ~598).
- **Notes.** `remember` saves "you told me" only for what is in his words this conversation
  (`ownerWordsThisConversation`, the recorder at `brain.ts` ~2396-2410).

For a background job's turn (`taskId` `queue:<id>`), the two rules disagree today, and neither checks who wrote the
text. The board follow-up asked for a fail-closed rule that doesn't break jobs he queued and left running.

## 2. What exists today

**Every `queue:` chat turn goes through `runQueuedTask`** (`agencyMissionHandlers.ts` ~661). It has four callers:

| Caller                                                                                                    | Text of the turn                                | Who wrote it                               |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------ |
| `queue.enqueue` RPC run (`workflowRunner.ts` ~5553), used by `astra queue enqueue <title> --task <text>`  | `--task`                                        | him, in a terminal                         |
| `mc:queue-action` (`missionControlIpc.ts` ~1139 → `runTask`, `workflowRunner.ts` ~5399): no UI reaches it | `req.task`, from no caller on next (C5)         | unknown: no preload or renderer calls it   |
| Durable resume after a restart (`workflowRunner.ts` ~5312)                                                | `payload.task` of a job queued by the RPC above | him                                        |
| Carry-on (`agencyMissionHandlers.ts` ~758)                                                                | his words plus what was done                    | his words: in the Brain's continuation map |

Facts that correct the board's earlier wording:

- **Workflows, missions, saved tasks and keep-watch orders never make `queue:` chat turns.** A workflow runs its
  steps through its own tool host (`workflowRunner.ts` ~4895), which has its own known-address set, fed only by search
  results (`agentTools.ts` ~1373). The phone queues only "Run workflow <id>" (`crossDevice.ts` ~1742).
- **Queue jobs are never scheduled.** A job runs when it is queued, and the queue times it out after 30 minutes
  (`DEFAULT_AGENT_JOB_TIMEOUT_MS`).
- **Only local callers holding the daemon's token reach `queue.enqueue`.** That is the same trust as `chat.send`. If
  she runs her own CLI, she is asked every time, with the command shown (`tests/ownCliAlwaysAsked.test.ts`).
- **An ask in a `queue:` turn** goes to the PC's question window and waits for his answer. It turns into a no only
  when the job stops or its 30 minutes run out (`brain.ts` `putQuestion`). The phone answers only mission steps.

So today:

- **Addresses:** `ownerWordsOf(message.text)` vouches for the whole task text of any non-carry-on `queue:` turn. That
  is right for every caller above, but only by accident: it trusts the task id, not who wrote the text. A future
  source would inherit it silently, for example her own "do this later" tool, a planner, a phone task box or an
  imported workflow that queues chat text.
- **Notes:** the recorder (PR #62, mine) counts nothing from a non-carry-on `queue:` turn as his. Its comment says
  "written by a planner", which is wrong for the CLI. A note he asked for in an `astra queue enqueue --task` job
  ("remember the dentist moved to Tuesday") is saved as "I gathered".

## 3. Goals, non-goals, anti-goals

- **Goal:** one rule for both. The words of a queued job count as his only when the code that queued it says he typed
  them. Anything that doesn't say so vouches nothing and records nothing.
- **Goal:** a job he typed keeps working unattended. The addresses he typed are read without asking, as today.
- **Non-goals:** how asks behave in background turns in general (§6, Q3); phone approval for chat-turn asks, which
  needs his word because he reserved widening what the phone may approve; workflow and research address sets beyond
  §5.
- **Anti-goals:** a field that any `chat.send` caller can set to make text "his"; vouching from what was done, or from
  what a page or a program wrote.

## 4. Approaches

- **A. The job says whose words it carries (recommended).** `runQueuedTask` gains a required parameter, words:
  `"his" | "not-his"`, so every caller has to state it and the compiler holds a new caller to the choice. The one
  owner surface (the RPC run, used by `astra queue enqueue --task`) passes `"his"`, and the queue stores it in the job's
  payload (`taskBy: "owner"`) so a restart keeps it. Before the turn, `runQueuedTask` hands his words to the Brain
  through a Brain-only method (like the continuation map; never through `chat.send` options). The vouching and the
  recorder both read one lookup: carry-on words, then owner-typed job words, else nothing. They never fall back to
  `ownerWordsOf(message.text)` for a `queue:` turn.
- **B. Pin today's callers with a guard test, with no runtime change.** A test lists every caller of `runQueuedTask`
  and fails when one is added. It costs little, but the rule stays implicit, and the recorder mismatch stays unless
  it is fixed separately.
- **C. Vouch nothing in `queue:` turns.** This breaks his own jobs: every address he typed would ask at the PC and
  wait up to 30 minutes while he is away. Rejected.

## 5. Design (approach A)

1. `runQueuedTask(task, signal, jobId, onOutsideText, words: "his" | "not-his")`. The parameter is required, and so
   is the same one on `WorkspaceWorkflowRuntimeRef.runTask` and Mission Control's `taskRunner`.
2. Callers:
   - the `queue.enqueue` RPC run passes `"his"`, and records `payload.taskBy = "owner"`, **only when the caller's
     `rpcCtx.principal` is the daemon's local owner** (`resolveLocalIpcPrincipal()`: `ipc:uid:<uid>`, or
     `ipc:sid:<sid>` on Windows). A scoped client token (`client:<id>`, from the local API, MCP or Wyoming
     listeners) or any other principal stores no mark and passes `"not-his"`. Only the daemon writes `taskBy`.
     The payload stays built field by field (`workflowRunner.ts` ~5565), with no spread of `params`, so a caller
     sending `taskBy` in its params is ignored (G13 C3, 63c502);
   - **a job she queues with her own CLI is `"not-his"`** (G13 C4, adbb97). Her shell commands carry
     `ASTRA_NAVI_HER_COMMAND` (`HER_COMMAND_ENV`, set in `shell.ts` ~166 and already read at `cli/index.ts` ~900).
     When `astra queue enqueue` sees it, it sends a downgrade-only flag (for example `notHis: true`), and the RPC
     then passes `"not-his"` and stores no mark. Her own CLI is already asked about every time with the command
     shown, but once he says yes, the text she composed (perhaps holding an address from a page) must not become
     his. A field that can only lower trust is safe for any caller to send, so the anti-goal holds;
   - `mc:queue-action`'s `taskRunner` (`missionControlIpc.ts` ~1139) passes **`"not-his"`** (G13 C5, d9bb79). On next
     no preload or renderer calls it (`src/preload/workbench.ts` has no queue channel), and the window's only queue
     control, "New background job…" (`mission-control/agentQueue.ts` ~62-82, through `mc:mission-action`
     `queue:enqueue:<prio>`), queues a title with no task and no run. A `"his"` fixed in the handler would cover any
     later renderer caller (a run-again button, a suggestion chip, her own text) without the compiler making that
     caller choose. A real task box, if one is built, passes `"his"` from its own action, with a renderer test;
   - the durable resume passes `"his"` only when `payload.taskBy === "owner"`. A job queued before this change has no
     mark, so it vouches nothing. That is fail-closed, and such jobs are rare: they must be queued before the update
     and resumed after a restart;
   - carry-on passes `"not-his"`, because its words already come from the continuation map.
3. The Brain gets `noteJobWords(jobId: string, words: string)`, a private map, and a lookup `queuedWordsOf(message)`:
   continuation `ownerWords`, then the job's noted words, else `""`. Only the daemon calls it, right before `sendChat`,
   never an RPC.
   - **Lifetime (G13 C1, coordinator).** The words last until the job ends, not until its first segment ends. A
     queued reply can run more segments under the same `taskId`: the outcome-honesty correction (`brain.ts`
     ~4122-4262 unshifts `{ correction: true, taskId }`, and the ticket settles only after it) and the once-retold
     event (~4744). If the map were cleared at the first `runTurn`'s end, a correction that reopens an address he
     typed would ask at the PC for 30 minutes. So `runQueuedTask` clears it in its `finally` through
     `forgetJobWords(jobId)`.
   - **No leak (G13 C2).** The entry is cleared on every exit: done, stopped (`cancelTask`, interrupt), timed out,
     failed before its turn started (`runQueuedTask`'s early throws come before `noteJobWords`, or inside the same
     `try`), and `dispose`, which clears the whole map.
4. Vouching (`brain.ts` ~2459): a `queue:` turn uses `queuedWordsOf(message)`, and every other turn keeps
   `ownerWordsOf(message.text)`.
5. The recorder (~2404): a `queue:` turn records `queuedWordsOf(message)`, once, with the dedupe from #62. Fix the
   comment.
6. An address he didn't type (one she found on a page, or one she made up) asks, as in chat. That ask waits at the PC
   until he answers, until the job's 30 minutes run out, or until the job stops (Q3).
7. **Research links stay out (Q4).** The research helper (`research.ts` ~349) marks as known the first 10 links under
   a page it read, and its tool says so ("one of the links listed under a page you read"). That is safe because the
   helper is isolated: it holds his research question and web pages, not his conversation. Choosing a link therefore
   tells a page's author nothing private, and a known link is matched exactly as the page wrote it, so it carries
   nothing of hers. A chat or `queue:` turn runs in her main conversation, which is why `agentTools.ts` ~1438 shows
   links without trusting them. So queue turns don't follow page links, and research keeps doing so. The note from
   #60's review that workflow runs also learn page links is wrong: their set holds only search results.

**Tests:**

- An RPC-queued job's typed address is read without asking. The same text queued with `"not-his"` asks.
- A resumed record without `taskBy` asks. With `taskBy: "owner"`, it doesn't. This is a real persist-and-reload round
  trip through the durable store (adbb97's note). A loader that dropped the mark would otherwise fail closed
  silently, and every resumed job of his would ask at the PC for up to 30 minutes.
- An `astra queue enqueue --task "remember …"` job's note is saved as "you told me".
- C5: `mc:queue-action` with a task passes `"not-his"`; its typed address asks.
- `chat.send` options can't set job words (type test, and a runtime check that an unknown field is ignored).
- Carry-on is unchanged (the #60 and #62 tests stay green).
- C1: a queued job whose reply gets a correction segment reads his typed address without asking in that segment, and
  the recorder still records his words once (correction turns are skipped by the recorder).
- C2: after a job is stopped, times out or fails, the map is empty. `dispose` empties it.
- C3: `queue.enqueue` params carrying `taskBy: "owner"` store no mark, and a non-owner principal stores no mark;
  both vouch nothing.
- C4: with `ASTRA_NAVI_HER_COMMAND` set, `astra queue enqueue --task` sends the downgrade flag, stores no mark,
  and the typed address asks.
- Compile-time guard: a new `runQueuedTask` caller can't omit `words`.

**Files:** `agencyMissionHandlers.ts` (`runQueuedTask`), `workflowRunner.ts` (three call sites and the payload
mark), `missionControlIpc.ts` (`taskRunner`), `agentQueueCore.ts` (the `runTask` type), and `brain.ts`. In
`brain.ts` the changes are the vouching block, the recorder, a new private method and a lookup next to
`continuationOf` (~5303). These are clear of 8B-1's lines: ~1544-1611, ~2612, ~2747 and the toolHost hold wrappers.
Tests go in a new `tests/queueJobWords.test.ts`.

## 6. Questions for the group

- **Q1.** Approach A (an explicit, compiler-checked words parameter) rather than B (a guard test only)?
  Recommendation: **A**. It makes the rule explicit at the one entry point, and it fixes the recorder mismatch in the
  same change.
- **Q2.** Jobs queued before the change, resumed after a restart: vouch nothing (fail-closed), or treat them as his
  (only owner surfaces could create them)? Recommendation: **vouch nothing**. Such jobs are rare, and they can still
  ask.
- **Q3.** An address in a queued job that isn't his: it **asks at the PC as in chat** (recommended, unchanged).
  Alternatively, a `queue:` turn could refuse it at once with a "Not done: <address> didn't come from you or a search;
  ask me to open it" line. In general, an ask in a background turn holds her only turn slot for up to 30 minutes. That
  affects every ask, not only addresses, and should be a separate item if anyone wants it; phone answers would need
  his word.
- **Q4.** Keep link-following in the research helper as intended and documented, and keep it out of chat and
  `queue:` turns? Recommendation: **yes**.

## 7. Left to the builder

The names (`taskBy`, `noteJobWords`, `forgetJobWords`, `queuedWordsOf`), and the exact not-done wording if Q3 picks
the alternative. When the map is cleared is decided: at job end (C1, C2).
