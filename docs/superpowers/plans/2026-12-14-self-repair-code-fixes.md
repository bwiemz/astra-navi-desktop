# Self-repair part 3: code fixes — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When one of her own tools crashes with a programming error, she fixes her own code while he's away: a
failing test, exact edits, checks in a no-network sandbox, up to his try limit. One finished fix then waits for his
OK at the PC. Apply puts it in his folder and keeps it on its own branch.

**Architecture:**

- New module folder `src/core/selfRepair/codeFix/`. It holds fixed code only; her brain writes two JSON answers per
  try (a test, then edits) and nothing it says is run as a command.
- Part 2's own-code hint gains the error's name, the column and caller frames. A bundle frame is translated to `src/`
  at record time.
- Code-fix jobs live in their own sealed journal, `codeFixes.jsonl`. They're run by a `CodeFixService` that the
  self-repair subsystem builds and wires.
- The desktop's Repair log card gains code-fix rows: Apply / Not now / Discard, then Undo and Restart now.

**Tech stack:**

- Strict TypeScript on Node 24, with type stripping. zod 4 and vitest 5.
- bubblewrap, through `buildWorkspaceSandboxArgs` and `runBwrapCommand`.
- git, with part 3's own safety flags.
- node-llama-cpp, in a child process, with a JSON-schema grammar.
- The TypeScript compiler API, loaded at run time from the checkout's `node_modules`.

**Spec:** `docs/superpowers/specs/2026-12-14-self-repair-code-fixes-design.md`. Brandon approved it on 2026-12-14
(7e3f4303), and the conditions were folded in at ba9403f8 and 22353b51. Read it before any task. Where this plan
and the spec differ, the "Decisions made while planning" below say why, and Brandon approves them with this plan.

## For Brandon: one question, and the calls I made

**Question (yours): should code fixes have their own switch?** The spec says code fixes are "off by default and
opt-in, like part 2". Part 2 is actually **on** by default (`selfRepair.enabled` defaults to true), so that sentence
contradicts itself.

- **(a) A separate setting, "Fix bugs in her own code", off until you turn it on** (my pick). It works in your git
  folder and uses the graphics card for long stretches, so it should be your choice to switch on.
- **(b) The same switch as part 2.** Code fixes would then be on as soon as this merges.

The plan is written for (a). With (b), skip Task 12 step 5 and the switch check in Task 11.

**Decisions made while planning** (each one changes or narrows something in the approved spec):

1. **Apply's "at the PC" check is part 3's own.**
   - The mission manager's `pcOnly` token can only be spent inside its own merge, and nothing in the app calls it
     today. So Apply uses its own check, refused under exactly the token's conditions:
     - the request didn't come from her window on this PC (`pc_local_console`);
     - you're away, the PC is locked, or hands-off is on;
     - any taint flag is set (from `getEffectiveSafetyState()`).
   - The click carries the SHA-256 of the exact diff the card showed. If the stored diff differs, nothing is applied.
   - Single use comes from the job itself: a write-ahead `ready` → `applied` step that can only happen once.
   - A token minted and spent in the same call would add nothing to that.
2. **The fix brain runs only as a Node child with node-llama-cpp.**
   - The second-llama-server route isn't built: the managed server is off by default, and there's no `llama-server`
     on PATH here.
   - If nothing fits beside her running brain:
     - when she runs on the managed server, that server writes the fix, with its JSON-schema support;
     - when she runs in process, the job waits for a later window, and the log says why.
   - On your 32 GB card, a 27B fits beside a 9B, so waiting should be rare.
3. **Fences gain a fourth kind: guarded words.**
   - Some gates are spread over many files (hands-off, taint, own words, `pcOnly`, the owner checks). Rather than list
     every function, an edit is refused if any line it removes or adds contains one of a fixed list of identifiers
     (Task 3).
   - It's stricter than the spec, never looser.
4. **Source maps are written `hidden`** (separate `.map` files, and no `sourceMappingURL` comment in the bundle), and
   they're left out of packaged builds. Nothing reads them while she runs.
5. **Each try's working copy is a detached worktree** under her scratch folder, from part 3's own small git layer
   (spec §8 left this to the builder).
   - With the mission manager, each try would create an `astra/mission-*` branch in your repository.
   - With this layer, your repository gains a branch only at Apply.
6. **Dreaming doesn't start while a code fix is working.**
   - This needs a two-line check in the dreaming runner (`src/daemon/syncConnectorsHandlers.ts`), which belongs to
     another session.
   - The check reads a small shared "code fix busy" flag, so `runtime.ts` gains no lines.
   - Task 9 asks that file's owner on the board first.
7. **Faults also record the error's name** (TypeError, ReferenceError or RangeError). Part 2's class
   ("programming") is too coarse for "the test fails with the recorded error".

## Global constraints

- Features go to `next`. Branch `feat/self-repair-code`, worktree `.claude/worktrees/self-repair-code`.
- **`src/daemon/runtime.ts` gains no net lines.** It's at 5,452 of `RUNTIME_MAX_LOC = 5_500`. New daemon logic goes
  in `src/core/selfRepair/codeFix/` and `src/daemon/selfRepairSubsystem.ts`.
- **Where code fixes run:** Linux only (`process.platform === "linux"`), from a git checkout only (D1), and never in a
  packaged build (`isPackagedRoot`).
- **Local only:** no network in the sandbox, no hosted AI, no telemetry.
- **Try limit:** `selfRepair.maxAttempts` (default 10, min 3, max 20).
- **Per try:**
  - 15 minutes for the brain's two answers together;
  - 10 minutes for the checks;
  - at most 3 changed files and 80 changed lines (added plus removed), the new test excluded.
- **Names and identity:**
  - Her test's path: `tests/selfRepairCodeFix/<job-id>.test.ts`.
  - Job ids: `randomUUID().slice(0, 8)`, re-drawn on a clash.
  - The kept branch: `astra/fix-<job-id>`.
  - Author and committer: `Astra Navi (self-repair) <self-repair@astra-navi.invalid>`, with `-c commit.gpgsign=false`.
    Never his name, email or key.
- **Timings:**
  - A declined fix isn't offered again for the same fault for 30 days, unless he picks Try again.
  - The window is checked every 5 minutes while jobs are queued, and not at all otherwise.
  - While working, the stop watch runs every 15 s.
- **The fix brain's fit:** a model fits when `sizeBytes × 1.1 + 1.5 GiB ≤ free VRAM × 0.9`, measured with her
  running brain loaded. Biggest first.
- **The error message reaches the brain** only in a known V8 shape, with names matching `[A-Za-z_$][\w$]{0,63}`.
- **The checks' Node** is the `node` first on PATH at daemon start, resolved with `realpath`. Its major version must
  equal `node-version` in `.github/workflows/ci.yml` (`"24"`). `/usr/bin/node` (26) is never used.
- **Writing rules:**
  - Prettier on your own lines only: never `prettier --write` a whole existing file.
  - Run `npm run typecheck`, `npx eslint <changed files>` and `npx vitest run <tests>` before every commit.
- **Live runs:**
  - `ASTRA_NAVI_NO_OS_KEYRING=1` and a throwaway data folder.
  - Never the large brain.
  - Check `.claude/coordination/BOARD.md` and `nvidia-smi` before using the card.
- **His standing rules:** never touch `voiceCloneStudio.ts`, `voiceStudioPack.ts` or `setReferenceClip` (no voice
  cloning). Never expose the raw character model (fan-use rules).

## Review focus

The five conditions most likely to bite in real use that the spec only implies. Each line is pinned by a test in
the task named.

1. **An edit path that dodges a fence** is refused (Task 3), whichever form it takes:
   - `src/../package.json`, `./src/core/permissions.ts` or `SRC/core/x.ts`;
   - an absolute path;
   - a symlink under `src/` that points outside.
2. **He comes back during a long typecheck.**
   - The sandbox's whole process group is killed within one watch interval, and the fix brain is stopped.
   - The try isn't counted, and the worktree is removed (Task 9).
3. **A restart while a job is `working`, and while one is `ready`** (Tasks 7 and 10).
   - The open try isn't counted, and the job is queued again.
   - The ready fix's patch survives, and Apply works after the restart.
4. **His folder changed between `ready` and Apply.** In each case nothing is applied, and the plain refusal or re-make
   is shown (Task 10):
   - a new commit on the same branch;
   - another branch checked out at the same commit;
   - a detached `HEAD`;
   - an untracked file already at the test's path;
   - an uncommitted change in a file the fix touches.
5. **A bundle frame whose map points into `node_modules`** (a dependency inlined into the bundle), or a missing or
   corrupt `.map` (Task 1).
   - No code-fix job starts. Part 2's record is still written, and the tool's own error path is untouched.

