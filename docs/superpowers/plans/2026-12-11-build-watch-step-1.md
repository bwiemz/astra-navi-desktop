# Build Watch, Step 1: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** You can say "keep an eye on the Orbit build". She records that promise and watches both the editor's log and UnrealBuildTool's log. She stays quiet when a retry fixes a failure, tells you once at a good moment when a failure stands, and lets you list or stop watches by voice, from the brain, from the Mission Inbox and over RPC.

**Architecture:**
- A sealed `CommitmentLedger` holds the promises.
- A pure policy turns build results into effects (record, quiet, tell, status, end), and owns the grace hold and the chain identity of retries.
- A `BuildWatchSupervisor` runs the sources (one `UnrealBuildWatcher` per watch, plus one shared UnrealBuildTool log poller) and applies the effects through Initiative, the attention arbiter and the Mission Inbox.
- A daemon handler factory owns it all, keeping `runtime.ts` under its line cap.

**Tech stack:** TypeScript (strict), Node 24 running `.ts` directly, Vitest, zod, the existing `SealedDocument`, `UnrealBuildWatcher`, `parseUnrealBuildLog`, `resolveAmongProjects`, `Initiative`, `AttentionArbiter` and `MissionInboxStore`.

**Spec:** `docs/superpowers/specs/2026-12-11-build-watch-design.md`. Read it first. This plan argues from it, and every "the spec says" below refers to it.

