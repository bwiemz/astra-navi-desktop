# Queue-job words Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The words of a queued background job count as his (they vouch for web addresses and make a note "you told me") only when the code that queued it says he typed them.

**Architecture:** `runQueuedTask` takes a required `words: "his" | "not-his"`. Only the `queue.enqueue` request from the daemon's own owner (not her own CLI) passes `"his"` and marks the job's payload `taskBy: "owner"`, so a restart keeps it. Before the turn, `runQueuedTask` notes the words in a Brain-private map, and it forgets them when the job ends. The Brain's address vouching and its recorder of his words read one lookup for `queue:` turns (carry-on words, then the job's noted words, else nothing), never the turn's text.

**Tech Stack:** TypeScript strict, vitest, Electron/Node daemon.

**Spec:** `docs/superpowers/specs/2026-12-13-queue-job-vouching-design.md` (decided as G13 on the board, 2026-12-13).

## Global Constraints

- The `words` parameter is required on `runQueuedTask`, on `WorkspaceWorkflowRuntimeRef.runTask`, and on Mission Control's task runner, so a new caller can't compile without choosing.
- Only the daemon writes `taskBy`. The payload stays built field by field: no spread of `params` (C3).
- A field a caller may send can only lower trust (`notHis: true`), never raise it (C4).
- `mc:queue-action` passes `"not-his"` (C5). Carry-on passes `"not-his"`; its words come from the continuation map.
- An unmarked record resumed after a restart vouches nothing (Q2).
- Words last until the job ends, corrections included (C1). They are forgotten on every exit, and `dispose` clears them all (C2).
- Nothing in `chat.send` / `SendOptions` can set job words.
- `brain.ts` hunks stay at the private-field block (~990), the recorder (~2396-2410), the vouching (~2452-2463), `dispose` (~2018), and next to `continuationOf` (~5300). That is clear of 8B-1's ~1544-1611, ~2612 and ~2747, of f7dfc8's ~3458, ~4403, ~5099 and ~5531, and of 3cfb4f's toolHost.
- `runtime.ts` is at 5,497 of its 5,500-line cap (`tests/p3ArchitectureBoundaries.test.ts`): it may not grow.
- Format only the lines I change (never a whole-file `prettier --write`). Any per-test limit goes through `testLimit()` (G10).

## Review Focus

1. A job of his resumed after a restart must still read his typed address without asking. If the durable store drops `taskBy`, every resumed job of his asks at the PC for up to 30 minutes. Pinned by the real persist-and-reload test (Task 2).
2. Her own `astra queue enqueue` (run through her shell) must not make her composed text his. Pinned by the CLI test (Task 3).
3. A stopped, timed-out or failed job must leave no words behind for a later turn under the same id. Pinned by the brain-level "forgotten" test (Task 1) and the handler finally (Task 2).
4. A queued reply that gets an outcome-honesty correction keeps his words through the correction. Pinned by the C1 ordering test (Task 2).
5. The `"queue"` task id with no job id vouches nothing (fail-closed). Pinned in Task 1.

---

### Task 1: The Brain keeps a queued job's words, and both rules read them

**Files:**

- Modify: `src/core/brain.ts` (~990 field; ~2018 `dispose`; ~2396-2410 recorder; ~2452-2463 vouching; ~5300 new methods)
- Test: `tests/queueJobWords.test.ts` (new)

**Interfaces:**

- Produces: `Brain.noteJobWords(jobId: string, task: string): void`, which stores `ownerWordsOf(task)` when that is non-empty. `Brain.forgetJobWords(jobId: string): void`. A private `queuedWordsOf(message: QueuedMessage): string`, which returns the continuation's `ownerWords`, else `jobWords.get(id)`, else `""`, and `""` for a bare `"queue"` task id.