---

### Task 1: Faults carry the error name, the column and callers, translated to `src/`

**Files:**

- Modify:
  - `src/core/selfRepair/signature.ts`: add `RawFrame`, `ErrorName` and `ownCodeFrames`; rebuild `ownCodeFrame` on
    top of them.
  - `src/core/agentTools.ts:714-735` (`hintOwnCodeFault`).
  - `src/core/selfRepair/supervisor.ts`: `RepairHint.codeSuspect`, `recordOwnCode`, and the supervisor's options.
  - `src/core/selfRepair/journal.ts`: the `job-end` `codeSuspect` schema and type.
  - `electron.vite.config.ts` and `electron-builder.yml`.
- Create: `src/core/selfRepair/codeFix/translate.ts`.
- Tests:
  - Create `tests/selfRepairCodeFixTranslate.test.ts`.
  - Modify `tests/selfRepairSignature.test.ts`, `tests/selfRepairHints.test.ts` and `tests/selfRepairJournal.test.ts`.

**Interfaces:**

- Produces:
  - In `signature.ts`:
    - `export type ErrorName = "TypeError" | "ReferenceError" | "RangeError"`;
    - `export type RawFrame = { path: string; line: number; column: number }` (an absolute path, 1-based);
    - `export function ownCodeFrames(error: unknown, srcRoot: string, packaged?: boolean): { errorName: ErrorName; top: RawFrame; callers: RawFrame[] } | null`.
      The callers are at most 5, each under `srcRoot`, and in stack order.
  - In `translate.ts`:
    - `export function translateFrame(frame: RawFrame, checkoutRoot: string, cache?: Map<string, SourceMap | null>): string | null`.
      It returns `"src/<path>:<line>"`.
    - `export function translateFault(frames: { top: RawFrame; callers: RawFrame[] }, checkoutRoot: string): { topFrame: string; callers: string[] } | null`.
      It returns null when the top frame can't be translated, and drops any caller that can't be.
  - `codeSuspect` (in the hint, in `RepairJob` and in the `job-end` record) gains `errorName?: ErrorName` and
    `callers?: string[]`. The hint also gains `frames?: { top: RawFrame; callers: RawFrame[] }`; that one is never
    journaled.
  - `RepairSupervisorOptions` gains
    `translateFault?: (frames: { top: RawFrame; callers: RawFrame[] }) => { topFrame: string; callers: string[] } | null`.
- **How translation works:**
  - A frame already under `<checkoutRoot>/src/` is used as it is, as `src/...:line`.
  - A frame under `<checkoutRoot>/out/` is translated with `<file>.map`, read with `readFileSync` and cached per file:
    `new SourceMap(JSON.parse(text)).findEntry(line - 1, column - 1)` (both 0-based), then `originalLine + 1`.
  - `originalSource` is resolved against the map file's folder, and must land under `<checkoutRoot>/src/`.
  - Anything else gives null. It never throws.

- [ ] **Step 1: Write the failing tests.** Each pins the assertion named.
  - `tests/selfRepairSignature.test.ts`:
    - `"ownCodeFrames keeps the column and up to five of her caller frames"`: a stack with 7 own frames gives
      `callers.length === 5`, and `top.column` equals the stack's column.
    - `"ownCodeFrames names the error"`: a `RangeError` gives `errorName === "RangeError"`.
    - `"ownCodeFrame still returns rootName/rel:line"`: the existing cases keep passing unchanged.
  - `tests/selfRepairCodeFixTranslate.test.ts` builds a temp checkout with `src/core/a.ts`, an `out/main/index.js`,
    and a hand-written `index.js.map`:
    - `"a bundle frame maps to its src line"`: the result is `"src/core/a.ts:12"`.
    - `"a src frame is used as it is"`.
    - `"a frame mapping into node_modules gives null"` (review focus 5).
    - `"a missing map gives null"` and `"a corrupt map gives null"` (review focus 5).
    - `"translateFault drops callers that do not translate and keeps the order of the rest"`.
  - `tests/selfRepairHints.test.ts`: `"an own-code fault records the translated top frame, errorName and callers in job-end"`,
    using a supervisor built with a `translateFault` fake. A second case: `"a fault that does not translate still records part 2's raw frame"`.
  - `tests/selfRepairJournal.test.ts`: `"job-end round-trips errorName and callers"`, and `"a job-end without them still parses"`.
  - Add a config test (in `tests/selfRepairCodeFixTranslate.test.ts`):
    `"electron.vite main build writes hidden maps and keeps typescript external"`. It reads the config text and checks
    `sourcemap: "hidden"` and that `"typescript"` is in `external`. It also checks that `electron-builder.yml` lists
    `"!out/**/*.map"`.
- [ ] **Step 2: Run them; they fail.**
      Run: `npx vitest run tests/selfRepairSignature.test.ts tests/selfRepairCodeFixTranslate.test.ts tests/selfRepairHints.test.ts tests/selfRepairJournal.test.ts`
      Expected: the new cases FAIL (missing exports and fields).
- [ ] **Step 3: Implement.**
  - `ownCodeFrames`: the existing frame regex gains the column.
  - In `hintOwnCodeFault`, the hint passes `errorName` and `frames`. It stays inside its own `try`, and still returns
    on a null top frame.
  - In `recordOwnCode`, call `translateFault` when it's given, inside its own `try`; on null or a throw, keep the
    raw `topFrame`. The translated `topFrame` also replaces part 2's `Code:` line.
  - Config:
    - add `sourcemap: "hidden"` beside `emptyOutDir` in `main.build`;
    - add `"typescript"` to `main.build.rollupOptions.external`;
    - add `"!out/**/*.map"` under `files:` in `electron-builder.yml`.
- [ ] **Step 4: Run the tests and the type check; they pass.**
      Run the Step 2 command plus `npm run typecheck`. Expected: all PASS.
- [ ] **Step 5: Commit.** Message: `feat(self-repair): record her own-code faults with the error name, column and callers, translated to src`.

### Task 2: Git layer, base stamp and eligibility

**Files:**

- Create:
  - `src/core/selfRepair/codeFix/git.ts`;
  - `src/core/selfRepair/codeFix/eligibility.ts`;
  - `src/core/selfRepair/codeFix/types.ts`, holding the shared types below.
- Test: create `tests/selfRepairCodeFixGit.test.ts`. It uses real temp repos (`git init`, with `user.*` set by `-c`
  per command).

**Interfaces:**

- Produces (in `types.ts`):
  - `export type BaseStamp = { commit: string; branch: string | null }`, where `branch: null` means detached.
  - `export type CodeFixEnv = { checkoutRoot: string; base: BaseStamp; nodeBinary: string }`.
- Produces (in `git.ts`):
  - `export const CODE_FIX_GIT_FLAGS: readonly string[] = ["-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null","-c","protocol.ext.allow=never"]`.
    These are the same three flags as `missionWorktree.ts:48`.
  - `export type GitResult = { code: number; stdout: string; stderr: string }`.
  - `export function runGit(args: readonly string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number }): Promise<GitResult>`.
    It uses `execFile("git", [...CODE_FIX_GIT_FLAGS, ...args])`, with `env: withGitSafetySettings({ ...process.env, ...opts.env })`,
    and a 30 s default timeout. It never throws on a non-zero exit.
  - `export const SELF_REPAIR_IDENTITY = { name: "Astra Navi (self-repair)", email: "self-repair@astra-navi.invalid" } as const`.
  - `export function identityEnv(): NodeJS.ProcessEnv`, which returns `GIT_AUTHOR_NAME/EMAIL` and
    `GIT_COMMITTER_NAME/EMAIL`. Every commit call also passes `-c user.name=… -c user.email=… -c commit.gpgsign=false`.
  - Queries:
    - `export async function headCommit(repo: string): Promise<string>`, a 40-hex commit;
    - `export async function headBranch(repo: string): Promise<string | null>`, null when detached;
    - `export async function dirtyTracked(repo: string, paths?: readonly string[]): Promise<string[]>`, which runs
      `status --porcelain=v1 --untracked-files=no`, or `--untracked-files=all` for the given paths.
  - Worktrees:
    - `export async function addDetachedWorktree(repo: string, dir: string, commit: string): Promise<void>`;
    - `export async function removeWorktree(repo: string, dir: string): Promise<void>`, which runs
      `worktree remove --force`, then `rm -rf`, then `worktree prune`, and never throws.