**Branch:** `feat/build-watch` in `.claude/worktrees/build-watch`, cut from `fix/roadmap-trust-fixes` (PR #28). Rebase it onto `next` once that branch exists.

## Global Constraints

- **Local only:** no network calls anywhere. Tests reach loopback only.
- **Tests never read real user locations:**
  - not the real `~/.config/Epic`, `%LOCALAPPDATA%` or home folder;
  - not the real data dir or keyring.
  - Pass explicit temp paths: `ubtLogPaths`, `dataDirOverride`, and `new EncryptedStore({ dataDir, key })` with a random key.
- **No git spawn:** never spawn `git` (or any process) against a user repository. Branch names come from reading files.
- **Sealed at rest:** project paths and branch names are sealed when an encrypted store exists.
- **`src/daemon/runtime.ts` line cap:** it must stay ≤ 5,500 lines (it is 5,460 now). Check with `wc -l src/daemon/runtime.ts`.
- **Module wiring:** `tests/noUnreferencedModules.test.ts` fails from Task 1 until Task 7 wires the new modules into the daemon. That is expected. It must pass from Task 7 on. No new value-import cycle between `core/` and `daemon/`.
- **Doc counts:** any task that adds a test file runs `node scripts/check-doc-counts.mjs --write` and commits the README change with it.
- **Code style:**
  - strict TypeScript with no `any`;
  - Prettier at width 100 on the hunks you edit only (most files are not Prettier-clean at the base; don't reformat them);
  - ESLint clean.
  - Avoid the unanchored trailing-run regex form `/[\s.!?]+$/`. Use the lookbehind form `/(?<![\s.!?])[\s.!?]+$/` (`tests/hostTrailingDotsLinear.test.ts`).
- **Commits:**
  - messages say why, not what;
  - every message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`;
  - no personal names, emails or home paths in code, tests, fixtures or messages.
- **Her lines, copied verbatim from the spec where it gives them** (Task 4 holds the full copy table):
  - `Watching the <Project> build on <branch>: …`
  - `The <Project> build is green again.`
  - `I've stopped watching the <Project> build. …`
- **Constants from the spec:**

| Constant | Value |
| --- | --- |
| Active watches | at most 8 |
| Default lifetime | 12 h |
| Ended watches kept | 24 h |
| History | last 20 results |
| Grace period | 3 min |
| Minimum gap between failure interruptions | 30 min |
| Source lost after | 10 min |
| Re-check | every 20 s and on every attention observation |

## Review Focus

Inputs the spec implies but doesn't spell out. Each has a test in the owning task.

1. **Project paths with spaces, quotes and Windows separators.** For example `C:\Users\u\Documents\Unreal Projects\Orbit\Orbit.uproject` in a UnrealBuildTool command line, compared case-insensitively on Windows. A result must still be tied to the right watch (Task 2).
2. **The computer sleeps through a grace period or past a watch's end.** On wake she must not tell a stale failure that a later result fixed, and she says the end once, not once per missed tick (Task 4).
3. **A very large or still-growing log.** A UnrealBuildTool `Log.txt` of several MB is read as a bounded head plus tail, never whole (Task 2).
4. **Asking for a ninth watch, or a second watch of the same project.** The ninth gets an honest refusal. The second updates the first, with no duplicate inbox item (Tasks 3 and 8).
5. **The log is deleted or replaced mid-read.** It counts as no result, not an error that kills the supervisor (Task 6).

---

### Task 1: Read a project's git branch without running git

**Files:**
- Modify: `src/core/gitRepoSafety.ts`. Add `export` to `readSmallFile` (line ~533) and `gitDirOfWorkTree` (line ~898). Change nothing else.
- Create: `src/core/gitBranch.ts`
- Test: `tests/gitBranch.test.ts`

**Interfaces:**
- **Produces:**
  - `export type GitBranchInfo = { branch: string } | { detached: string }`
  - `export async function readGitBranch(startDir: string): Promise<GitBranchInfo | null>`. It walks up from `startDir` to the filesystem root, and uses the first folder whose `.git` resolves (`gitDirOfWorkTree` follows a `.git` file's `gitdir:` for linked worktrees). It reads `HEAD` with `readSmallFile`. For `ref: refs/heads/<name>` it returns `{ branch: name }`. For a 40-hex sha it returns `{ detached: sha.slice(0, 7) }`. If there's no repository, or `HEAD` is unreadable, it returns `null`.
  - `export function branchLabel(info: GitBranchInfo | null): string`. It returns `"main"`, `"detached:abc1234"`, or `"-"`.

- [ ] **Step 1: Write failing tests** in `tests/gitBranch.test.ts`. Build each repo by writing files under a `mkdtemp` folder; never run git.
  - `"reads the branch of a plain repository"`: `.git/HEAD` = `ref: refs/heads/main\n` → `readGitBranch(root)` equals `{ branch: "main" }`.
  - `"follows a linked worktree's .git file"`: `wt/.git` = `gitdir: <root>/main/.git/worktrees/wt\n`, and that folder's `HEAD` = `ref: refs/heads/feature/x\n` → `{ branch: "feature/x" }`.
  - `"reports a detached HEAD by short sha"`: `HEAD` = 40 hex chars → `{ detached: <first 7> }`.
  - `"walks up from a project in a subfolder"`: `readGitBranch(join(root, "Games", "Orbit"))` → the root's branch.
  - `"returns null outside a repository"` → `null`.
  - `"never starts a process"`: `vi.spyOn` on `child_process` `spawn`, `execFile` and `exec`, with zero calls across the cases above.
  - `branchLabel` → `"main"` / `"detached:abc1234"` / `"-"`.
- [ ] **Step 2:** `npx vitest run tests/gitBranch.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement `src/core/gitBranch.ts` per the interfaces.
- [ ] **Step 4:** `npx vitest run tests/gitBranch.test.ts tests/gitRepoSafety*.test.ts`. Expected: PASS.
- [ ] **Step 5:** `node scripts/check-doc-counts.mjs --write`, then commit (`feat(watch): read a project's branch from its HEAD file, never by running git`).

### Task 2: Read UnrealBuildTool's log

**Files:**
- Create: `src/core/ubtLog.ts`
- Create fixtures, with no real names or home paths:
  - `tests/fixtures/ubt/success-linux.txt`: derived from a real UE 5.8 Linux log. Its shape:
    - first line `Log started at 11/20/2026 22:33:25 (2026-11-21T03:33:25Z)`;
    - a `Command line: …/UnrealBuildTool.dll OrbitEditor Linux Development "-Project=/home/user/Documents/Unreal Projects/Orbit/Orbit.uproject" …` line;
    - `Building UnrealEditor - OrbitEditor - Linux - Development`;
    - a few compile lines;
    - `Result: Succeeded`;
    - `Total execution time: 68.74 seconds`.
  - `tests/fixtures/ubt/failure-windows.txt`:
    - `-Project="C:\Users\user\Documents\Unreal Projects\Orbit\Orbit.uproject"`;
    - `C:\Users\user\Documents\Unreal Projects\Orbit\Source\Orbit\Foo.cpp(12): error C2065: 'Bar': undeclared identifier`;
    - `Result: Failed (OtherCompilationError)`.
  - `tests/fixtures/ubt/failure-clang.txt`:
    - `…/Source/Orbit/Foo.cpp:12:5: error: use of undeclared identifier 'Bar'`;
    - `Result: Failed (OtherCompilationError)`.
- Modify (only if Step 2 shows it is needed): `src/core/unrealBuildWatch.ts`. Make the smallest change that lets `parseUnrealBuildLog` read these logs (start marker, red/green status).
- Test: `tests/ubtLog.test.ts`

**Interfaces:**
- **Produces:**
  - `export function ubtLogCandidates(env: { platform: NodeJS.Platform; home: string; localAppData?: string; engineDirs?: readonly string[] }): string[]` returns, in order:
    - win32: `<localAppData>\UnrealBuildTool\Log.txt`;
    - linux: `<home>/.config/Epic/UnrealBuildTool/Log.txt`;
    - darwin: `<home>/Library/Application Support/Epic/UnrealBuildTool/Log.txt`;
    - then `<engineDir>/Engine/Programs/UnrealBuildTool/Log.txt` for each engine dir.
  - `export interface UbtRun { startedAt: string | null; runKey: string | null; projectPath: string | null; target: string | null; parse: UnrealBuildParseResult }`
    - `startedAt` is the ISO time in the `Log started at … (<ISO>)` line.
    - `runKey` is the sha256 of that whole line, first 12 hex, or `null` if there's no such line.
    - `projectPath` comes from `-Project="…"`, `-Project=<no-spaces>`, or else `Resolved project argument … to <path>.uproject`.
    - `target` comes from `Building <X> - <Target> - <Platform> - <Config>`, or else the first argument after `UnrealBuildTool.dll` / `UnrealBuildTool.exe` on the `Command line:` line.
    - `parse` is `parseUnrealBuildLog(text)`.
  - `export function readUbtRun(text: string): UbtRun`
  - `export async function readUbtLogFile(path: string): Promise<UbtRun | null>` reads at most the first 64 KiB plus the last 2 MiB. It returns `null` if the file is missing or unreadable.
  - `export function sameProjectPath(a: string, b: string, platform: NodeJS.Platform): boolean` normalises separators and `..`, and compares case-insensitively on win32 and darwin.
  - `export async function projectPathsInUbtLogs(dir: string): Promise<string[]>`. For Task 8 discovery: the distinct `projectPath`s from `Log.txt` and the newest 20 `Log-backup-*.txt` in `dir`, reading only their first 64 KiB.

- [ ] **Step 1: Write failing tests:**
  - `"reads a successful Linux run"`: on `success-linux.txt`, `status === "green"`, `projectPath === "/home/user/Documents/Unreal Projects/Orbit/Orbit.uproject"`, `target === "OrbitEditor"`, `startedAt === "2026-11-21T03:33:25Z"`, and `runKey` is 12 hex.
  - `"reads a failed Windows run with a quoted path with spaces"`: on `failure-windows.txt`, `status === "red"`, `parse.firstError?.line === 12`, and `projectPath` ends with `Orbit\\Orbit.uproject`.
  - `"reads a clang failure"`: red, first error `Foo.cpp`, line 12.
  - `"has no run key without a Log started line"`: `readUbtRun("Result: Succeeded")` gives `runKey === null`.
  - `"compares project paths the way the platform does"`:
    - `sameProjectPath("C:\\A\\Orbit.uproject", "c:/a/orbit.uproject", "win32") === true`;
    - the same pair on `"linux"` gives `false`.
  - `"reads only the head and tail of a large log"`: write a 6 MiB file (the fixture's head, 6 MiB of `Compiling x.cpp` lines, then `Result: Failed (OtherCompilationError)`). `readUbtLogFile` returns `status === "red"` with the project path. Spy on `fs.promises.readFile` and expect it is never called (reads go through bounded `FileHandle.read`).
  - `"lists the projects a build log names"`: put two backups naming two projects in a temp dir. `projectPathsInUbtLogs` returns both, deduplicated.
  - `"puts each platform's log first"`: `ubtLogCandidates` for win32, linux and darwin returns the paths above.
- [ ] **Step 2:** `npx vitest run tests/ubtLog.test.ts`. Expected: FAIL (module not found). Then implement only `readUbtRun`'s `parse` field and check whether the three fixture statuses come out right. If not, adjust `parseUnrealBuildLog` minimally and add a case to `tests/unrealBuildWatch.test.ts` proving the old editor-log cases still pass.
- [ ] **Step 3:** Implement the rest of `src/core/ubtLog.ts`.
- [ ] **Step 4:** `npx vitest run tests/ubtLog.test.ts tests/unrealBuildWatch.test.ts`. Expected: PASS.
- [ ] **Step 5:** `node scripts/check-doc-counts.mjs --write`, then commit (`feat(watch): read UnrealBuildTool's own log and tie each run to its project`).

### Task 3: The record of promises

**Files:**
- Modify: `src/core/paths.ts`. Add `export function commitmentsFile(rootDir = dataDir()): string`, returning `join(rootDir, "commitments.json")`, next to `voiceTimersFile`.
- Create: `src/core/commitments.ts`
- Test: `tests/commitments.test.ts`

**Interfaces:**
- **Consumes:** `SealedDocument` (`src/core/sealedFile.ts`, used as `new SealedDocument(file, encryptedStore, "commitments.enc")`, with `read()` and `write(text)`), and `EncryptedStore`.
- **Produces:**
  - Constants: `MAX_ACTIVE_WATCHES = 8`, `DEFAULT_WATCH_LIFETIME_MS = 12 * 3_600_000`, `ENDED_RETENTION_MS = 24 * 3_600_000`, `HISTORY_LIMIT = 20`.
  - `export type EndReason = "deadline" | "lifetime" | "cancelled" | "source_lost"`
  - `export interface CommitmentSubject { projectName: string; projectPath: string; projectDir: string; logsDir: string }`
  - `export interface WatchResultRecord { at: string; outcome: "failed" | "passed"; branch: string; run: string; source: "editor" | "ubt"; firstError?: { file?: string; line?: number; phase?: string; message: string } }`
  - `export interface Commitment`. It has the fields of the spec's §1 `Commitment` type (`id, kind: "build_watch", status, endReason?, createdAt, endsAt, deadline?, promise, subject, last?, told?, history`), plus:
    - `policy: Record<string, unknown>`: opaque here (zod `z.record(z.string(), z.unknown())`). Task 4's `parsePolicyState` reads it, so this task doesn't depend on Task 4;
    - `endedAt?: string`.
  - `export class CommitmentLedger`:
    - `constructor(options: { file: string; encryptedStore?: EncryptedStore | null; now?: () => Date })`
    - `load(): Promise<void>`
    - `list(filter?: { active?: boolean }): Commitment[]` returns copies.
    - `get(id: string): Commitment | undefined`
    - `findActiveByProject(projectPath: string, platform: NodeJS.Platform): Commitment | undefined` uses `sameProjectPath` from Task 2.
    - `startWatch(input: { subject: CommitmentSubject; promise: string; endsAt?: Date; policy: Record<string, unknown> }): Promise<{ ok: true; commitment: Commitment; updated: boolean } | { ok: false; reason: "cap" }>`. For the same project it updates `endsAt` and `promise` and returns `updated: true`.
    - `update(id: string, mutate: (c: Commitment) => void): Promise<Commitment | undefined>`
    - `end(id: string, reason: EndReason): Promise<Commitment | undefined>`
    - `approvedRoots(): string[]`, `approveRoot(dir: string): Promise<void>`
    - `ubtLogApproved(): boolean`, `approveUbtLog(): Promise<void>`
    - `flush(): Promise<void>`, `stop(): Promise<void>`
  - Document schema (zod): `{ version: 1, commitments: Commitment[], approvedWatchRoots: string[], ubtLogApproved: boolean }`.
    - Writes are serialised on a promise chain, as in `FastVoiceTimerManager`.
    - On load and on every write, ended commitments older than `ENDED_RETENTION_MS` are dropped.
    - A file that fails to parse, or carries another version, loads as empty with one `console.warn`. It never throws.

- [ ] **Step 1: Write failing tests:**
  - `"keeps watches across a restart, sealed"`:
    - Use an `EncryptedStore` with a random key and a canary project path `"/w/CanaryOrbitQuokka/Orbit.uproject"`.
    - `startWatch`, then `flush`, then a new ledger on the same file and `load` → `list()` has it.
    - No file under the data dir contains the canary text.
  - `"keeps watches across a restart without an encrypted store"`: round trip via the plain file.
  - `"refuses a ninth active watch"`: eight distinct projects → the ninth gives `{ ok: false, reason: "cap" }`.
  - `"updates the watch of a project already watched"`: a second `startWatch` for the same path (different case on win32 via a stubbed platform) gives `updated: true`, one entry, and the new `endsAt`.
  - `"forgets ended watches after a day"`: end one, advance the injected clock 24 h + 1 ms, write → gone. An ended watch at 23 h is still listed with `active: false`.
  - `"starts empty on a damaged file"`: write `{` to the plain file → `load()` resolves and `list()` is `[]`.
  - `"serialises concurrent writes"`: `Promise.all` of two `startWatch` calls on different projects, then reload → both present.
  - `"remembers approved folders and the build tool log"`: `approveRoot`, `approveUbtLog`, then reload → both kept.
- [ ] **Step 2:** `npx vitest run tests/commitments.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Use the `FastVoiceTimerManager` (`src/core/fastVoiceCommands.ts`, class at ~593) persistence pattern as the template.
- [ ] **Step 4:** `npx vitest run tests/commitments.test.ts`. Expected: PASS.
- [ ] **Step 5:** `node scripts/check-doc-counts.mjs --write`, then commit (`feat(watch): a sealed record of the builds she promised to watch`).

### Task 4: The policy: when to stay quiet and when to tell

**Files:**
- Create: `src/core/buildWatchPolicy.ts` (pure: no I/O, no timers, no `Date.now()`)
- Test: `tests/buildWatchPolicy.test.ts`

**Interfaces:**
- **Consumes:** `BuildLineage` (`src/core/attention.ts`), and `EndReason` and `WatchResultRecord` (Task 3).
- **Produces:**
  - Constants: `GRACE_MS = 3 * 60_000`, `MIN_FAILURE_GAP_MS = 30 * 60_000`, `SOURCE_LOST_MS = 10 * 60_000`.
  - `export interface BuildResult { at: number; outcome: "failed" | "passed"; branch: string; target: string; runKey: string; source: "editor" | "ubt"; firstError?: WatchResultRecord["firstError"] }`
  - `export interface WatchPolicyState { status: "watching" | "needs_you"; openChains: Record<string, string>; hold?: { chainKey: string; chain: string; result: BuildResult; until: number }; pendingTell?: PendingTell; told?: { chain: string; errorKey: string; at: number }; lastFailureTellAt?: number; ended?: true }`
  - `export interface PendingTell { reason: "failure" | "green_again" | "end" | "source_lost"; text: string; key: string; lineage?: BuildLineage; errorKey?: string; chain?: string }`
  - `export type PolicyEffect`, one of:
    - `{ kind: "record"; record: WatchResultRecord; lineage: BuildLineage }`
    - `{ kind: "quiet"; text: string; lineage?: BuildLineage }`
    - `{ kind: "tell"; tell: PendingTell }`
    - `{ kind: "status"; status: "watching" | "needs_you" }`
    - `{ kind: "end"; reason: EndReason }`
  - `export interface PolicyWatch { id: string; projectName: string; projectDir: string; endsAt: number; deadline?: number; graceMs?: number }`
  - `export function initialPolicyState(): WatchPolicyState`
  - `export function parsePolicyState(raw: unknown): WatchPolicyState`: zod-validated. Anything invalid gives `initialPolicyState()`. `WatchPolicyState` holds only plain JSON values, so it round-trips through the ledger.
  - `export function errorKey(e: BuildResult["firstError"]): string`: `${file ?? ""}:${line ?? ""}:${message}`, lowercased.
  - `export function onResult(state: WatchPolicyState, result: BuildResult, watch: PolicyWatch): { state: WatchPolicyState; effects: PolicyEffect[] }`
  - `export function onTick(state: WatchPolicyState, watch: PolicyWatch, ctx: { now: number; interruptible: boolean; sourceSeenAt: number | null }): { state: WatchPolicyState; effects: PolicyEffect[] }`
  - `export function cancelled(state: WatchPolicyState, watch: PolicyWatch): { state: WatchPolicyState; effects: PolicyEffect[] }` emits `end: "cancelled"` and never a tell (the spec says a cancel you asked for is confirmed in reply).

**Chain identity** (from the spec; the signatures don't determine this, so it is written out):
```
chainKey = branch + "\u0000" + target
failed: chain = openChains[chainKey] ?? result.runKey; openChains[chainKey] = chain
passed: chain = openChains[chainKey] ?? result.runKey; delete openChains[chainKey]
lineage = { workspace: watch.projectDir, branch, target, run: chain, outcome, sequence: result.at }
```

**Rules.** Each row is a test, named by the row:

| Rule | State change and effects |
| --- | --- |
| failure | `record`, then `hold = { chainKey, chain, result, until: at + (graceMs ?? GRACE_MS) }`. This replaces any hold for the same `chainKey`. No tell. |
| pass during a hold for the same `chainKey` | `record`, drop the hold, then `quiet` with `"<Project>: a failed build on <branch> was fixed by a later run."` |
| tick: hold expired, `errorKey !== told?.errorKey` | `pendingTell = failure` with text `"The <Project> build failed on <branch>: <file>:<line>: <message>."` (truncated to 160 chars), key `watch:<id>:<chain>:<errorKey>`; `status: needs_you`; clear the hold. |
| tick: hold expired, same `errorKey` as `told` | clear the hold, then `quiet` with `"The <Project> build failed again with the same error."` |
| tick with `pendingTell` and `interruptible`. For a failure, also needs `now - lastFailureTellAt >= MIN_FAILURE_GAP_MS` or no earlier tell. | `tell`, then clear `pendingTell`. A failure tell sets `told` and `lastFailureTellAt`. |
| tick with `pendingTell`, not interruptible | nothing (it waits) |
| pass while a failure tell is pending for the same `chainKey` | drop `pendingTell`; `status: watching`; `quiet` "fixed by a later run" line. It is never told. |
| pass after `told`, same `chainKey` | `pendingTell = green_again`, text `"The <Project> build is green again."`; `status: watching`; clear `told`. |
| result on another branch | its own `chainKey`. Holds don't carry across branches. |
| tick: `now >= endsAt` | `end: deadline` (or `lifetime` if no deadline). If `status === needs_you` or a deadline was given, `pendingTell = end` with `"I've stopped watching the <Project> build. The last build <passed\|failed> at <HH:MM>."` (or `"… No build ran while I watched."`). Otherwise emit `quiet` with the same text. Sets `ended`. |
| tick: `sourceSeenAt` older than `SOURCE_LOST_MS` (or null for that long since start) | `end: source_lost`, then `pendingTell = source_lost`, text `"I've stopped watching the <Project> build: I can't read its logs any more."` |
| any call once `ended` and no `pendingTell` | no effects |

`<HH:MM>` comes from the result's `at`, formatted `en-GB` 24-hour.

- [ ] **Step 1: Write failing tests.** One test per table row. Also:
  - `"a retry chain shares one run"`: fail (runKey A) → fail (runKey B) → pass (runKey C) on one branch and target gives lineage `run === "A"` for all three, and the chain is closed after the pass.
  - `"the computer slept through the grace period and the fix"`:
    - fail at t0;
    - pass at t0 + 1 min, delivered only at t0 + 10 min (results are applied in order on wake);
    - one tick at t0 + 10 min.
    - Expect no `tell`, and one `quiet` "fixed" line. (Review Focus 2.)
  - `"one end line after a long sleep"`: `endsAt` passed by 3 h, then 50 ticks → exactly one `end` effect and at most one tell (Review Focus 2).
  - `"a second different failure inside 30 minutes waits"`: told at t, a new error at t + 5 min that stands. Ticks until t + 29 min → no tell. Tick at t + 30 min, interruptible → tell.
- [ ] **Step 2:** `npx vitest run tests/buildWatchPolicy.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement as pure functions that return new state objects (no mutation of the input).
- [ ] **Step 4:** `npx vitest run tests/buildWatchPolicy.test.ts`. Expected: PASS.
- [ ] **Step 5:** `node scripts/check-doc-counts.mjs --write`, then commit (`feat(watch): decide when a build result is worth interrupting for`).

### Task 5: Let the arbiter know about results told directly, and announce observations

**Files:**
- Modify: `src/core/attention.ts`. Add to `AttentionArbiter`:
  - a public `noteBuildResult`;
  - an observer list called at the end of `observeSignals`, after the return-flush logic, with its errors isolated.
- Test: `tests/attention.test.ts` (append)

**Interfaces:**
- **Produces:**
  - `noteBuildResult(lineage: BuildLineage, id: string): void`. It records the result, under `id`, as the newest known result of its lineage (through the private `noteLineage`). A queued line whose id differs from the newest known id for its lineage is then no longer news (`lineageLine` drops it). A queued line about this same result must use this same `id`.
  - `onObserved(listener: (state: AttentionState) => void): () => void`. It is called after every `observeSignals`, and returns an unsubscribe function.

- [ ] **Step 1: Write failing tests:**
  - `"a result told directly makes an older queued one no longer news"`: `holdInDigest({ id: "a", … })`, a failure with lineage sequence 1, then `noteBuildResult(<same lineage, passed, sequence 2>, "b")` → `flushDigest().summary` doesn't contain the failure's text.
  - `"a queued line about the newest result stays news"`: `noteBuildResult(<lineage, sequence 1>, "a")`, then `holdInDigest({ id: "a", text: "Orbit: fixed by a later run.", buildLineage: <same> })` → the summary contains `fixed by a later run`.
  - `"tells observers each observed state"`: two `observeSignals` calls → the listener gets two states, and an unsubscribed listener gets none.
  - `"a throwing observer doesn't stop the others"`.
- [ ] **Step 2:** `npx vitest run tests/attention.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run tests/attention.test.ts tests/attentionInitiative.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit (`feat(attention): learn of build results told outside the digest, and announce observations`).

### Task 6: The supervisor

**Files:**
- Create: `src/core/buildWatchSupervisor.ts`
- Test: `tests/buildWatchSupervisor.test.ts`

**Interfaces:**
- **Consumes:**
  - from Task 1: `readGitBranch` and `branchLabel`;
  - from Task 2: `readUbtLogFile`, `sameProjectPath` and `UbtRun`;
  - from Task 3: `CommitmentLedger` and its types;
  - from Task 4: `onResult`, `onTick`, `cancelled`, `initialPolicyState`, `parsePolicyState`, `PolicyEffect` and `BuildResult`;
  - from `src/core/unrealBuildWatch.ts`: `watchNextBuild`, `findLatestUnrealBuildLog` and `parseUnrealBuildLog`;
  - `ShipEvent` (`initiative.ts`), plus `AttentionItem` and `BuildLineage` (`attention.ts`);
  - `UpsertInboxTaskInput` and `SetNextDecisionInput` (`missionInbox.ts`).
- **Produces:**

```ts
export interface BuildWatchSupervisorDeps {
  ledger: CommitmentLedger;
  raise(event: ShipEvent): boolean;
  holdInDigest(item: AttentionItem): void;
  noteBuildResult(lineage: BuildLineage, id: string): void;
  /** Idle at the desk or talking to her, and not on do-not-disturb, in a game or in deep focus. */
  interruptible(): boolean;
  inbox?: {
    upsertTask(input: UpsertInboxTaskInput): Promise<unknown>;
    setNextDecision(input: SetNextDecisionInput): Promise<unknown>;
  } | null;
  publishInbox?(): void;
  ubtLogPaths(): readonly string[];
  readBranch?(projectDir: string): Promise<string>;      // default: branchLabel(await readGitBranch(dir))
  watchEditorLogs?(projectPath: string, onBuild: (event: UnrealWatchedBuildEvent) => void): Promise<{ stop(): void }>; // default: watchNextBuild({ projectPath, pollIntervalMs, onBuildDetected })
  now?(): number;
  platform?: NodeJS.Platform;
  graceMs?: number;          // default GRACE_MS
  tickMs?: number;           // default 20_000
  pollIntervalMs?: number;   // default 1_000
}
export type WatchStartOutcome =
  | { ok: true; commitment: Commitment; updated: boolean; sources: ReadonlyArray<"editor" | "ubt">; editorOpen: boolean; branch: string; lastBuild?: WatchResultRecord; promise: string }
  | { ok: false; reason: "cap" | "no_source"; message: string };
export type WatchCancelOutcome =
  | { ok: true; commitment: Commitment }
  | { ok: false; reason: "none" | "ambiguous"; names: string[] };
export interface WatchSummary { id: string; projectName: string; branch: string; status: Commitment["status"]; endsAt: string; promise: string; last?: WatchResultRecord }
export class BuildWatchSupervisor {
  constructor(deps: BuildWatchSupervisorDeps);
  start(): Promise<void>;
  stop(): Promise<void>;
  watch(input: { subject: CommitmentSubject; endsAt?: Date }): Promise<WatchStartOutcome>;
  cancel(idOrName: string): Promise<WatchCancelOutcome>;
  list(): WatchSummary[];
  describe(): string;
  handleInboxStop(taskId: string): Promise<boolean>;
  handleInboxDecision(taskId: string, option: string | undefined): Promise<void>;
  tick(): Promise<void>;
}
```

Behaviour the signatures leave open:
- **`start()`:**
  - loads the ledger;
  - ends any watch whose `endsAt` has passed: its end line goes in with `holdInDigest`, so it is read out with "While you were away:";
  - resumes the rest;
  - arms the tick timer (unref'd);
  - for each watch, starts its editor watcher (`logsDir` exists or will appear);
  - starts one UBT poller when the ledger has `ubtLogApproved()` and any watch is active.
- **The UBT poller:**
  - Every `pollIntervalMs` it stats each `ubtLogPaths()` entry. On a size or mtime change it runs `readUbtLogFile`.
  - It ignores results whose status is neither red nor green, and results whose `projectPath` matches no active watch (`sameProjectPath`). Those are never written anywhere.
  - It treats a `runKey` already seen for that watch as no result.
  - A null `runKey` gets `ubt:<mtimeMs>:<n>`, where `n` is a per-watch counter.
- **Results:**
  - For each result, read the branch, build a `BuildResult` (the target comes from the UBT run's target or `projectName`), call `onResult`, then apply the effects.
  - `sourceSeenAt` is the latest time any of the watch's sources was readable.
  - A source read that throws counts as unreadable for that tick. The error is logged once, and the supervisor keeps running (Review Focus 5).
- **Effects:**

| Effect | What the supervisor does |
| --- | --- |
| `record` | ledger `last` and `history` (capped); `noteBuildResult(lineage, "watch:<id>:<run>:<sequence>")` |
| `quiet` | `holdInDigest({ id, kind: "mission", urgency: "digestible", text, plain: text, buildLineage })`, where `id` is `watch:<id>:<run>:<sequence>` of the lineage the line is about (the same id its `record` used), or `watch:<id>:end` with no lineage; inbox summary update |
| `tell` | `raise({ kind: "mission", urgency: "timely", requested: true, key: tell.key, text, plain: text, buildLineage })`. For a `failure` tell, also `setNextDecision({ taskId: "watch:<id>", kind: "review", prompt: text, options: ["Got it", "Stop watching"] })` |
| `status` | ledger status; inbox status `running` or `waiting_decision` |
| `end` | stop that watch's sources; `ledger.end`; inbox status `completed`, or `stopped` for a cancel |

- **The inbox item:**
  - `taskId: "watch:<id>"`, `title: "Watching the <Project> build"`, `source: "mission"`, `status: "running"`, summary is the last result.
  - It is upserted on watch start and after each record.
  - Call `publishInbox()` after each inbox change.
- **The promise text:** `Watching the <Project> build on <branch>: <sources>. It ends by itself at <HH:MM>.` where `<sources>` is:
  - both: `builds from Rider or Visual Studio, and from the editor while it's open`;
  - UBT only: `builds from Rider or Visual Studio`;
  - editor only: `builds from the editor while it's open`.
- **`watch()`:**
  - Returns `no_source` (`"I can't watch the <Project> build: I can't find its logs or UnrealBuildTool's log."`) when neither `logsDir` nor any UBT log's folder exists. It records nothing in that case.
  - `editorOpen` is true when the newest editor log changed in the last 10 minutes.
  - `lastBuild` comes from parsing the newest editor log and the newest UBT run for this project, whichever is newer. It is not fed to the policy.
- **`describe()`:**
  - `"I'm watching the Orbit build on main until 18:00."`, one sentence per watch, joined with spaces;
  - `"I'm not watching any builds."` when there are none.
- **`handleInboxStop("watch:<id>")`:** cancels and returns `true`. It returns `false` for other ids, and throws if the cancel fails, so the stop stays unconfirmed.
- **`handleInboxDecision`:** "Stop watching" cancels. "Got it" leaves the watch running and clears nothing else.

- [ ] **Step 1: Write failing tests.** Use temp dirs, a temp UBT `Log.txt` passed via `ubtLogPaths`, an injected `watchEditorLogs` fake that exposes its `onBuild`, `now` and `interruptible` from test variables, and `graceMs: 50, tickMs: 60_000` (drive `tick()` by hand).
  - `"stays quiet when a retry fixes the build"`: failure, then a pass before grace, then `tick()` → `raise` never called, and one `holdInDigest` "fixed" line.
  - `"tells a standing failure once, at a good moment"`: failure, wait past grace with `interruptible = false`, then `tick()` → no raise. Set `interruptible = true`, then `tick()` twice → `raise` called once, with `requested: true`, a `buildLineage` with `branch` from a `.git/HEAD` in the temp project, and the decision card set.
  - `"never tells a failure fixed while you were busy"`.
  - `"reads a Rider build from UnrealBuildTool's log"`: write a failure-windows-like UBT log naming the temp project → one result, `source: "ubt"`.
  - `"ignores and never stores another project's build"`: a UBT log for `/other/Nova/Nova.uproject` → no result, and the ledger file text doesn't contain `Nova`.
  - `"a log renamed on editor restart is the same run"`: deliver the same `segmentHeaderLine` from two log file names → one record.
  - `"refuses honestly when there is nothing to read"`: no `Saved/Logs` and no UBT log folder → `no_source`, and the ledger is empty.
  - `"resumes after a restart and closes overdue watches"`: new supervisor on the same ledger file, with one watch still running and one past `endsAt` → one editor watcher started, and one digest end line.
  - `"a log that disappears mid-read is no result"`: delete the UBT log between stat and read → no throw, no result.
  - `"Stop in the inbox cancels the watch"`: `handleInboxStop("watch:<id>")` → `true`, the ledger shows ended `cancelled`, and no tell.
  - `"what are you watching"`: `describe()` with zero and with two watches → exact strings.
- [ ] **Step 2:** `npx vitest run tests/buildWatchSupervisor.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run tests/buildWatchSupervisor.test.ts tests/buildWatchPolicy.test.ts tests/commitments.test.ts`. Expected: PASS.
- [ ] **Step 5:** `node scripts/check-doc-counts.mjs --write`, then commit (`feat(watch): run the build sources and act on the policy`).

### Task 7: Wire it into the daemon

**Files:**
- Create: `src/daemon/handlers/buildWatchHandlers.ts`
- Modify: `src/daemon/runtime.ts`:
  - the options type: add `buildWatchOverrides?: { graceMs?: number; tickMs?: number; pollIntervalMs?: number; ubtLogPaths?: string[] }` next to `hearingOverrides` (~479);
  - the factory deps block and RPC spread, next to `createCompanionHandlers` (~869);
  - `start` after the inbox, Initiative and `fastVoiceTimers.start()` (~3286);
  - the inbox `onStopTask` (~3154) and `onDecisionResolved` hooks;
  - `stop` in `stopWithin` beside `fastVoiceTimers.stop()` (~5321);
  - `getBuildWatch()`.
- Test: `tests/buildWatchDaemon.test.ts`

**Interfaces:**
- **Consumes:** `BuildWatchSupervisor` (Task 6), `ubtLogCandidates` (Task 2), `commitmentsFile` (Task 3), and the daemon's Initiative (`initiative.attentionArbiter`, `initiative.holding`, `initiative.raise`), `MissionInboxStore`, `reach.updateMissionInbox`, the encrypted store and `dataPath`.
- **Produces:**
  - `export function createBuildWatchHandlers(deps: BuildWatchHandlerDeps): BuildWatchHandlers`
  - `export interface BuildWatchHandlers { supervisor(): BuildWatchSupervisor | null; start(): Promise<void>; stop(): Promise<void>; buildRpcHandlers(): Record<string, DaemonRpcHandler>; onInboxStop(task: MissionInboxItem): Promise<void>; onDecisionResolved(decision: MissionInboxDecision, resolution: { allowed?: boolean; option?: string }): Promise<void> }`
  - `interruptible` is implemented as `(state === null || state === "idle_at_desk" || state === "conversational") && !initiative.holding`, where `state = arbiter.currentState()`. Subscribe `arbiter.onObserved(() => void supervisor.tick())`.
  - RPC:
    - `"watches.list"` → `{ ok: true, watches: WatchSummary[] }`
    - `"watches.cancel"` with `{ id: string }` → `{ ok: true, watch: WatchSummary }`, or `{ ok: false, reason, names }`. A missing or non-string `id` throws `Error("watches.cancel needs an id")`.
  - `AstraDaemon.getBuildWatch(): BuildWatchSupervisor | null`
  - `onStopTask` becomes `(task) => { …existing three lines…; return this.buildWatch.onInboxStop(task); }`. `onInboxStop` only acts on `watch:` ids.

- [ ] **Step 1: Write failing tests.** Use a real `AstraDaemon` as in `tests/fastVoiceCommands.test.ts` ~536, with `dataDirOverride`, `workspaceDirOverride`, `startIpcServer: false`, `skipBackgroundTimers: true`, an `encryptionPassphrase`, and `buildWatchOverrides: { graceMs: 50, tickMs: 60_000, pollIntervalMs: 40, ubtLogPaths: [<temp>/ubt/Log.txt] }`.
  - `"lists no watches at first"`: the `watches.list` handler gives `[]`.
  - `"a stop in the Mission Inbox ends the watch"`: `getBuildWatch().watch(...)` on a temp project, then the inbox act `stop` on `watch:<id>` → `stopOutcome` is `stopped`, and `watches.list` shows it ended.
  - `"a standing failure is told once through Initiative"`: spy on `getInitiative().raise`, append a failing build segment to `Saved/Logs/Orbit.log`, wait past grace, call `tick()` → one call with `requested: true`.
  - `"watches resume after the daemon restarts"`.
  - `"runtime.ts stays under its line cap"`: covered by `tests/noUnreferencedModules.test.ts`; run it.
- [ ] **Step 2:** `npx vitest run tests/buildWatchDaemon.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement the factory, then the `runtime.ts` edits. If the cap is tight, move the `onStopTask` body into the factory, as the spec allows.
- [ ] **Step 4:** `npx vitest run tests/buildWatchDaemon.test.ts tests/noUnreferencedModules.test.ts tests/missionInbox.test.ts tests/fastVoiceCommands.test.ts`. Expected: PASS. Then `wc -l src/daemon/runtime.ts` must print ≤ 5500.
- [ ] **Step 5:** `node scripts/check-doc-counts.mjs --write`, then commit (`feat(watch): the daemon keeps build watches, with inbox stop and RPC`).

### Task 8: Asking her: the `watch_build` tool, folder approval, and the `reminders` list

**Files:**
- Create: `src/core/buildWatchTargets.ts` (finding and resolving the project)
- Modify:
  - `src/core/permissions.ts`:
    - `TOOLS.watchBuild = "watch_build"`;
    - `PolicyContext.buildWatchPreview?`;
    - a verdict case;
    - a `settledWatches` WeakMap with `watchFor(input)`, like `orderFor`.
  - `src/core/shipTools.ts`: `ShipServices.buildWatch?`; the `watch_build` tool; the `reminders` list and cancel include build watches.
  - Every other list where `TOOLS.keepWatch` / `"keep_watch"` appears:
    - `requestWords.ts:197`, `toolRouter.ts:288`, `brain.ts:488`, `characterState.ts:259`, `missionSubWorkers.ts:114`, `persona.ts:508`, `riskRules/sequenceGuard.ts:358` and `workflowRunner.ts:2928`.
    - Read each list's own comment and add `watch_build` where its meaning fits a read-only local watch.
    - **Never** add it to the egress lists (`crossDevice.ts` `CROSS_DEVICE_EGRESS_COMMANDS`, `permissions.ts` `OUTBOUND_EXFIL_TOOLS`). Watching reads local files only.
  - `persona.ts`: one line. "Keep an eye on the (Unreal) build" uses `watch_build`; `keep_watch` stays for commands and addresses.
  - `src/daemon/runtime.ts`: pass `buildWatch` into `ShipServices`, and `buildWatchPreview` into the policy context (keep within the cap).
- Test: `tests/buildWatchTool.test.ts`

**Interfaces:**
- **Consumes:** `resolveAmongProjects` (`sharedAttention.ts:322`), `projectPathsInUbtLogs` (Task 2), the supervisor (Task 6), the ledger approvals (Task 3), and `IdeBridgeServer.listWorkspaces()`.
- **Produces:**
  - `export async function findWatchCandidates(input: { workspace: string; approvedRoots: readonly string[]; ideWorkspaces: readonly string[]; ubtLogDirs: readonly string[] }): Promise<string[]>`. It returns `.uproject` files at depth ≤ 2 under the workspace, approved roots and IDE folders, plus `projectPathsInUbtLogs` for each UBT dir. Missing files are dropped and the list is deduplicated.
  - `export function resolveWatchTarget(name: string | undefined, candidates: readonly string[], signals: { ideWorkspaces: readonly string[] }): ProjectResolution`. It narrows by name: an exact case-insensitive basename (without `.uproject`), otherwise a basename starting with the name. Then it calls `resolveAmongProjects(narrowed, { ideWorkspaces }, name)`. With no name, it uses all candidates.
  - `export type BuildWatchPreview = { kind: "ready"; projectPath: string; projectName: string; projectDir: string; needsApproval: boolean; needsUbtApproval: boolean } | { kind: "ambiguous"; question: string } | { kind: "none"; name: string }`
    - `needsApproval` = the project dir is inside neither the workspace nor an approved root.
    - `needsUbtApproval` = `!ledger.ubtLogApproved()`.
  - The verdict for `TOOLS.watchBuild`:
    - `ready` with either approval needed → `{ decision: "ask", sensitive: true, rememberable: false, reason: "Watching reads this project's build logs, its git branch name and UnrealBuildTool's log, and nothing else.", summary: { title: "Let her watch this project's builds?", detail: "Read-only: <Project>'s build logs, its git branch name, and UnrealBuildTool's log.", note: "<projectDir>" } }`, and the preview is stored in `settledWatches`;
    - otherwise `{ decision: "allow" }`.
  - Tool `watch_build` takes params `{ project?: string; until?: string }`. Its replies, exactly:
    - ok: `outcome.promise`, plus ` The last build passed.` or ` The last build failed: <file>:<line>: <message>.` when known, plus, if `until` was given, ` I can't take a deadline yet, so I'll watch for 12 hours.`
    - ambiguous: the ambiguity question;
    - none: `I couldn't find an Unreal project called <name>.`
    - cap: `I'm already watching 8 builds; stop one first.`
    - no_source: the supervisor's message.
    - After an approved ask, call `approveRoot(projectDir)` and `approveUbtLog()` before `watch()`.
  - `reminders`:
    - each listed build watch is the line `Build watch [<id>] <promise>`;
    - `cancel: <id>` tries standing orders, then build watches (`Stopped watching the <Project> build.`), then reminders.

- [ ] **Step 1: Write failing tests:**
  - `"asks once at the PC before watching a project outside approved folders"`: the verdict for a temp project outside the workspace is `ask`, with `sensitive: true` and `rememberable: false`. For the same project after `approveRoot`, it is `allow`.
  - `"an empty approved list approves nothing"`: with no approved roots, a project outside the workspace still gives `ask`. This is the resolver's empty-list-allows-all rule, which must not be reused.
  - `"finds a project named in UnrealBuildTool's log"`: `findWatchCandidates` includes a path that only a temp UBT backup log names.
  - `"asks which Orbit when two match"`: two candidates named Orbit → `ambiguous`, with the question `Which Orbit: experimental or main?`.
  - `"confirms exactly what she is watching"`: the tool reply equals the promise sentence for a temp project with both sources and branch `main`.
  - `"refuses a ninth watch honestly"`: eight watches, then the reply `I'm already watching 8 builds; stop one first.` (Review Focus 4).
  - `"watching the same project again updates it"`: a second call → one ledger entry and one inbox item (Review Focus 4).
  - `"says it can't take a deadline yet"`: with `until: "18:00"`, the reply ends with the 12-hour sentence.
  - `"the reminders tool lists and cancels build watches"`.
  - `"watch_build is never counted as sending data out"`: `OUTBOUND_EXFIL_TOOLS` and `CROSS_DEVICE_EGRESS_COMMANDS` don't contain it. Export the sets for the test if they aren't exported.
- [ ] **Step 2:** `npx vitest run tests/buildWatchTool.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `buildWatchTargets.ts`, then the permission case, the tool, the `reminders` change and the registry entries.
- [ ] **Step 4:** `npx vitest run tests/buildWatchTool.test.ts tests/permissions*.test.ts tests/shipTools*.test.ts tests/toolRouter*.test.ts tests/noUnreferencedModules.test.ts`. Expected: PASS. Then `wc -l src/daemon/runtime.ts` ≤ 5500.
- [ ] **Step 5:** `node scripts/check-doc-counts.mjs --write`, then commit (`feat(watch): ask her to watch a build, with one approval per project folder`).

### Task 9: "What are you watching?" and "stop watching" by voice

**Files:**
- Modify: `src/core/fastVoiceCommands.ts`:
  - `FastVoiceCommandKind` gains `"watch"`;
  - `ParsedFastVoiceCommand` gains `{ kind: "watch"; subcommand: "list" } | { kind: "watch"; subcommand: "cancel"; target: string | null }`;
  - the ownership classification;
  - the parse, placed before the `app_launch` fallthrough;
  - the handler block in `tryHandleFastVoiceCommand`;
  - `FastVoiceCommandContext` gains `buildWatch?: Pick<BuildWatchSupervisor, "list" | "describe" | "cancel"> | null` and `standingOrders?: Pick<StandingOrders, "list" | "cancel"> | null`.
- Modify: `src/daemon/handlers/voiceAudioHandlers.ts`. Add deps `getBuildWatch` and `getStandingOrders`, passed into the context at ~217. Feed them from `runtime.ts` at ~912.
- Test: `tests/fastVoiceCommands.test.ts` (append)

**Interfaces:**
- **Ownership:**
  - `list`: `{ owner: "daemon_service", mutating: false, requiresDesktopLocalHook: false, allowedWhenScreenLocked: false, canonicalCommand: "watch.list" }`. It is refused when the screen is locked, because it names projects.
  - `cancel`: the same with `mutating: true` and `canonicalCommand: "watch.cancel"`.
- **Phrases.** Tests list them all.
  - list: `what are you watching`, `what are you watching?`, `what are you keeping an eye on`, `are you watching anything`.
  - cancel: `stop watching`, `stop watching the orbit build`, `stop watching orbit`, `you can stop watching the build`.
  - Must stay unmatched by `watch`: `stop`, `stop the timer`, `watch out`.
- **Replies, exactly:**
  - list: `buildWatch.describe()`. If standing orders exist, add ` I'm also keeping watch on: <title>[, <title>…].` (drop "also" when there's no build watch). With no build watch and no order: `I'm not watching anything.`
  - cancel, named or unique → `Stopped watching the <Project> build.` A target matching a standing order's title instead → `Stopped keeping watch on <title>.`
  - Several and no name → `Which one: <A> or <B>?`, with zero side effects.
  - No match → `I'm not watching anything called <target>.`
  - `buildWatch` null → `ok: false`, reply `I can't check that right now.`
  - `dryRun` → the same reply text with zero side effects (`cancel` not called).

- [ ] **Step 1: Write failing tests:**
  - parse cases for every phrase above;
  - ownership flags;
  - every reply above with stub `buildWatch` and `standingOrders`;
  - the locked screen refuses both;
  - dry-run makes no `cancel` call;
  - daemon-level: `daemon.handleFastVoiceUtterance("what are you watching", { source: "desktop" })` replies `I'm not watching anything.`
- [ ] **Step 2:** `npx vitest run tests/fastVoiceCommands.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run tests/fastVoiceCommands.test.ts tests/voiceControl*.test.ts`. Expected: PASS. Then `wc -l src/daemon/runtime.ts` ≤ 5500.
- [ ] **Step 5:** Commit (`feat(watch): ask what she is watching, or stop it, by voice`).

### Task 10: Changelog, then verify the whole branch

**Files:**
- Modify: `CHANGELOG.md`. Add an `## [Unreleased]` → `### Added` entry for the build watch, written for users:
  - what you can say;
  - both sources;
  - the quiet and once-only rules;
  - the folder approval;
  - limits: no deadlines yet, phone in step 2, Unreal only.
- Modify `docs/CLAIMS.md` only if README text claims the feature (step 1 adds no README claim).

- [ ] **Step 1:** Write the changelog entry.
- [ ] **Step 2:** `npm run typecheck`. Expected: exit 0.
- [ ] **Step 3:** `npx eslint .`. Expected: exit 0.
- [ ] **Step 4:** `node scripts/check-doc-counts.mjs`. Expected: `Doc counts: PASS`.
- [ ] **Step 5:** `npx vitest run`. Expected: all files pass. A known timing flake (`p5WaylandCompositorPerch`, `daemonHearing`) must pass on rerun before it is called a flake.
- [ ] **Step 6:** `npm run test:e2e`. Expected: all files pass.
- [ ] **Step 7:** `wc -l src/daemon/runtime.ts`. Expected: ≤ 5500.
- [ ] **Step 8:** Commit (`docs(changelog): the build watch`).