- [ ] **Step 1: Write the failing tests.** Use a rig modelled on `tests/addressVouching.test.ts` that returns the brain before anything is sent, captures tool hosts via `lab.tools`, and lets the scripted session call `read_web_page` or `remember`:
  - `a job he typed reads the address in it without asking`: `noteJobWords("job-1", "summarise https://typed.example/a")`, then `send(…, { taskId: "queue:job-1" })` → no question about the url.
  - `a queued job whose words were not noted asks` (same text, no note) → one question about the url.
  - `a bare "queue" turn vouches nothing` (`taskId: "queue"`) → asks.
  - `forgotten words vouch nothing`: note, forget, send → asks.
  - `a note his job asked for is saved as "you told me"`: note "remember that the dentist moved to Tuesday", the session calls `remember` → saved note `provenanceClass === "owner_direct"`, and `hosts.at(-1).ownerWords()` includes the words. Without the note → `agent_inferred`, and `ownerWords()` is empty.
  - `chat options cannot set job words`: `send(text, { taskId: "queue:job-1", jobWords: text, ownerWords: text } as never)` → asks. `// @ts-expect-error` on a typed `SendOptions` literal that carries `ownerWords`.
  - `dispose forgets every job's words`: note two jobs, dispose → the private map's size is 0 (read through `as unknown as`, as `tests/daemonLifecycle.test.ts` does).