- Produces (in `eligibility.ts`):
  - `export function ciNodeMajor(ciYml: string): number | null`. Every `node-version:` value in the file must agree.
  - `export type Eligibility = { ok: true; env: CodeFixEnv } | { ok: false; reason: string }`.
  - `export async function checkEligibility(opts: { ownCodeRoot: string; platform?: NodeJS.Platform; pathEnv?: string; probeBwrap?: () => Promise<boolean> }): Promise<Eligibility>`.
    - `checkoutRoot` is `dirname(ownCodeRoot)`.
    - It refuses, each with a fixed plain reason:
      - on a platform other than linux;
      - in a packaged build;
      - with no `.git` (dir or file);
      - when tracked files are dirty;
      - when there's no `node` on PATH, or its major differs from `ciNodeMajor`;
      - when bwrap isn't there (`probeBwrapAvailable`);
      - when `typescript` doesn't resolve from the checkout.

- [ ] **Step 1: Write the failing tests.**
  - `"headBranch is null on a detached HEAD and the name on a branch"`.
  - `"dirtyTracked ignores untracked files unless a path is named"`.
  - `"addDetachedWorktree creates no branch"`: `git branch --list` is unchanged.
  - `"removeWorktree leaves no registration behind"`.
  - `"identityEnv and the commit flags never use the repo's own user"`: commit in a repo whose local config sets
    another user, then `git log -1 --format=%an%ae%cn%ce` equals the identity twice.
  - `"ciNodeMajor reads 24 from the repo's ci.yml"` (the real file), and `"returns null when versions disagree"`.
  - `"checkEligibility refuses dirty tracked files, a non-linux platform, a packaged root and a mismatched node major"`.
    Each case gets its own reason string.
- [ ] **Step 2: Run them; they fail.**
      Run: `npx vitest run tests/selfRepairCodeFixGit.test.ts`. Expected: FAIL, missing module.
- [ ] **Step 3: Implement the signatures above.** The node major comes from `<node> --version`. The node is resolved
      by walking `pathEnv` for an executable `node`, then `realpathSync`.