- [ ] **Step 2: Run** `npx vitest run tests/queueJobWords.test.ts`. Expected: the first and fifth tests fail (`noteJobWords` is not a function). The "asks" controls pass only once the method exists. Today they pass for the wrong reason, so confirm each one fails or passes for the stated reason.
- [ ] **Step 3: Implement** the field, the two public methods, `queuedWordsOf`, the vouching switch (a `queue:` turn uses `queuedWordsOf`, any other turn keeps `ownerWordsOf(message.text)`), the recorder switch (same lookup, keeping #62's dedupe; fix the "written by a planner" comment), and `this.jobWords.clear()` in `dispose`.
- [ ] **Step 4: Run** the new file plus `tests/addressVouching.test.ts` and `tests/turnBudgetOffer.test.ts` → all pass.
- [ ] **Step 5: Commit.**

### Task 2: Callers say whose words a job carries

**Files:**

- Modify: `src/core/agentQueueCore.ts` (export `type QueuedTaskWords = "his" | "not-his"`; `runTask` ~1240)
- Modify: `src/daemon/handlers/agencyMissionHandlers.ts` (interface ~135; `runQueuedTask` ~661; carry-on ~758)
- Modify: `src/daemon/runtime.ts` (~1787: rest-parameter passthrough typed `Parameters<AgencyMissionController["runQueuedTask"]>`, so the file shrinks)
- Modify: `src/core/workflowRunner.ts` (resume ~5312; `runTask` ~5398; `queue.enqueue` ~5501-5575)
- Modify: `src/main/missionControlIpc.ts` (types ~131, ~224, ~575; call ~1139)
- Test: `tests/queueJobWords.test.ts` (daemon section), `tests/missionControlM4.test.ts` (~693)

**Interfaces:**

- Consumes: Task 1's `noteJobWords` and `forgetJobWords`.
- Produces: `runQueuedTask(task: string, signal: AbortSignal | undefined, jobId: string | undefined, onOutsideText: (() => void) | undefined, words: QueuedTaskWords)`. `words` goes last as the spec orders it. The three parameters before it become required-but-undefinable, so existing tests that read `call[2]` as the job id keep working. Payload field `taskBy: "owner"`. RPC param `notHis: true`.
- Ruling: the owner check compares `rpcCtx.principal` with `daemon.getBrain()?.getPrincipal()`. The runtime builds the Brain with the same `localPrincipal` it gives the IPC server, which stamps every socket request. That avoids adding a getter to `runtime.ts`, which is at its cap. A missing brain or principal gives `"not-his"`.

- [ ] **Step 1: Write the failing daemon tests** (a real `AstraDaemon` with `principal: "owner"`, `startIpcServer: false`, and a loopback model as in `tests/queuedTaskDaemon.test.ts`; spy on the brain's `noteJobWords` and `forgetJobWords`):
  - `the owner's queued task is his and marked so`: `queue.enqueue({ title, task }, { principal: "owner" })` → `noteJobWords` is called with `(jobId, task)`, and the listed job's payload has `taskBy: "owner"`.
  - `C3: params cannot mark a job his`: `{ title, task, taskBy: "owner" }` with principal `"client:abc"` → no `taskBy`, and no note. With no principal → the same.
  - `C4: notHis lowers an owner's job`: `{ title, task, notHis: true }` with principal `"owner"` → no `taskBy`, and no note.
  - `Q2 round trip`: queue with the owner, stop the daemon while the job is held, start a second daemon on the same data dir, and spy on `second.runQueuedTask` → resuming passes `"his"`. A record written without `taskBy` (queued by `"client:abc"`) → `"not-his"`.
  - `C1: words outlast a correction`: a task whose first answer triggers the follow-through correction (the "18 percent" pattern) → `forgetJobWords` is called once, after the correction request was streamed.
  - `C2: words are forgotten on every exit`: stop (`queue.cancel`), a failed turn (the model answers 500), and a timeout (`timeoutMs`) → `forgetJobWords(jobId)` was called each time.
  - In `tests/missionControlM4.test.ts`, the fake `runTask` records its fifth argument → `"not-his"` (C5).
- [ ] **Step 2: Run** those tests → they fail (no note, no mark, `words` undefined).
- [ ] **Step 3: Implement.** In `runQueuedTask`, after its early throws and immediately before `try`, call `noteJobWords(jobId, cleanTask)` when `words === "his"` and there is a job id. Call `forgetJobWords` for that id in the `finally`, on the same brain. In `queue.enqueue`, the owner check is: not a workflow, a task, principal equals the brain's, and `params.notHis !== true`. That gives `"his"` plus `taskBy: "owner"` in the payload literal. On resume, `"his"` only when `payload.taskBy === "owner"`. In `runTask`, pass through. Mission Control's call and the carry-on call pass `"not-his"`, with one comment line each.
- [ ] **Step 4: Run** the new tests and `npx tsc --noEmit -p .` → no errors, which also proves every caller states `words`.
- [ ] **Step 5: Commit.**

### Task 3: Her own CLI never queues words as his

**Files:**

- Modify: `src/cli/index.ts` (~2660 `queue.enqueue` params)
- Test: `tests/queueJobWords.test.ts` (CLI section)

- [ ] **Step 1: Write the failing test** `C4: her own astra queue enqueue sends notHis`: with `process.env.ASTRA_NAVI_HER_COMMAND = "1"`, `runCli(["queue","enqueue","T","--task","read https://x.example"], { createClient: fake })`, where the fake records `call(method, params)` → `params.notHis === true`. Without the variable → no `notHis` key.
- [ ] **Step 2: Run** → it fails.
- [ ] **Step 3: Implement** `...(process.env[HER_COMMAND_ENV] !== undefined ? { notHis: true } : {})` in the params literal, with a one-line comment.
- [ ] **Step 4: Run** → it passes.
- [ ] **Step 5: Commit.**

### Task 4: Gates, changelog, PR

- [ ] Add a CHANGELOG entry under Unreleased: a job typed into `astra queue enqueue --task` keeps his words (its notes are "you told me", its addresses are read without asking, and this survives a restart). Text from anyone else, including her own command, vouches nothing.
- [ ] `npx tsc --noEmit -p .`, eslint on the changed files, and prettier `--check` on the changed lines only.
- [ ] Run the affected suites: `queueJobWords`, `addressVouching`, `turnBudgetOffer`, `turnBudgetJob`, `queuedTaskDaemon`, `queuedTaskStop`, `missionControlM4`, `workflowQueueWiring`, `cliDaemon`, `p3ArchitectureBoundaries`, `testLimitGuard`, plus the doc-count check.
- [ ] Code review (feature-dev:code-reviewer), then fix the high-priority findings.
- [ ] Push, open a PR into `next`, and merge when every check really passed (merge-when-green).