- [ ] **Step 4: Run the tests; they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(self-repair): a small git layer and the checks for where her code fixes may run`.

### Task 3: Fences, path safety and the TypeScript parser

**Files:**

- Create:
  - `src/core/selfRepair/codeFix/fences.ts`;
  - `src/core/selfRepair/codeFix/tsParser.ts`.
- Test: create `tests/selfRepairCodeFixFences.test.ts`.

**Interfaces:**

- Produces (in `tsParser.ts`):
  - `export type TsApi = typeof import("typescript")`. It's a type-only import, so nothing is bundled.
  - `export function loadTypeScript(checkoutRoot: string): TsApi | null`, via
    `createRequire(join(checkoutRoot, "package.json"))("typescript")`.
  - Lookups:
    - `export function enclosingFunctionText(ts: TsApi, source: string, line: number): { name: string; start: number; end: number; text: string } | null`;
    - `export function declarationText(ts: TsApi, source: string, name: string): string | null`, for a function,
      class, method or variable declaration with that name;
    - `export function importsText(ts: TsApi, source: string): string`.
  - `export function newSwallowingCatches(ts: TsApi, before: string, after: string, lines: readonly number[]): number`.
    It counts catch clauses that are new in `after` inside the functions enclosing `lines`, where the block is empty
    or holds only `return` statements.
- Produces (in `fences.ts`):
  - `export const FENCES: { readonly paths: readonly string[]; readonly declarations: readonly { path: string; name: string }[]; readonly markers: readonly string[]; readonly guardedWords: readonly string[] }`,
    with the starting values below.
  - `export function matchesFence(path: string, glob: string): boolean`. It supports `*` (no slash) and a trailing
    `/**` only.
  - `export type Edit = { path: string; search: string; replace: string }`.
  - `export function checkEdits(edits: readonly Edit[], read: (path: string) => string | null, worktree: string, ts: TsApi): string[]`.
    It returns plain reasons, and an empty array means allowed.
- **`FENCES.paths`** (spec §6.1):
  - His standing rules:
    - `src/core/voiceCloneStudio.ts` and `src/core/voice/voiceStudioPack.ts`;
    - `src/core/modelKey.ts`, `src/core/modelBundle.ts`, `src/main/modelFiles.ts`, `src/core/keyRecovery.ts`,
      `src/core/encryptedStore.ts` and `src/core/sealed*.ts`.
  - Self-repair and its sandbox:
    - `src/core/selfRepair/**`;
    - `src/core/missionWorktree.ts`, `src/core/isolatedWorkspace.ts`, `src/core/microSandbox.ts` and
      `src/core/rlmPythonRepl.ts`;
    - `src/daemon/selfRepairSubsystem.ts`.
  - Permissions and approval:
    - `src/core/permissions.ts`, `src/core/agentTools.ts` and `src/core/riskRules/**`;
    - `src/core/missions.ts`, `src/core/missionInbox.ts`, `src/core/missionLease.ts`, `src/core/station*.ts` and
      `src/shared/missionInbox.ts`.
  - What she says is true: `src/core/claims.ts`, `src/core/followThrough.ts` and `src/core/requestWords.ts`.
  - Outside text: `src/core/voice/selfEcho.ts` and `src/core/contextPulseTaint.ts`.
  - Who may talk to her: `src/daemon/ipcServer.ts`, `src/daemon/windowsPipeOwner.ts` and `src/core/localApiServer.ts`.
  - Pack signatures and audits: `src/core/workshopPack.ts`, `src/core/communityPublisherKeys.ts` and
    `src/core/avatarStudioExport.ts`.
  - Secrets, routing and keyring:
    - `src/core/dataRoutingPolicy.ts`, `src/core/gitRepoSafety.ts`, `src/core/shell.ts` and
      `src/core/credentialScrub.ts`;
    - `src/main/safeStorageKeyring.ts`.
  - Before writing these, the implementer greps for any other secret, keyring or store file, adds it, and lists the
    additions in the report.
- **`FENCES.declarations`:**
  - `{src/core/fastVoiceCommands.ts, forbiddenWhileLocked}` and `{src/core/fastVoiceCommands.ts, isLockScreenRefusal}`;
  - `{src/core/brain.ts, isQueuedTurn}`;
  - `{src/main/index.ts, setHandsOff}` and `{src/main/index.ts, syncHandsOffConsumers}`.
- **`FENCES.markers`:** `["setReferenceClip"]`.
- **`FENCES.guardedWords`** are whole words, matched in a removed or added line:
  - `handsOff`, `screenLocked`;
  - `tainted`, `readOutsideText`, `outsideText`, `contextPulseTaint`, `audioTaint`, `visualTaint`, `vaultRagTaint`;
  - `ownTurnWords`, `requestOwnWords`, `vouched`;
  - `pcOnly`, `pc_local_console`;
  - `isAuthorizedSender`, `fromMissionControlWindow`.
- **`checkEdits` refuses an edit when:**
  - The path is unsafe:
    - it's absolute, holds a `..` or `.` segment, a backslash or a `./` prefix, or doesn't start with exactly `src/`
      (case-sensitive);
    - or any segment from the worktree down is a symlink, checked with `lstat` (the file must already exist).
  - The path matches `FENCES.paths`.
  - The file's text holds a marker, before or after the edit.
  - A fenced declaration's text differs before and after the edit.
  - A line the edit removes or adds holds a guarded word.
  - `search` occurs zero times, or more than once.
  - The replacement adds `.skip(`, `.only(`, `.todo(`, `.skipIf(`, `.runIf(` or `.fails(`.

- [ ] **Step 1: Write the failing tests.**
  - `"every fenced path matches at least one file and every declaration and guarded word exists"`. It runs against
    the real `src/`: a glob matches at least one file, `declarationText` finds every declaration, and every guarded
    word appears somewhere in `src/`.
  - `"edit paths that dodge a fence are refused"` (review focus 1). The table has `src/../package.json`,
    `./src/core/permissions.ts`, `SRC/core/x.ts`, `/abs/src/x.ts`, `src/core/../core/permissions.ts`, and a symlink
    `src/core/link.ts` pointing outside, made in a temp worktree.
  - `"an edit to a fenced file, glob or marker file is refused"`. It covers `src/core/sealedFile.ts`, a file
    containing `setReferenceClip`, and `src/core/selfRepair/codeFix/fences.ts` itself.
  - `"an edit inside isQueuedTurn is refused, and one elsewhere in the same file is allowed"`. It uses a fixture file
    with the same shape.
  - `"a line holding a guarded word cannot be removed or added"`.
  - `"search must occur exactly once"`.
  - `"newSwallowingCatches counts an added empty catch and an added return-only catch on the crash path"`.
- [ ] **Step 2: Run them; they fail.**
      Run: `npx vitest run tests/selfRepairCodeFixFences.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the signatures above.**
- [ ] **Step 4: Run the tests and the type check; they pass.**
      Run: `npx vitest run tests/selfRepairCodeFixFences.test.ts && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(self-repair): the fences her code fixes can never cross, checked in code`.

### Task 4: What the brain is given, and its two answers

**Files:**

- Create:
  - `src/core/selfRepair/codeFix/brief.ts`;
  - `src/core/selfRepair/codeFix/answers.ts`.
- Test: create `tests/selfRepairCodeFixBrief.test.ts`.

**Interfaces:**

- Consumes: `CodeFault` (below), and `TsApi`, `enclosingFunctionText` and `importsText` (Task 3).
- Produces (in `types.ts`):
  `export type CodeFault = { tool: string; errorName: ErrorName; topFrame: string; callers: string[]; message?: string; base: BaseStamp; recordedAt: number }`.
- Produces (in `brief.ts`):
  - `export function safeMessage(message: string | undefined): string | undefined`. It keeps only these shapes, each
    name matching `[A-Za-z_$][\w$]{0,63}`:
    - `Cannot read properties of (undefined|null) (reading 'NAME')`;
    - `Cannot set properties of (undefined|null) (setting 'NAME')`;
    - `NAME is not a function`, `NAME is not defined`, `NAME is not iterable`;
    - `Invalid array length`, `Maximum call stack size exceeded`.
  - `export const BRIEF_BUDGET_CHARS = 24_000`.
  - `export function buildBrief(fault: CodeFault, worktree: string, ts: TsApi): string`. It's made of fixed headings
    plus:
    - the error name and the safe message;
    - the frames;
    - the enclosing function of the top frame, with the file's imports;
    - each caller's function, trimmed to the budget, nearest first;
    - the existing `tests/<basename>.test.ts` when there is one, its first 150 lines.
  - `export function feedbackForNextTry(stage: TryStage, output: string): string`, cut to 4,000 chars.
  - `export const TEST_SYSTEM: string` and `export const EDITS_SYSTEM: string`. These are fixed texts. Both say: the
    test must let the error propagate (no `expect(...).toThrow`/`not.toThrow` around the crashing call), and the
    edits must fix the cause.
- Produces (in `answers.ts`):
  - `export const TestAnswer = z.object({ test: z.string().min(1).max(12_000) })`, and `TEST_ANSWER_SCHEMA`, the
    JSON schema of it.
  - `export const EditsAnswer = z.object({ edits: z.array(z.object({ path: z.string(), search: z.string().min(1), replace: z.string() })).min(1).max(6), why: z.string().min(1).max(600) })`,
    and `EDITS_ANSWER_SCHEMA`.
  - `export function checkTestText(text: string): string[]`. It refuses `.only/.skip/.todo/.skipIf/.runIf/.fails`;
    no `it(` or `test(`; an import other than `vitest`, `node:*`, or a relative path resolving under `src/` or
    `tests/helpers/`; and more than 200 lines.

- [ ] **Step 1: Write the failing tests.**
  - `"safeMessage keeps each known V8 shape and drops anything else"`. The drops include
    `Cannot read properties of undefined (reading 'a b')`, a 65-character name, and a message with a URL.
  - `"buildBrief never holds the tool's input, output or message beyond the safe shape"`. The fault's `tool` input
    marker must not appear.
  - `"buildBrief stays within BRIEF_BUDGET_CHARS"`.
  - `"buildBrief includes the existing module test when there is one"`.
  - `"checkTestText refuses .only, imports from outside src and tests/helpers, and a test with no it()"`.
  - `"TEST_ANSWER_SCHEMA and EDITS_ANSWER_SCHEMA match their zod schemas"`, using `z.toJSONSchema`.
- [ ] **Step 2: Run them; they fail.**
      Run: `npx vitest run tests/selfRepairCodeFixBrief.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests; they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(self-repair): what her code-fix brain is given, never outside text, and its two answers`.

### Task 5: Sandbox runs and the checks

**Files:**

- Create:
  - `src/core/selfRepair/codeFix/sandbox.ts`;
  - `src/core/selfRepair/codeFix/checks.ts`;
  - `src/core/selfRepair/codeFix/importScan.ts`.
- Test: create `tests/selfRepairCodeFixChecks.test.ts`.

**Interfaces:**

- Produces (in `sandbox.ts`):
  - `export type SandboxResult = { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string }`.
  - `export type SandboxRunner = (argv: readonly string[], opts: { worktree: string; wallMs: number; signal?: AbortSignal }) => Promise<SandboxResult>`.
  - `export function createSandboxRunner(env: { checkoutRoot: string; nodeBinary: string }, run?: typeof runBwrapCommand): SandboxRunner`.
    It builds the arguments like this:
    - `buildWorkspaceSandboxArgs` with `workDir: worktree` and these mounts:
      - `<checkoutRoot>/node_modules` → `/work/node_modules`, read-only;
      - `nodeBinary` → `/mounts/node/bin/node`, read-only;
    - then `--setenv PATH /mounts/node/bin:/usr/bin:/bin --chdir /work -- node ...argv`, run through `run`.
  - Vite's cache must be writable while `node_modules` is read-only. The implementer finds the mechanism and records
    it in the report: a vitest CLI flag for `cacheDir` into `/work/.cache`, or `--tmpfs /work/node_modules/.vite`.
- Produces (in `importScan.ts`): `export function findImportingTests(worktree: string, changed: readonly string[]): string[]`.
  It finds top-level `tests/*.test.ts` files with a static `import … from`, `import()` or `vi.mock()` specifier that
  resolves to a changed file.
- Produces (in `checks.ts`):
  - `export type CheckName = "new test" | "importing tests" | "typecheck" | "eslint" | "prettier"`.
  - `export type CheckResult = { name: CheckName; ok: boolean; output: string }`.
  - `export function reproduces(vitestJson: unknown, fault: Pick<CodeFault, "errorName" | "topFrame">): { ok: true } | { ok: false; reason: string }`.
    It's ok only when the run had at least one failed assertion, and:
    - the first failure message starts with `${errorName}:`;
    - the failure's stack names the top frame's file and line, as `src/x.ts:LINE` (any column).
  - `export async function runChecks(ctx: { run: SandboxRunner; worktree: string; testPath: string; changed: readonly string[]; changedLines: ReadonlyMap<string, readonly number[]>; wallMs: number; signal?: AbortSignal }): Promise<CheckResult[]>`.
    - It stops at the first failure, in this order:
      1. vitest on the new test;
      2. vitest on the importing tests (skipped when there are none);
      3. `tsc --noEmit -p tsconfig.node.json`, then `-p tsconfig.web.json`, each with `--max-old-space-size=4096`;
      4. eslint on the changed files;
      5. prettier on the changed lines.
    - The prettier check runs `prettier <file>` to stdout, and fails if any line differing between the patched and
      the formatted text falls on a changed line.
    - vitest runs as `node node_modules/vitest/vitest.mjs run --reporter=json --outputFile=/work/.codefix/<name>.json <files>`.

- [ ] **Step 1: Write the failing tests.**
  - `"createSandboxRunner mounts node_modules and the CI node read-only and sets PATH"`. It asserts on the argv a fake
    `run` receives.
  - `"reproduces is ok only for the recorded error name at the recorded file and line"`, against a recorded vitest
    JSON fixture. It covers a TypeError at the right line, a TypeError elsewhere, an AssertionError, and a run that
    passed.
  - `"findImportingTests finds direct imports and vi.mock specifiers"`.
  - `"runChecks stops at the first failing check"`.
  - `"the prettier check ignores lines the patch did not touch"`.
- [ ] **Step 2: Run them; they fail.**
      Run: `npx vitest run tests/selfRepairCodeFixChecks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests; they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Verify in a real sandbox (manual, Linux with bwrap).**
  - Make a detached worktree of `HEAD` in the scratch folder.
  - Run `tests/selfRepairSignature.test.ts` through `createSandboxRunner` from a short `node -e` script, with the
    PATH node.
  - Expected: exit 0, and a JSON report with every test passing. No network was needed, and `node_modules` stayed
    read-only.
  - Record the command and its output in the report. Remove the worktree.
- [ ] **Step 6: Commit.** Message: `feat(self-repair): run her fix checks in the no-network sandbox on the CI version of Node`.

### Task 6: One try

**Files:**

- Create: `src/core/selfRepair/codeFix/tryRunner.ts`.
- Test: create `tests/selfRepairCodeFixTry.test.ts`. It uses a real temp git repo, a fake `FixBrain`, and a fake
  `SandboxRunner` whose answers come from a script.

**Interfaces:**

- Consumes:
  - `addDetachedWorktree` and `removeWorktree` (Task 2);
  - `checkEdits`, `newSwallowingCatches` and `loadTypeScript` (Task 3);
  - `buildBrief`, `feedbackForNextTry`, `TestAnswer`, `EditsAnswer` and `checkTestText` (Task 4);
  - `runChecks` and `reproduces` (Task 5).
- Produces (in `types.ts`):
  - `export type TryStage = "brain" | "isolate" | "patch" | "verify"`;
  - `export type ReadyFix = { base: BaseStamp; patch: string; digest: string; testPath: string; test: string; note: string; checks: CheckName[]; brain: string; swallowsError: boolean; files: string[] }`.
    `digest` is the hex SHA-256 of `patch`.
- Produces (in `tryRunner.ts`):
  - `export interface FixBrain { readonly label: string; ask(req: { system: string; user: string; schema: Record<string, unknown>; maxTokens: number; signal: AbortSignal }): Promise<string>; stop(): Promise<void> }`.
  - `export type TryOutcome = { kind: "passed"; ready: ReadyFix } | { kind: "failed"; stage: TryStage; summary: string; feedback: string } | { kind: "interrupted" } | { kind: "gone"; reason: string }`.
  - `export async function runTry(input: { jobId: string; fault: CodeFault; base: BaseStamp; n: number; feedback: string | null; replay?: ReadyFix; env: CodeFixEnv; scratchDir: string }, deps: { brain: FixBrain | null; run: SandboxRunner; ts: TsApi; signal: AbortSignal; now: () => number }): Promise<TryOutcome>`.
    - `base` is the job's own base (Task 7), never the daemon's.
    - `brain` may be null only when `replay` is given.
- **What `runTry` does:**
  1. It makes the worktree at `<scratchDir>/code-fix/<jobId>-<n>`, from `input.base.commit`. If that commit is
     gone from the repository, it returns `gone`, with the reason "Its code is no longer in your folder."
  - **With `replay`** (a re-make after his folder moved on, Task 10), the brain is skipped:
    - it writes `replay.test`, which must still reproduce. If the test passes before any change, it returns `gone`,
      with "The bug no longer happens in your folder.";
    - it applies the `src/` part of `replay.patch` with `git apply --exclude='tests/selfRepairCodeFix/*'`. If that
      doesn't apply, the try `failed` at patch;
    - it runs every check, as below.
  2. It asks for the test (`TEST_SYSTEM`, the brief plus feedback, `TEST_ANSWER_SCHEMA`, `maxTokens: 4096`), writes
     it to `tests/selfRepairCodeFix/<jobId>.test.ts`, and checks the text. It runs the test, which must
     `reproduces`.
  3. It asks for the edits (`EDITS_SYSTEM`, with the test and the reproduction output). It runs `checkEdits`, applies
     the edits, and enforces the size limits.
  4. It runs `runChecks`.
  5. On a pass, it runs `git add -A` and `git diff --cached <base>` to produce the patch. The note is the fixed lines
     (error name, frame, try n of the limit, checks) plus the brain's `why`.
  6. The worktree is removed in `finally`.
- **Limits and interruptions:**
  - The brain gets 15 min for both answers together, through one `AbortSignal.timeout` combined with `deps.signal`.
    The checks get 10 min (`wallMs`).
  - An abort from `deps.signal` gives `interrupted`.
  - A brain timeout, JSON that doesn't parse, or a failed check gives `failed`, with the stage and a one-line summary
    of at most 200 characters.

- [ ] **Step 1: Write the failing tests.**
  - `"a test that does not reproduce fails the try at isolate with the reason"`.
  - `"edits refused by a fence fail the try at patch and nothing is written"`.
  - `"an edit over 80 changed lines or 3 files fails at patch"`.
  - `"a passing try returns a patch that holds the src change and the new test, and a digest of it"`.
  - `"an abort while the checks run returns interrupted and removes the worktree"`.
  - `"an added return-only catch on the crash path marks swallowsError"`.
  - `"the brain's malformed JSON fails at brain with a summary, never throwing"`.
  - `"a replayed fix on a moved base skips the brain and re-runs every check"`.
  - `"a replay whose test passes before any change is gone"`, and `"a base commit missing from the repo is gone"`.
  - `"the code-fix test path is inside vitest's include and outside its excludes"`. It reads `vitest.config.ts`'s
    `test.include`, or `configDefaults.include` from `vitest/config` when none is set, and its excludes or
    `configDefaults.exclude`.
- [ ] **Step 2: Run them; they fail.**
      Run: `npx vitest run tests/selfRepairCodeFixTry.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `runTry`.**
- [ ] **Step 4: Run the tests; they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(self-repair): one try at fixing her own code: a failing test, exact edits, every check`.

### Task 7: The code-fix journal and job queue

**Files:**

- Create:
  - `src/core/selfRepair/codeFix/journal.ts`;
  - `src/core/selfRepair/codeFix/queue.ts`.
- Test: create `tests/selfRepairCodeFixJournal.test.ts`.

**Interfaces:**

- Produces (in `types.ts`):
  - `export type CodeFixState = "queued" | "working" | "ready" | "applied" | "declined" | "gave_up" | "cancelled"`.
  - `export type CodeFixTry = { n: number; brain: string; startedAt: number; endedAt: number | null; result: "failed" | "passed" | "interrupted" | null; stage: TryStage | null; summary: string | null }`.
  - `export type CodeFixJob = { id: string; fault: CodeFault; base: BaseStamp; state: CodeFixState; tries: CodeFixTry[]; joined: number; ready: ReadyFix | null; applied: { commit: string; branch: string; detachedHead: boolean } | null; undone: { commit: string } | null; told: boolean; detail: string | null; createdAt: number; endedAt: number | null }`.
- **Records** (`t` values), all with `jobId` and `at`, zod-checked, and skipped on read when invalid:
  - `cf-queued {fault}` and `cf-joined`;
  - `cf-try-start {n, brain}` and `cf-try-end {n, result, stage, summary}`;
  - `cf-ready {ready}` and `cf-told`;
  - `cf-applied {commit, branch, detachedHead}` and `cf-undone {commit}`;
  - `cf-declined`, `cf-try-again` and `cf-remake {base}`;
  - `cf-ended {outcome: "gave_up" | "cancelled", detail?}`.
- Produces (in `journal.ts`):
  - `export class CodeFixJournal`, with `constructor(file: string, log?: SealedLog)`.
  - Methods: `useEncryptedStore(enc)`, `append(record)` and `jobs(): Promise<CodeFixJob[]>`. These follow part 2's
    `RepairJournal` methods of the same names.
  - The file is `join(dataDir, "codeFixes.jsonl")`.
  - When folding on read, a `cf-try-start` with no end is `interrupted`, and doesn't count toward the limit.
  - `base` is `fault.base` until a `cf-remake`, then that record's base.
  - A `working` job with an open try folds back to `queued`.
- Produces (in `queue.ts`):
  - `export const DECLINE_QUIET_MS = 30 * 24 * 60 * 60 * 1000`.
  - `export function faultKey(f: CodeFault): string`, which is `${f.errorName}|${f.topFrame}`.
  - `export function admit(jobs: readonly CodeFixJob[], fault: CodeFault, now: number): { kind: "join"; jobId: string } | { kind: "new" } | { kind: "quiet"; until: number }`.
    - It joins a queued or working job with the same key.
    - It's `quiet` when a job with the same key was declined less than `DECLINE_QUIET_MS` ago, with no later
      `cf-try-again`.
  - `export function nextQueued(jobs: readonly CodeFixJob[]): CodeFixJob | null`, oldest first.
  - `export function countedTries(job: CodeFixJob): number`. Interrupted tries aren't counted.

- [ ] **Step 1: Write the failing tests.**
  - `"records round-trip and an invalid record is skipped"`.
  - `"a restart during a try folds the job back to queued with that try uncounted"` (review focus 3).
  - `"a ready fix survives a reload with its patch, digest and test intact"` (review focus 3).
  - `"the same fault joins the open job"`.
  - `"a declined fault is quiet for 30 days, and Try again ends the quiet"`.
  - `"nextQueued is oldest first"`.
- [ ] **Step 2: Run them; they fail.**
      Run: `npx vitest run tests/selfRepairCodeFixJournal.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests; they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(self-repair): a write-ahead journal and queue for her code-fix jobs`.

### Task 8: The fix brain

**Files:**

- Create:
  - `src/core/selfRepair/codeFix/brainPick.ts`;
  - `src/core/selfRepair/codeFix/brainChild.ts`, the child entry, run from source by the CI node;
  - `src/core/selfRepair/codeFix/brainHost.ts`.
- Test: create `tests/selfRepairCodeFixBrain.test.ts`.

**Interfaces:**

- Produces (in `brainPick.ts`):
  - `export type FixBrainCandidate = { label: string; path: string; sizeBytes: number }`.
  - `export const FIT_OVERHEAD = 1.1`, `export const CONTEXT_RESERVE_BYTES = 1.5 * 1024 ** 3` and
    `export const FREE_VRAM_SHARE = 0.9`.
  - `export function pickFixBrain(candidates: readonly FixBrainCandidate[], freeVramBytes: number | null): FixBrainCandidate | null`.
    It returns the biggest candidate that fits, and null when `freeVramBytes` is null.
  - `export function listFixBrainCandidates(modelsDirPath: string): FixBrainCandidate[]`.
    - It lists the `BRAIN_MODELS` text brains (`models.ts:153`) with `isDownloadedSync` true, plus his custom brains
      that are on disk with no missing shards (`CustomBrainModelManager.list()`, `customBrainModel.ts:921`).
    - The implementer confirms each source's path field, and notes it in the report.
- Produces (in `brainChild.ts`):
  - `export async function handleRequest(model: ChildModel, line: string): Promise<string>`. It's pure, for tests.
  - The child speaks a JSON-lines protocol on stdin and stdout:
    - request `{ id, system, user, schema, maxTokens }`;
    - reply `{ id, text }` or `{ id, error }`.
  - It loads the model from `argv[2]`, with node-llama-cpp `getLlama()` and `loadModel({ modelPath })`. Each request
    gets a fresh `LlamaChatSession` with `llama.createGrammarForJsonSchema(schema)`. The context is 16,384 tokens.
  - `ChildModel` is a small interface that hides node-llama-cpp, so tests pass a fake.
- Produces (in `brainHost.ts`):
  - `export async function startChildBrain(opts: { nodeBinary: string; checkoutRoot: string; candidate: FixBrainCandidate; spawnImpl?: typeof spawn }): Promise<FixBrain>`.
    It spawns `nodeBinary src/core/selfRepair/codeFix/brainChild.ts <path>`, with `cwd: checkoutRoot`.
  - An abort sends `{ id, cancel: true }` and rejects the request.
  - `stop()` sends SIGTERM, then SIGKILL after 3 s.
  - `export function managedServerBrain(server: { complete(req: ProviderCompletionRequest): Promise<{ text: string }> }, label: string): FixBrain`.
    It passes `responseSchema`. This is the fallback when she runs on the managed server.
- `brainChild.ts` isn't imported by `src/`, so `tests/noUnreferencedModules.test.ts` will flag it. The test file
  imports `handleRequest`. If the check still fails, add it to that test's entry-point list, with a comment saying
  why.

- [ ] **Step 1: Write the failing tests.**
  - `"pickFixBrain takes the biggest that fits within free VRAM × 0.9 after overhead"`. With 24 GiB free, candidates
    of 17 GiB, 20 GiB and 6 GiB pick the 17 GiB one.
  - `"pickFixBrain is null when nothing fits or VRAM is unknown"`.
  - `"handleRequest answers with the fake model's JSON and reports errors per id"`.
  - `"startChildBrain round-trips a request with a fake child process and kills it on stop"`.
  - `"managedServerBrain passes the schema as responseSchema"`.
- [ ] **Step 2: Run them; they fail.**
      Run: `npx vitest run tests/selfRepairCodeFixBrain.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and `tests/noUnreferencedModules.test.ts`; they pass.** Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(self-repair): the biggest local brain that fits writes her code fixes, in its own process`.

### Task 9: The window, the stop watch and the service

**Files:**

- Create:
  - `src/core/selfRepair/codeFix/window.ts`;
  - `src/core/selfRepair/codeFix/busy.ts`;
  - `src/core/selfRepair/codeFix/service.ts`.
- Modify: `src/daemon/syncConnectorsHandlers.ts:~816`, the dreaming runner's re-entry guard. Ask its owner on the
  board first.
- Test: create `tests/selfRepairCodeFixService.test.ts`, using `FakeRepairClock`, an in-memory `CodeFixJournal`
  (`SealedLog` in a temp dir), and fakes for `runTry` and the brain.

**Interfaces:**

- Consumes: `runTry` (Task 6), the queue and journal (Task 7), and `pickFixBrain`, `startChildBrain` and
  `managedServerBrain` (Task 8).
- Produces (in `busy.ts`):
  - `export function markCodeFixWorking(dataDir: string, on: boolean): void`;
  - `export function isCodeFixWorking(dataDir: string): boolean`.
  - A module-level `Set<string>`, keyed by data folder, so two daemons in one test process don't share the flag.
- Produces (in `window.ts`):
  - `export async function windowOpen(probe: () => Promise<DreamingWindowState>, dreaming: { enabled: boolean; running: boolean; lastCheckedAt: number | null }, now: number): Promise<{ open: true; state: DreamingWindowState } | { open: false; reason: string }>`.
    - It's open only when `canRunMemoryDreaming({ ...state, enabled: true })` allows it.
    - Dreaming must not be running.
    - When dreaming is enabled, it must have checked since the window began: `lastCheckedAt ≥ now − idleMinutes × 60_000`.
  - `export function shouldStop(state: DreamingWindowState): string | null`. It names the reason when any of these
    hold: `!userAway`, `gameActive`, `conversationActive`, or `gpuTempC ≥ MAX_DREAM_GPU_TEMP_C` (72).
- Produces (in `service.ts`):
  - `export type CodeFixDeps`, with these fields:
    - `journal`, `env: CodeFixEnv`, `scratchDir`, `dataDir`, `clock: RepairClock` and `maxAttempts: () => number`;
    - `probe: () => Promise<DreamingWindowState>` and `dreaming: () => { enabled; running; lastCheckedAt }`;
    - `freeVramBytes: () => Promise<number | null>` and `candidates: () => FixBrainCandidate[]`;
    - `managedServer: () => { complete(req: ProviderCompletionRequest): Promise<{ text: string }> } | null`. This is
      structural, because a core module must not import from `src/daemon/`;
    - `runTry?` and `startBrain?`, for tests;
    - `onChanged: (jobs: CodeFixJob[]) => void`, `onReady: (job: CodeFixJob) => void` and
      `onGaveUp: (job: CodeFixJob) => void`.
  - `export class CodeFixService`. `start()` first removes `<scratchDir>/code-fix` and runs `git worktree prune` in
    the checkout, so a crash leaves nothing behind. It has:
    - `start(): Promise<void>` and `stop(): Promise<void>`;
    - `enqueue(fault: CodeFault): Promise<void>`;
    - `jobs(): CodeFixJob[]`;
    - `stopJob(id: string): Promise<void>`, `discard(id: string): Promise<void>` and `tryAgain(id: string): Promise<void>`.
  - Ticks:
    - `CHECK_MS = 5 * 60_000`, scheduled only while a job is queued.
    - `WATCH_MS = 15_000` while working: it runs `probe()` and `shouldStop`; a stop aborts the try, and the brain is
      stopped.
  - **Running a job:**
    - One job at a time, with `markCodeFixWorking` held while working.
    - The brain is started once per window and stopped when the window ends.
    - `cf-try-start` is written before each try, and `cf-try-end` after it.
    - A pass writes `cf-ready`, then calls `onReady`. Reaching the limit writes `cf-ended gave_up`, then calls
      `onGaveUp`.
    - An interrupted try writes nothing more; it shows as `interrupted` and isn't counted.
    - A `gone` outcome writes `cf-ended cancelled`, with its reason as `detail`.
    - The next try gets the last try's feedback.
- **Change to the dreaming runner:** next to the `dreamingRunning` re-entry guard, add
  `if (isCodeFixWorking(<its data dir>)) return <the same "skipped" shape the re-entry guard returns>;`.

- [ ] **Step 1: Write the failing tests.**
  - `"no job starts while dreaming is running or has not checked in this window"`.
  - `"a stop during a try aborts it within one watch interval, kills the run, stops the brain and leaves the try uncounted"`
    (review focus 2). The fake `runTry` resolves `interrupted` when its signal aborts. Assert the abort happened
    within `WATCH_MS` of the probe saying `userAway: false`.
  - `"tries stop at maxAttempts with gave_up and onGaveUp once"`.
  - `"a pass writes cf-ready before onReady"`.
  - `"the window is checked every 5 minutes only while a job is queued"`.
  - `"isCodeFixWorking is true only while a try runs, per data folder"`.
  - `"when nothing fits and she runs on the managed server, that server writes the fix; when she runs in process, the job waits with a reason"`.
- [ ] **Step 2: Run them; they fail.**
      Run: `npx vitest run tests/selfRepairCodeFixService.test.ts`. Expected: FAIL.
- [ ] **Step 3: Post on the board, then implement.**
  - Post the dreaming-runner change on `.claude/coordination/BOARD.md`, naming the two lines, and ask
    `syncConnectorsHandlers.ts`'s owner.
  - Then implement the service and the guard.
  - Add a dreaming test case: `"dreaming skips while a code fix is working"`. Put it in the existing dreaming test
    file that covers `dreamingRunning`.
- [ ] **Step 4: Run the tests; they pass.** Run the Step 2 command, plus that dreaming test file. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(self-repair): her code fixes run only while he's away and stop the moment he's back`.

### Task 10: Apply, Undo and Discard

**Files:**

- Create: `src/core/selfRepair/codeFix/apply.ts`.
- Modify: `src/core/selfRepair/codeFix/service.ts`, to add `apply` and `undo`.
- Test: create `tests/selfRepairCodeFixApply.test.ts`, using real temp repos and their checkouts.

**Interfaces:**

- Consumes: the git layer (Task 2) and `ReadyFix` (Task 6).
- Produces (in `apply.ts`):
  - `export type ApplyRequest = { digest: string; channel: string }`.
  - `export type PcState = { away: boolean; safety: MissionSafetyState | null }`.
  - `export function applyRefusal(req: ApplyRequest, pc: PcState, ready: ReadyFix): string | null`. It names the
    reason when:
    - the channel isn't `"pc_local_console"`;
    - he's away;
    - `safety` is null, or has `handsOff`, `locked`, `remote` or any taint flag set (`tainted`, `readOutsideText`,
      `audioTaint`, `visualTaint`, `contextPulseTaint`, `vaultRagTaint`);
    - the digest differs from `ready.digest`.
  - `export type ApplyResult = { kind: "applied"; commit: string; branch: string; detachedHead: boolean } | { kind: "remake"; reason: string } | { kind: "refused"; reason: string }`.
  - `export async function applyFix(jobId: string, ready: ReadyFix, env: Pick<CodeFixEnv, "checkoutRoot">, scratchDir: string): Promise<ApplyResult>`. In order:
    1. If `headCommit ≠ ready.base.commit`, or `headBranch ≠ ready.base.branch`, it returns `remake`.
    2. If `dirtyTracked(checkoutRoot, ready.files ∪ {ready.testPath})` isn't empty, it returns `refused`. That check
       includes an untracked file at the test's path.
    3. It makes a temp detached worktree at the base, runs `git apply --index` on the patch, and commits with the
       identity, the flags and the full note. It runs `git branch astra/fix-<jobId> <commit>`, then removes the
       worktree.
    4. It runs `git merge --ff-only <commit>` in the checkout. A failure returns `refused`, with git's message
       reduced to a plain sentence.
    5. It returns `applied`, with `detachedHead` set to `ready.base.branch === null`.
  - `export async function undoFix(commit: string, files: readonly string[], env: Pick<CodeFixEnv, "checkoutRoot">, detachedHead: boolean): Promise<{ kind: "undone"; commit: string } | { kind: "refused"; reason: string }>`.
    It runs the same per-file dirty check, then `git revert --no-edit <commit>` with the identity.
- Produces (in `service.ts`):
  - `apply(id: string, req: ApplyRequest, pc: PcState): Promise<ApplyResult>`. It refuses unless the job is `ready`.
    `cf-applied` is written before the result goes back.
  - On `remake`: `cf-remake {base: current}`, and the job is queued again. Its next try is a `runTry` with
    `replay: job.ready` (Task 6). A pass makes it `ready` on the new base, with a new digest, and his earlier OK
    doesn't carry over. A failed replay goes on with normal brain tries, counted from the next try number.
  - `undo(id: string, pc: PcState): Promise<…>`, under the same PC conditions minus the digest.

- [ ] **Step 1: Write the failing tests.**
  - `"applyRefusal refuses another channel, away, a locked PC, hands-off, any taint, a missing safety state and a different digest"`.
  - `"apply on a branch fast-forwards it by one commit authored by the self-repair identity, and keeps astra/fix-<id>"`.
  - `"apply on a detached HEAD moves HEAD to the kept branch's own commit and reports detachedHead"`.
  - `"a new commit since the base, or another branch at the same commit, gives remake and changes nothing"` (review
    focus 4).
  - `"an uncommitted change in a fixed file, or an untracked file at the test path, refuses and changes nothing"`
    (review focus 4).
  - `"undo reverts with the same identity"`.
  - `"apply after a reload works from the journaled patch"` (review focus 3).
  - `"a remake queues the job with a replay of the stored fix on the new base"`.
  - `"a second apply of the same job is refused"`.
- [ ] **Step 2: Run them; they fail.**
      Run: `npx vitest run tests/selfRepairCodeFixApply.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests; they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(self-repair): apply her verified fix on his OK at the PC, keep it as a branch, and undo it`.

### Task 11: Daemon wiring, RPCs and reports

**Files:**

- Create: `src/core/selfRepair/codeFix/report.ts`.
- Modify:
  - `src/daemon/selfRepairSubsystem.ts`: build the service in `start()`, feed it, add the RPCs, and extend the
    self-check line.
  - `src/core/config.ts:312-318`: add `codeFixes: z.boolean().default(false)` to `selfRepair` (question (a)).
  - `src/main/settingsSchema.ts:135`, `src/shared/settings.ts:306,756` and `src/main/settingsIpc.ts:865,1458`: pass
    `codeFixes` through.
  - `src/shared/repairEvents.ts`: add `CodeFixView`.
- Test: create `tests/selfRepairCodeFixDaemon.test.ts`, using `makeRig` from `tests/helpers/selfRepairHost.ts`.
  Modify `tests/selfRepairSettings.test.ts` (defaults and patch cases).

**Interfaces:**

- Consumes: `CodeFixService` (Tasks 9 and 10), `checkEligibility` (Task 2) and `translateFault` (Task 1).
- Produces:
  - **The `SelfRepairDaemon` seam** gains optional methods that `AstraDaemon` already has, so `runtime.ts` gains no
    lines:
    - `getScratchDir?(): string`;
    - `getMissions?(): { getEffectiveSafetyState(): MissionSafetyState } | null`;
    - `getDreamingStatus?(): { enabled: boolean; running: boolean; lastCheckedAt: number | null }`.
      The implementer checks `runtime.ts:1303`'s actual shape and maps it.
  - **RPCs** (`rpcHandlers`):
    - `repair.codeFix.list`, which returns `{ enabled: boolean; eligible: boolean; reason?: string; jobs: CodeFixView[] }`;
    - `repair.codeFix.apply {jobId, digest, channel}`;
    - `repair.codeFix.undo {jobId, channel}`;
    - `repair.codeFix.discard {jobId}`, `repair.codeFix.stop {jobId}` and `repair.codeFix.tryAgain {jobId}`;
    - `repair.codeFix.build`, which runs `<nodeBinary> node_modules/electron-vite/bin/electron-vite.js build` in
      `checkoutRoot` with a 5-minute limit, and returns `{ ok, output }`.
  - **`CodeFixView`:** `{ id, state, tool, frame, errorName, tries: {n, result, stage, summary}[], maxAttempts, ready?: { diff, test, note, checks, brain, swallowsError, digest }, applied?: { branch, detachedHead }, detail? }`.
  - **In `report.ts`:**
    - `codeFixSpoken(job)`. For ready: `While you were away I fixed a bug in my own code. It's in the Repair log, waiting for your OK.`
      For gave up: `I tried to fix a bug in my own code ${n} times and couldn't. The Repair log has what I tried.`
    - `codeFixRow(job, now)` and `codeFixCheckLine(job)`, as fixed text.
    - `detachedNote(branch)`: `Your folder isn't on a branch. The fix is saved on ${branch}.`
- **Wiring in `start()`:**
  - When `selfRepair.enabled && selfRepair.codeFixes` and `checkEligibility({ ownCodeRoot })` passes, build the
    service and start it.
    - `ownCodeRoot` is the same `fileURLToPath(new URL("..", import.meta.url))` that `agentTools.ts` uses. Pass it
      from a shared exported constant, instead of computing it twice.
  - Pass `translateFault` into the supervisor's options, bound to `env.checkoutRoot`.
  - The service's dependencies:
    - `probe` is `probeDreamingWindow({ enabled: true, yieldToGames: true, gameActive: daemon.getGameWatch()?.current() != null, conversationActive: daemon.getBrain()?.isTurnActive() === true, lastTurnEndedAtMs: 0 })`.
      `isTurnActive` covers phone turns too.
    - `freeVramBytes` comes from `readLinuxGpuVram()`.
    - `candidates` is `listFixBrainCandidates(<the models folder the daemon uses>)`.
    - `managedServer` is `daemon.getManagedLlamaServer()`, used only while she runs on it.
    - `scratchDir` is `daemon.getScratchDir()`.
  - The subsystem's `stop()` awaits `service.stop()`, which aborts a running try and stops the brain child.
  - In `afterOutcome`, a `needs_code_fix` job whose `codeSuspect.topFrame` starts with `src/` and has an `errorName`
    goes to `enqueue`, with `message: safeMessage(job.detail)` and `base: env.base` (the stamp taken when this daemon started).
  - `onReady` and `onGaveUp` call `daemon.getInitiative()?.raise({ kind: "alert", urgency: "digestible", key: "code-fix:<id>", target: "code-fix", text, plain, requested: false })`.
    A digestible alert is queued while he's away and told on his return with "While you were away:"
    (`attention.ts:991-1003`). Then `cf-told` is written. At start, a ready job that isn't told yet is raised again.
  - The service's changes go out through `broadcastEvent("repair:changed", …)`, as part 2's do.

- [ ] **Step 1: Write the failing tests.**
  - `"with codeFixes off nothing is built and repair.codeFix.list says so"`.
  - `"an ineligible checkout lists the plain reason"`.
  - `"a needs_code_fix outcome with a src frame is enqueued, and one with an out/ frame is not"`.
  - `"a ready fix raises one digestible alert with the fixed wording and is not raised again after a restart once told"`.
  - `"repair.codeFix.apply refuses a channel other than pc_local_console"`.
  - `"self_check gains one line for the newest code-fix job"`.
  - Update the defaults in `tests/selfRepairSettings.test.ts` to `{ enabled: true, maxAttempts: 10, codeFixes: false }`.
- [ ] **Step 2: Run them; they fail.**
      Run: `npx vitest run tests/selfRepairCodeFixDaemon.test.ts tests/selfRepairSettings.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Then check `wc -l src/daemon/runtime.ts`: it must still read 5452.
- [ ] **Step 4: Run all `tests/selfRepair*.test.ts`, plus `tests/noUnreferencedModules.test.ts` and
      `tests/p3ArchitectureBoundaries.test.ts`.** Expected: PASS.
- [ ] **Step 5: Commit.** Message: `feat(self-repair): wire her code fixes into the daemon, its reports and the self-repair switch`.

### Task 12: The Repair log card, PC-only buttons, Restart now, and the setting

**Files:**

- Modify:
  - `src/renderer/src/mission-control/repairs.ts`: code-fix rows, plus actions on `RepairLogActions`.
  - `src/main/missionControlIpc.ts`: the handlers, each behind `fromMissionControlWindow(event)`, plus reading the
    code-fix list into the view.
  - `src/preload/workbench.ts` and `src/shared/missionControl.ts` (`MissionControlBridge`).
  - `src/renderer/src/workbench/main.ts`, to wire the actions.
  - `src/renderer/settings.html:823-837` and `src/renderer/src/settings.ts:333-336,534-539`: the switch.
- Create: `src/main/codeFixRestart.ts`.
- Test: modify `tests/selfRepairCard.test.ts`. Create `tests/selfRepairCodeFixDesktop.test.ts`.

**Interfaces:**

- Consumes: the RPCs from Task 11.
- Produces:
  - IPC channels, each passing `channel: "pc_local_console"` to the daemon:
    - `mc:code-fix-apply {jobId, digest}` and `mc:code-fix-undo {jobId}`;
    - `mc:code-fix-discard {jobId}`, `mc:code-fix-stop {jobId}` and `mc:code-fix-try-again {jobId}`;
    - `mc:code-fix-restart`.
  - `export async function buildThenRelaunch(deps: { build(): Promise<{ ok: boolean; output: string }>; relaunch(): void }): Promise<{ ok: boolean; message: string }>`.
    It calls `relaunch` only when the build passed. `relaunch` uses the same `app.relaunch()` + exit path as
    `src/main/index.ts:1569`.
  - **Card rows:**
    - `ready` shows:
      - the summary, and what broke (error name, file and function);
      - the diff, in a `<pre>`, as text, never HTML;
      - the test, the note, and the checks passed;
      - the brain;
      - a red "Swallows an error" badge when `swallowsError`;
      - Apply, Not now and Discard. Not now only folds the row for this session.
    - `applied` shows "Takes effect at her next start", Undo, and Restart now (only when the daemon is embedded),
      plus `detachedNote` when `detachedHead`.
    - `queued` and `working` show the try line and Stop.
    - `declined` and `gave_up` show Try again.
    - Each try's summary goes in a `<details>`.

- [ ] **Step 1: Write the failing tests.**
  - `tests/selfRepairCard.test.ts`:
    - `"a ready code fix shows the diff as text, the test, the note, the checks and Apply/Not now/Discard"`;
    - `"swallowsError shows the red badge"`;
    - `"an applied fix on a detached HEAD shows the detached note, Undo and Restart now"`.
  - `tests/selfRepairCodeFixDesktop.test.ts`:
    - `"mc:code-fix-apply from another sender is refused before any daemon call"`;
    - `"apply forwards the shown digest and pc_local_console"`;
    - `"buildThenRelaunch never relaunches on a failed build and says so"`.
  - Settings: `"the code-fix switch loads off and patches selfRepair.codeFixes"` (question (a)).
- [ ] **Step 2: Run them; they fail.**
      Run: `npx vitest run tests/selfRepairCard.test.ts tests/selfRepairCodeFixDesktop.test.ts tests/selfRepairSettings.test.ts`.
      Expected: FAIL.
- [ ] **Step 3: Implement the rows, the IPC handlers, the bridge and `buildThenRelaunch`.**
- [ ] **Step 4: Run the tests; they pass.** Same command, plus `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Add the setting** (only if Brandon picks (a)). Add a checkbox `#selfRepair-codeFixes` under
      `sec-self-repair`, labelled "Fix bugs in her own code (while you're away, with your OK before anything changes)".
      Load and save it like `#selfRepair`.
- [ ] **Step 6: Commit.** Message: `feat(self-repair): the Repair log card shows her ready fixes with Apply, Undo and Restart now, at the PC only`.

### Task 13: Docs, a live run, and the PR

**Files:**

- Modify:
  - `scripts/check-doc-counts.mjs:6`, the header comment. It names `tests/selfRepairCodeFix/` as the one nested
    folder, left out of the count on purpose (spec §5.4).
  - `docs/superpowers/specs/2026-12-14-self-repair-code-fixes-design.md`: amend §5.7, §5.8, §6.1 and §7 to the
    "Decisions made while planning", and to his answer on the switch.

- [ ] **Step 1: Update the header and the spec, then run `node scripts/check-doc-counts.mjs`.** Expected: PASS.
- [ ] **Step 2: Live run (throwaway; follow the live-run rules in Global constraints).**
  - Check the board and `nvidia-smi` first, and post the run on the board.
  - Make a temp clone of the branch, with a planted bug: one deliberate `TypeError` in a small tool function, as a
    commit in the clone only.
  - From a script under the scratch folder, build `CodeFixService` against that clone, with:
    - a probe forced open;
    - the PATH node;
    - real bwrap;
    - a small brain from the list (Qwen3.5 4B or 9B; never the large one).
  - Enqueue the planted fault.
  - Expected:
    - a try reproduces it, and either passes to `ready` (record the diff and the checks) or gives up with each try's
      summary;
    - `applyFix` on the clone fast-forwards it and makes `astra/fix-<id>` with the self-repair identity;
    - nothing touched `/home/brandon/Projects/AI Chan`.
  - Then a second run from the clone's daemon (CLI, from source, with `ASTRA_NAVI_NO_OS_KEYRING=1` and a throwaway
    data folder): calling the planted tool records a `needs_code_fix` job with `errorName`, a `src/` top frame and
    callers.
  - Record both in the report, then remove the clone and the scratch files.
- [ ] **Step 3: Run the full suite.**
  - Run `npm run typecheck && npx eslint <every changed file> && npx vitest run`. Expected: all PASS, apart from the
    known flakes on the board.
  - Run Prettier on your own lines only.
- [ ] **Step 4: Commit, push, and open the PR into `next`.**
  - The body lists the planning decisions and his answer.
  - Merge when every check passed on the final head and the PR is CLEAN (merge-when-green rule). Skipped is not passed.
- [ ] **Step 5: Clean up.** After the merge, remove the worktree, the branch and the scratch files, and report what
      was freed.
