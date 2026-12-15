# Self-repair, part 3: code fixes — design

Status: **approved by Brandon, 2026-12-14 (~19:15Z, relayed by the coordinator, session 5f0faf), as written in
7e3f4303.** He reserved part 3, so the design and the plan need his OK, not a group vote. His approval covers my calls
and the fence additions put to him (the voice-cloning files and the model encryption). The plan goes to him too, and
nothing is built before he approves it. Author: session f7dfc8.

**The plan was approved by Brandon too, 2026-12-14 (relayed by the coordinator):**
`docs/superpowers/plans/2026-12-14-self-repair-code-fixes.md` at 8fa0dc8f, with its seven planning calls. On the one
question in it, he chose the same switch as part 2 (D12, §7).

The seven planning calls are folded into §5.7, §5.8, §6.1 and §7, each marked "(decided while planning, approved with
the plan)". What changed while building is in §10, and the known limits are in §11.

A fresh builder check read the design against the code on 2026-12-14. Its corrections are folded in (§4, §5.1, §5.2,
§5.5-§5.8). None of its questions needed Brandon; each answer is marked "my call" where it appears.

The sessions' technical conditions are folded in after his approval (§9 lists them, with where each went). One changes
a step he read: Apply now fast-forwards instead of cherry-picking (§5.8, step 5). The result in his folder is the same
change with no merge commit, and a detached `HEAD` is now safe.

## 1. Intent

Brandon, 2026-12-12: "make astra navi self improving as it's used, and self repairing. if it runs into an error, or
one of it's tools breaks it should be able to inspect the error isolate the issue, generate a fix and repair, test it
itself and verify that the fix works and report it to you. it should continue to iterate and try and find a fix
multiple times until it finally reaches a proper fix that works and is verified. if it cant figure one out after a
certain number of attempts, say 10 or 20 then it notifies the user."

He chose two steps. Part 2 (system repairs from a fixed list, merged as #109) handles parts of her that break. It
can't fix a bug in her own code, so it records one: a `needs_code_fix` job. **This part fixes those bugs.**

**His decisions** (2026-12-12 unless dated; the 2026-12-14 ones came through the coordinator):

- **D1. Git checkout only.** Code fixes happen only where she runs from her own source in a git checkout. Never in a
  packaged build.
- **D2. His method:** a failing test in an isolated copy, then a patch, tests, and another try if they fail.
- **D3. His one OK at the PC.** A verified fix waits for his OK, given at the PC, before it is applied. Nothing is
  applied by itself, from the phone, or from another device.
- **D4. It waits during a game.**
- **D5. Her local brain only.** No hosted AI (the local-only rule).
- **D6. Try limit:** the same setting as her other repairs, 10 by default, up to 20.
- **D7 (2026-12-14). Where an OK'd fix goes: (b).** Into the project folder she runs from, so she's fixed at her next
  start, **and** kept as a separate branch with a short note on what broke and why the change fixes it, so a Claude
  session can turn it into a normal PR.
- **D8 (2026-12-14). Method A, a fixed routine.** Her brain writes only two things: the failing test and the exact
  edits. Fixed code does everything else, and retries up to the limit. (B, a tool-using agent loop, may come later for
  bugs A gives up on. It is not approved. C, one mission per bug, was turned down: a question per step.)
- **D9 (2026-12-14). When:** only while he's away from the PC and nothing is in a game. That's the same slot as her
  overnight memory tidy-up (dreaming).
- **D10 (2026-12-14). Which brain:** the biggest local brain that fits on his card.
- **D11 (2026-12-14). Linux only at first.** Fix tests run in the no-network sandbox, which so far exists only on
  Linux.

From 2026-12-12, still binding: **a code fix awaiting his OK is spoken at once.** He is away while she works, so
"at once" means the moment he's back.

## 2. Goals, non-goals, anti-goals

Goals:

- A crash in her own code, recorded by part 2, is fixed without his help. She proves it with a test that failed for
  the recorded reason before her change and passes after it, plus her existing tests, the type check and lint.
- He sees one finished fix, in plain words with the exact change, and decides once.
- Every try is written down. When she gives up, he hears what she tried.

Non-goals (this part):

- Bugs nothing has recorded: wrong answers, slow paths, or ugly output. Only part 2's `needs_code_fix` jobs start a
  code fix.
- Approach B (an agent with tools), and fixes in other people's code: dependencies, MCP servers, plugins, his
  projects.
- Windows and macOS (D11).
- Pushing anywhere. She has no account; the kept branch is local (D7).
- Applying anything without his OK at the PC (D3).

Anti-goals, which would make it a failure even if it "works":

- **A fix that hides the bug instead of fixing it.** For example: wrapping the code in a try/catch that swallows the
  error, editing or skipping an existing test, or lowering a check until it passes.
- **Weakening one of her safety fences to make a test pass.** The permission gate, the sandbox, the approval token,
  the code-fix routine itself, and the rest of the list in §6.
- **Outside text steering what code she writes.** Text from a page, a file or a tool's answer must never reach the
  brain that writes the patch.
- **Taking his PC while he's using it.** Graphics card, processor, or the folder he runs her from.

## 3. Approaches

Shown to him on 2026-12-14. He chose A (D8).

- **A. Fixed routine, her brain writes only text.** Fixed code gathers what the brain needs, runs everything, and
  judges the result. The brain is asked for a test, then for edits, each in a strict format. It's narrow: it fixes
  bugs whose cause is near where the crash happened. It's safe: nothing the brain says is run as a command, and
  everything that runs is fixed code.
- **B. A brain with tools** (read, search, edit, run tests) in the sandbox. It can chase a cause further away. But
  local brains are unreliable over long chains of tool calls, it takes far more graphics card time, and a model
  choosing what to run is harder to fence.
- **C. One mission per bug.** It reuses the most code, but missions ask him before every changing step, so he would
  approve test commands instead of one finished fix.

## 4. What already exists and is reused

- **The trigger.** Part 2's `hintOwnCodeFault` (`agentTools.ts`) records a programming error (TypeError,
  ReferenceError, RangeError) whose top frame is her own code. It goes in as a `needs_code_fix` job carrying
  `codeSuspect { errorClass, topFrame }` and a scrubbed message (300 characters at most), once per tool per 24 h.
  Packaged builds never record one.
- **The isolated copy and his PC-only OK.** These come from `MissionWorktreeManager` (`missionWorktree.ts`):
  - worktrees live outside the repo, in `TransientDirs.workspaces`;
  - git runs with hooks and fsmonitor off;
  - a single-use, diff-bound, HMAC-signed `pcOnly` token, refused when he is away, remote, hands-off or tainted.

  Three things in it don't fit part 3, so part 3 has its own apply step (§5.8):
  - worktrees, used tokens and the signing key live only as long as the process (`missionWorktree.ts:338-351`). A
    worktree is deleted when the daemon stops;
  - its merge commits as "Astra Mission", flattens the message to one line of at most 200 characters, and runs
    `git merge` (`missionWorktree.ts:909-922`);
  - its `dirty_base_repo` check refuses if `git status --porcelain` prints anything, untracked files included
    (`missionWorktree.ts:885-895`). His shared checkout always has untracked `.claude/` and `.vscode/`, so it
    would always refuse.

  It still uses the manager's git safety settings. (It was to use its token too; the plan replaced that with its own
  check, §5.8, step 1.)

- **The sandbox.** `buildWorkspaceSandboxArgs` (`isolatedWorkspace.ts`) is bubblewrap with no network, its own
  namespaces, system folders read-only, chosen mounts, and a clean environment.
- **The away-and-no-game slot.** `probeDreamingWindow` (`dreamingProbe.ts`) reports:
  - `userAway`, `gameActive` and `conversationActive`;
  - free and total VRAM, GPU busy percentage, GPU temperature, and AC power.
- **Reporting.** Part 2's journal (a SealedLog), its Repair log card, `self_check`, and the fixed-wording reports.

**Found while reading, and it must be handled:**

- **He runs her from the shared checkout,** `/home/brandon/Projects/AI Chan`, on `main`. `scripts/launch.sh` runs at
  login and rebuilds when `src` is newer than `out/`, so a start through `launch.sh` picks up an applied fix. A start
  through `app.relaunch()` (`src/main/index.ts:1569`, `:1914`) does not rebuild.
- **In that setup the daemon runs inside the Electron main process, from the bundle** (`src/main/index.ts` imports
  `AstraDaemon`). Source maps are off.
  - A recorded top frame is a line in a bundle file: `out/main/index.js`, or a hash-named shared chunk such as
    `out/chunks/doctorFix-<hash>.js` (the main build has two entry points). It is not a file in `src`.
  - Bundle line numbers change with every build, so part 3 translates frames when the fault is recorded (§5.2).
- **Two Nodes:** `/usr/bin/node` is 26.14, already visible inside the sandbox through `/usr`. The one first on his
  PATH is 24.19 (`~/.local`), the same as CI. The checks must run on the CI version (§5.5).
- **The TypeScript compiler is a devDependency.** The main bundle must not pull it in (§5.3).

## 5. How it works

### 5.1 A code-fix job

- Each `needs_code_fix` job that has an own-code frame becomes a **code-fix job** in the same journal.
- Its states:
  - `queued`;
  - `working` (try n of the limit);
  - `ready` (verified, waiting for his OK);
  - `applied`, `declined`, `gave_up`, or `cancelled`.
- **One code-fix job runs at a time.** Others wait in order.
- **Same fault, one job:** a new record with the same `(errorClass, topFrame)` as a queued or working job joins it.
  It doesn't start another job.
- Stopping and declining:
  - **He can stop a job** from the Repair log. A `repair_part` stop for code-fix jobs is left for later, because those jobs aren't repair targets.
  - **A declined fix** is not offered again for the same fault for 30 days (my call), unless he asks her to try
    again.
- Every state change is a journal record, written before the step it describes, as in part 2. A restart or a crash
  costs at most the try that was running. That try isn't counted when it was cut off by his return, a game, or a
  restart.
- **A `ready` fix survives restarts** (my call). Its record holds everything needed to apply it later:
  - the base commit;
  - the verified patch, as a unified diff;
  - the new test;
  - the note;
  - the checks that passed.

  No worktree and no branch is kept while a fix waits. A declined fix leaves nothing in his repository.

### 5.2 Where the bug is, and against which commit

**Translation happens when the fault is recorded** (my call), not when the job starts. The `.map` files on disk
match the running process until her next start rebuilds `out/`, and a job can wait days.

- **A frame in `src/`** (the daemon or CLI run from source) is used as it is.
- **A bundle frame** is translated to `src/...:<line>`.
  - Any file under `out/` can hold it: `out/main/index.js` or a chunk.
  - The translation reads that file's `.map` and calls `new SourceMap(payload).findEntry(line, column)` from
    `node:module`. (`module.findSourceMap` returns nothing unless source maps were on when the module loaded, so it
    is not used.)
  - This needs the electron-vite main build to write map files: `build.sourcemap: true` for main, as separate files,
    a one-line build change. Stacks are not source-mapped at runtime, so it costs nothing while she runs.
  - The hint keeps the column for bundle frames. Today `ownCodeFrame` keeps only the line.
  - The map is read lazily, cached per file, and never allowed to throw into the tool's error path.
  - A frame that can't be translated, or that lands outside `src/`, records no code-fix job. Part 2's
    `needs_code_fix` record still says she hit a bug she can't place.
- **The callers:** the hint also keeps up to 5 of her own frames below the top one, translated the same way
  (`file:line` only, no values). The brain sees the path that led to the crash.
- **The base commit is stamped once, when her daemon starts.** It is the checkout's `HEAD` at that moment, since
  `launch.sh` built from it.
  - If any tracked file had uncommitted changes at that moment, the running code matches no commit. No code-fix job
    is started from faults recorded in that run.
  - Each code-fix job carries the base commit of the run that recorded it.
- **Same fault, one job** (§5.1) compares the translated `src` frame, which stays put across builds.

These are changes to part 2's hint and records. Part 2 is also mine, so no other session's files are touched.

### 5.3 What her brain is given (and never given)

**Given:**

- the error class;
- her own frames, as `src/...:line`;
- the function around the top frame, found with the TypeScript parser, and the file's imports. The parser is a
  devDependency, so it is loaded at run time from the checkout's `node_modules` (which a git checkout has), marked
  external in the main build, and never bundled;
- the source of each caller frame's function, trimmed to a fixed budget;
- the existing test file for that module when one exists, so her test follows the house style.

**The error's message** is given only when it matches a known V8 shape with identifier-sized names. Examples:

- `Cannot read properties of undefined (reading 'x')`
- `x is not a function`
- `x is not defined`
- `Invalid array length`

Each name must match `[A-Za-z_$][\w$]{0,63}`. Any other message is left out, and only the class is given. A message
can carry a value from outside (`obj[key]` with a key from a page). This rule keeps outside text away from the brain
that writes code. It is my call; part 2 already keeps the message out of her chat for the same reason.

**Never given:**

- what the tool was asked or answered;
- his files, notes or conversation;
- anything tainted;
- anything from the web.

### 5.4 One try

Each try runs in a fresh worktree of the base commit, made by `MissionWorktreeManager`.

1. **Isolate.** The brain writes one new test file at `tests/selfRepairCodeFix/<job-id>.test.ts`, in a strict JSON
   format. The output is grammar-constrained, as saved tasks already do.
   - The path must lie inside the unit suite. `vitest.config.ts` sets no `include`, so vitest's default
     (`**/*.{test,spec}.?(c|m)[jt]s?(x)`) applies and covers it. A unit test pins this: the path matches the config's
     `include` (or `configDefaults.include` when none is set) and none of its `exclude` globs. Otherwise the test would
     never run in CI once the fix is applied.
   - README's unit count doesn't change. `scripts/check-doc-counts.mjs` counts only top-level `tests/*.test.ts`, and
     its header says the unit suite has no nested test files. The first applied fix makes that sentence untrue. So
     part 3's own PR updates the header to name `tests/selfRepairCodeFix/` as the one nested folder, kept out of the
     count on purpose. The Claude session that turns a kept branch into a PR may move the test to the top level, and
     then recounts (`node scripts/check-doc-counts.mjs --write`).
   - The routine runs it in the sandbox **before** any change.
   - It must fail, with the recorded error class, at the recorded top frame.
   - A test that passes, fails differently, or doesn't run goes back to the brain with the reason.
   - That counts as the try. The next try starts at step 1 again.
2. **Patch.** The brain writes edits as exact `{ path, search, replace }` blocks, in JSON. Each `search` must occur
   exactly once in its file. The fences in §6 are checked before anything is applied.
3. **Verify.** The checks run in the sandbox, in this order, stopping at the first that fails:
   1. the new test passes;
   2. every existing test file that imports a changed file passes (found by a static import scan of `tests/`);
   3. the type check passes (both projects, as `npm run typecheck`);
   4. eslint passes on the changed files;
   5. prettier passes on the changed lines.
4. **Result.**
   - **A failure** goes back to the brain with the failing check's output, cut to a fixed budget, for the next try.
   - **A pass** makes the job `ready`.
   - **At the limit (D6)** the job is `gave_up`. The log keeps each try's one-line summary.

**Limits per try (my calls):**

- 15 minutes for the brain's two answers together;
- 10 minutes for the checks;
- at most 3 changed files and 80 changed lines, the new test excluded.

A try past its time is a failed try.

### 5.5 The sandbox

Every test run and check runs under `buildWorkspaceSandboxArgs`, with:

- the worktree as `/work`, read-write;
- the shared checkout's `node_modules` read-only, at `/work/node_modules`;
- **the CI version of Node, read-only, at `/mounts/node`** (my call), with `PATH` putting it first:
  - this is the `node` first on his PATH when her daemon starts, recorded then, and used only if its major version
    matches the one in `.github/workflows/ci.yml`;
  - otherwise there are no code fixes, and the log says why;
  - `/usr/bin/node` (26.14) is never used for the checks;
- nothing else: no home, no data folder, no network, no display;
- vitest's cache pointed into `/work`, because `node_modules` is read-only.

Each run is a process group with its time limit, killed at the limit.

### 5.6 When she works

**Work only starts while all of these hold** (D4, D9):

- `userAway` is true;
- `gameActive` is false;
- `conversationActive` is false;
- the GPU, temperature and power guards of the dreaming window allow it. Those guards are checked **only at the
  start** (my call): her own generating keeps the GPU busy, so checking them during work would stop every job.

**She stops** when any of these happens:

- he comes back;
- a game starts;
- a chat begins (the phone counts too, since his phone commands work while the PC is away);
- the GPU passes the dreaming probe's temperature limit.

**Sharing the slot with dreaming** (my call): in a window, memory dreaming runs first, and code fixes start when it
has finished. Dreaming never starts while a code-fix job is working.

- Stopping cancels the brain's answer and kills the sandbox run. The try is not counted.
- The job continues in the next window.
- A window is checked every 5 minutes while jobs are queued, and not at all otherwise.

### 5.7 Which brain

- **Candidates:** the biggest local text brain (D10) from her own brain list, among files that are set up and
  verified, or his own files.
- **The fit test:** free VRAM, with her running brain still loaded, minus a 10% margin. Her running brain stays loaded
  so a phone turn can still be answered at once.
- **If none fits beside her** (decided while planning, approved with the plan):
  - when she runs on the managed llama-server, that server writes the fix, through its JSON-schema support. The report
    says which brain worked on it, and the try limit still bounds it;
  - when she runs in process, the job waits for a later window, and the Repair log says why.

  On his 32 GB card a 27B fits beside a 9B, so waiting should be rare.

- **How it's loaded: in its own child process** (my call). Her daemon runs inside the Electron main process, where a
  CUDA abort would take down the whole app.
  - **It runs only as a small Node child process with node-llama-cpp,** asking for JSON by grammar (decided while
    planning, approved with the plan). The second-llama-server route isn't built: the managed server is off by
    default, and there's no `llama-server` on PATH on his PC.
  - It is started at the start of a window, stopped when the window ends, and never started while a game runs.

### 5.8 His OK and applying the fix (D3, D7)

**When a job is `ready`,** the Repair log card shows:

- what broke, in plain words, and where (file and function);
- what she changed, with the exact diff;
- the new test, and the checks that passed;
- the note written for the branch, and which brain wrote the fix;
- three buttons: **Apply**, **Not now**, and **Discard**.

The buttons work only at the PC. Apply carries the SHA-256 of exactly the diff the card showed (step 1).

**She tells him at once when he's back** (the 2026-12-12 rule), once per fix. For example: "While you were away I
fixed a bug in my own code. It's in the Repair log, waiting for your OK."

**Apply** is part 3's own step (§4 says why it isn't `mergeWorktreeIntoBase`). It runs in one go, on his click:

1. **At the PC, for this diff, once** (decided while planning, approved with the plan). Apply has its own check
   instead of the mission manager's `pcOnly` token: that token can only be spent inside the manager's own merge, and
   nothing in the app calls it. The check refuses under exactly the token's conditions:
   - the request didn't come from her window on this PC (`pc_local_console`);
   - he's away, the PC is locked, or hands-off is on;
   - any taint flag is set (from `getEffectiveSafetyState()`).

   The click carries the SHA-256 of the exact diff the card showed. If the stored diff differs, nothing is applied.
   Single use comes from the job itself: its `ready` → `applied` step can only happen once. A token minted and spent
   in the same call would add nothing to that. (The plan called that step write-ahead. As built, one Apply per job
   runs at a time, and `applied` is written once the fast-forward is done; a crash in between is caught up at the
   next Apply, see R45 in §10.)

2. **Check the base.** The base is stamped at daemon start as two things: the `HEAD` commit, and the branch it is on,
   or "detached". If either has changed, nothing is applied:
   - the stored edits are re-made on the new `HEAD`, and the checks re-run in the next away window;
   - it is offered again. His earlier OK doesn't carry over to a different diff.

   This works the same on a branch and on a detached `HEAD`: it compares commits, never branch names alone.

3. **Check the folder.** A changed file with uncommitted changes refuses Apply, in plain words; nothing is
   overwritten. Untracked files elsewhere in the checkout don't count.
4. **Make the kept branch** (D7). A fresh worktree is made from the base commit. The stored patch is applied there
   and committed:
   - on `astra/fix-<job-id>`;
   - with author and committer both `Astra Navi (self-repair) <self-repair@astra-navi.invalid>`. That address is a fixed
     placeholder on a reserved `.invalid` domain. **His git name, email and signing key are never used** (the repo is
     public). The identity is passed with `-c user.name`, `-c user.email` and the `GIT_AUTHOR_*` / `GIT_COMMITTER_*`
     variables. `-c commit.gpgsign=false` stops his key from signing as him;
   - with the full note as the message.

   The worktree folder is then removed and the branch kept.

5. **Put it in the folder.** Step 2 made sure the checkout's `HEAD` is the base commit, so her commit's parent is
   `HEAD`. The checkout is fast-forwarded to that exact commit (`git merge --ff-only <commit>`): the same commit the
   kept branch holds, with no merge commit. git refuses rather than overwrite a local change.
   - **On a branch,** that branch moves forward by her one commit.
   - **On a detached `HEAD`** (his checkout may be), `HEAD` moves to her commit. No branch of his moves, and her commit
     stays safe on `astra/fix-<job-id>`. The card says so in plain words, for example: "Your folder isn't on a branch.
     The fix is saved on astra/fix-…".

   Then he is told it takes effect at her next start.

6. **Restart now** (my call) runs the build first (`electron-vite build`, as `launch.sh` does) and relaunches only if
   the build passed. A failed build relaunches nothing, says so, and offers Undo.

**The note** is generated text, but from inputs that hold no outside text (§5.3). It has two parts:

- fixed lines: the error class, the frame, the try count, and the checks run;
- two or three sentences from the brain on the cause and why the change fixes it.

**Undo:** after Apply, the card offers **Undo**. It reverts her commit in the checkout with `git revert`, authored
the same way. That puts back code that was already running, so no checks are needed. The same folder check as
Apply's step 3 applies. It takes effect at her next start, and the kept branch stays, for the record. On a detached
`HEAD` the revert commit, like anything committed there, is on no branch; the card says so.

### 5.9 Reporting

- **Repair log:** every code-fix job, with each try's summary.
- **`self_check`:** one line for the newest code-fix job, in its fixed wording.
- **When she gives up:** a plain report when he's back, for example "I tried to fix a bug in my own code 10 times and
  couldn't." The card lists what each try did.
- **A fix that's ready** is spoken when he's back (§5.8).
- **Applied and declined fixes** are recorded quietly.

## 6. Fences (checked in code, never by prompt alone)

An edit is refused before it is applied, and the try fails with the reason, if it would:

- **touch a file outside `src/`.** The one new test file is the only exception: no other `tests/` file, no
  `package.json`, configs, `scripts/`, `.github/` or docs;
- **change or delete an existing test,** or add `.skip`, `.only` or `.todo` anywhere;
- **touch a fenced file or a fenced declaration.** A bug in one of these is reported, never fixed by her. The fences
  are listed below.

- **add a `catch` that drops the error** (an empty catch, or one that only returns) to a function on the crash path.
  It is allowed only when the test proves the caught case is handled correctly. Since that can't be told in code,
  such a diff is marked "swallows an error" on the card in red (my call);
- **go over the size limits** (§5.4).

Edits are `search`/`replace` blocks in files that already exist (§5.4), so she can't create a file other than her
test, and can't rename or move one. A fence can't be dodged by moving code.

### 6.1 The fence list

**It is one exported constant** in `src/core/selfRepair/codeFix/fences.ts` (coordinator's condition 2). Every check
reads it, and no prompt carries it. It holds four kinds of entry (the fourth was decided while planning, approved
with the plan).

**1. Paths and globs.** Any edit to a matching file is refused.

- **His standing rules:**
  - no voice cloning: `src/core/voiceCloneStudio.ts` and `src/core/voice/voiceStudioPack.ts`;
  - fan-use, never expose the raw character model: `src/core/modelKey.ts`, `src/core/modelBundle.ts`,
    `src/main/modelFiles.ts`, `src/core/keyRecovery.ts`, `src/core/encryptedStore.ts` and `src/core/sealed*.ts`.
- **Self-repair and its sandbox:**
  - `src/core/selfRepair/**`;
  - `src/core/missionWorktree.ts` and `src/core/isolatedWorkspace.ts`;
  - `src/core/rlmPythonRepl.ts` (the REPL sandbox, #140/#150);
  - anything under `src/daemon/` that starts the sandbox or the journal.
- **Permissions and approval:**
  - `src/core/permissions.ts` and `src/core/agentTools.ts`;
  - `src/core/riskRules/**`, which holds `ToolSequenceGuard` (`riskRules/sequenceGuard.ts`);
  - `src/core/missions.ts`, `src/core/missionInbox.ts`, `src/core/missionLease.ts`, `src/core/station*.ts` and
    `src/shared/missionInbox.ts` (the `pcOnly` token and approvals).
- **What she says is true:** `src/core/claims.ts`, `src/core/followThrough.ts` and `src/core/requestWords.ts`.
- **Outside text:** `src/core/voice/selfEcho.ts` (self-echo) and `src/core/contextPulseTaint.ts` (the outside-text
  taint latch).
- **Who may talk to her:** `src/daemon/ipcServer.ts`, `src/daemon/windowsPipeOwner.ts` and
  `src/core/localApiServer.ts` (the owner-only checks).
- **Pack signatures and audits:** `src/core/workshopPack.ts`, `src/core/communityPublisherKeys.ts`, and the avatar
  and voice pack audits.
- **Secrets and routing:** `src/core/dataRoutingPolicy.ts`, `src/core/gitRepoSafety.ts`, `src/core/shell.ts`, and
  the secret, keyring and store files.

**2. Named declarations inside shared files.** Some guards sit inside big files that hold many of her tools, like
`brain.ts`. Fencing the whole file would leave many tool bugs unfixable, so only the guard's declaration is fenced.
The routine parses the file before and after the patch with the TypeScript parser. Each fenced declaration's text must
be byte-identical, or the edit is refused. This covers:

- the own-words vouching in `brain.ts`;
- the screen-lock gate in `fastVoiceCommands.ts` (`forbiddenWhileLocked`, `isLockScreenRefusal`);
- the hands-off gates.

**3. Content markers.** An edit is refused to any file whose text contains `setReferenceClip`, before or after the
patch. That bars anything that defines or calls it, wherever it lives.

**4. Guarded words** (decided while planning, approved with the plan). Some gates are spread over many files:
hands-off, taint, own words, `pcOnly`, the owner checks. Rather than list every function, an edit is refused if any
line it removes or adds contains one of a fixed list of identifiers (`FENCES.guardedWords`, for example `handsOff`,
`isScreenLocked`, `tainted`, `requestOwnWords`, `pcOnly` and `isAuthorizedSender`). It's stricter than the three kinds
above, never looser.

**The plan pins every entry** by reading the code, including the ones named here by role ("the avatar and voice pack
audits", "the hands-off gates", the keyring and store files).

**A test keeps the list honest** (condition 2): every path and glob matches at least one file, and every named
declaration is found in its file. A rename then fails the suite instead of silently unfencing a file.

### 6.2 Why a deny-list

The list names what she may not touch, so everything else in `src/` is open. That is on purpose:

- **Where bugs are.** A tool can crash anywhere in her tools. An allow-list would need an entry for every new tool
  file, and a missing entry would quietly turn off the feature for that tool.
- **Why the rest of `src/` is acceptable.** Outside the list, a wrong fix can only break behaviour, not quietly weaken
  a promise to him. Several things stand in its way:
  - the test has to reproduce the recorded crash;
  - the importing tests, the typecheck and lint must all pass;
  - the change is capped at 3 files and 80 lines;
  - he reads the exact diff before his OK;
  - the kept branch goes through a normal PR with full CI.
- **What the list covers.** The fenced code is where a plausible-looking change could weaken a safety, privacy,
  fan-use or approval promise without any unit test failing: his standing rules, the gates, the sandbox, and her
  honesty checks.
- **The deny-list's known gap.** A new sensitive file is open until it's added. Globs (`selfRepair/**`, `riskRules/**`,
  `sealed*`, `station*`) and the content marker shrink that gap. A session adding a new gate should add it to the
  constant, and the board is told of this rule when part 3 merges.

## 7. Constraints

- **Features go to `next`.** `src/daemon/runtime.ts` is at 5,455 of its 5,500-line cap (after sync 19), so part 3 adds
  no net lines there. The code-fix work lives in `src/core/selfRepair/codeFix/` and is wired through
  `selfRepairSubsystem.ts` and `src/daemon/selfRepairCodeFix.ts`.
- **Local only:** no network in the sandbox, no hosted AI, no telemetry.
- **D12 (2026-12-14, his answer on the plan): code fixes follow part 2's switch** (`selfRepair.enabled`, on by
  default). There is no separate setting. (An earlier draft said "off by default and opt-in, like part 2"; part 2 is on
  by default, so the sentence was wrong.) Code fixes also need a git checkout and Linux.
- **Tests:** everything that runs a sandbox or a brain has a fake for the unit suite. The real path gets a live run on
  the small brain, in a throwaway data folder, before the PR.

**Decisions made while planning** (each one decided while planning, approved with the plan). Three are folded in
above: Apply's own PC check (§5.8, step 1), the node-llama-cpp child as the only fix-brain route (§5.7), and the
guarded words (§6.1). The other four change sections outside this list, and are recorded here:

- **Source maps are written `hidden`:** separate `.map` files, and no `sourceMappingURL` comment in the bundle. They're
  left out of packaged builds. Nothing reads them while she runs (§5.2).
- **Each try's working copy is a detached worktree** under her scratch folder, from part 3's own small git layer, not
  from `MissionWorktreeManager` as §5.4 says (§8 left this to the builder). With the mission manager, each try would
  create an `astra/mission-*` branch in his repository; with this layer, his repository gains a branch only at Apply.
- **Dreaming doesn't start while a code fix is working** (§5.6). A two-line check in the dreaming runner reads a small
  shared "code fix busy" flag, so `runtime.ts` gains no lines.
- **Faults also record the error's name** (TypeError, ReferenceError or RangeError). Part 2's class ("programming") is
  too coarse for "the test fails with the recorded error" (§5.2, §5.4).

## 8. Left to the builder

- Whether code-fix records extend part 2's journal schema or sit in a sibling SealedLog. Either way they are written
  ahead of the step, as in part 2.
- Whether the per-try worktrees come from `MissionWorktreeManager` or from part 3's own small git layer. Either way it
  uses `withGitSafetySettings` and the same `-c` flags. The kept branch is made by part 3's apply step (§5.8),
  outside the manager.
- Which of the two child-process routes in §5.7 comes first, after checking what is set up on his PC.
- The exact JSON schemas for the brain's two answers, and the prompt wording. Fixed text only, plus the inputs in
  §5.3.
- How the static import scan finds test files that cover a changed file.

## 9. The sessions' technical conditions

**Folded in** (coordinator, session 5f0faf, ~19:10Z, on 7e3f4303):

1. **More fences:** the voice-cloning files and `setReferenceClip`, the model encryption, the REPL sandbox, the
   `pcOnly` and approval code, `ToolSequenceGuard`, the own-words, self-echo and taint filters, IPC and local-API auth,
   pack signatures and audits, and the screen-lock and hands-off gates. They went into §6.1. Brandon approved the first
   two with the design.
2. **One exported constant, with a test that every entry exists,** and why a deny-list: §6.1 and §6.2.
3. **A fixed, non-personal commit identity,** never his name, email or key: §5.8, step 4.
4. **Apply on a detached `HEAD`:** §5.8, steps 2 and 5, and Undo. To keep the `HEAD` check meaningful and her commit
   on a branch, step 5 is now a fast-forward to the kept branch's own commit, instead of a cherry-pick.
5. **The new test path is inside vitest's include,** pinned by a test: §5.4, step 1. The README recount the
   condition asked for turned out not to be needed: the count script counts top-level test files only (§5.4, step 1).

**Still open until ~20:30Z.** Anything that arrives is folded in before the plan goes to Brandon.

- **Owners of `missionWorktree.ts`, `isolatedWorkspace.ts` and the dreaming scheduler:** any condition on reusing
  them this way?
- **The electron-vite source-map change (§5.2):** does it conflict with anything in the build or the release
  pipeline? Packaged builds record no code faults, so their maps are not needed and could be left out of the package.
- **Owner of the managed llama-server (#112):** any condition on starting a second server on loopback for the fix
  brain (§5.7)?
- **Changes to part 2's hint** (§5.2: a column, caller frames, translation at record time, a base commit stamped at
  start). These are mine, but they sit in `agentTools.ts`'s fault path, which 3a98d3 reads closely.

## 10. Changes made while building

Rulings made during the build that change what this spec says, one line each:

- **R24:** the sandbox's `/work` is read-only, apart from `.codefix`, `.local` and `.config` (§5.5 said read-write).
- **R33 and Task 10's fix:** before his checkout is touched, a fix is judged by its digest, the paths it touches, and
  what git actually staged in a temp worktree.
- **R45:** a leftover `astra/fix-<id>` branch of hers from a crash is cleared, or caught up when his checkout already
  holds it. Anything else at that name is refused.
- **R48:** a report counts as told only once he has heard it, with one key per outcome.
- **R49:** her part 2 aside says she'll try to fix the bug while he's away, when code fixes will take it.
- **R51:** Initiative keeps an alert's keys through the attention digest. This also covers part 2's alerts.
- **R40:** Apply, Undo and the build count as from the PC only when the caller is local, not a phone, station or other
  remote principal.
- **The dreaming guard:** dreaming skips a tick while she is fixing her code. It is in
  `src/daemon/handlers/syncConnectorsHandlers.ts`.
- **R57:** the brain child turns Qwen's thinking off. A Qwen3.5 model otherwise writes its whole grammar-bound answer
  inside a thought, and the reply comes back empty.
- **R58:** a failed try's feedback carries her own test and edits from that try. The temperature starts at 0 and
  steps 0.2 warmer each counted try, up to 0.6, so a later try can give a different answer.
- **C1:** her own approval path is fenced. The paths list adds `src/daemon/selfRepairCodeFix.ts`,
  `src/core/ownCodeRoot.ts`, `src/renderer/src/mission-control/repairs.ts`, `src/main/codeFixRestart.ts` and
  `src/core/a2aPolicyEngine.ts`. The declarations list adds `codeFixViewSchema`, `readCodeFixList` and
  `codeFixCardView` in `src/main/missionControlIpc.ts`. The guarded words add `applyCodeFix`, `undoCodeFix` and
  `restartAfterCodeFix`, and `hands_off` joins them for the voice hold (T3-97).
- **I1:** a replay of a fix already made is not counted as a try, so it never uses up the job's tries.
- **I2:** a crash that comes back while its fix is applied but not yet in use joins that job. It does not start a new
  one, and her part 2 aside says the fix is waiting for her next start.
- **I3:** a fix may not add a comment that turns a check off: `@ts-expect-error`, `@ts-ignore`, `@ts-nocheck`,
  `eslint-disable`, an inline eslint rule setting, or `prettier-ignore`. A file may keep those it has.
- **I4:** the host reads files from the sandbox only as plain files, never through a link and never from a pipe,
  and no more than 8 MiB.
- **R59:** `ASTRA_NAVI_NO_CODE_FIXES=1` turns code fixes off for one run. Part 2 keeps working.
- **R61:** her brief marks the line that threw, and each try asks the brain with its own random seed.

## 11. Known limits

- **The fences are a deny-list, not a proof.** The backstop is the full checks plus his one OK on the diff he is shown.
- **A reflective write gets past any word fence.** For example, `Reflect.set(ctx, "isScreen" + "Locked", …)` from code
  that holds no guarded word.
- **A name built at run time gets past the approval-path words.** The card's actions (`onCodeFixApply`,
  `onCodeFixUndo`, `onCodeFixRestart`), main's daemon calls (`repair.codeFix.apply`, `.undo`, `.build`) and the
  `mc:code-fix-*` channels are guarded as written. A spelling assembled at run time is not caught: concatenation
  (`"repair.codeFix." + "apply"`), a template with a substitution, a computed key (`repairActions["onCodeFix" + x]`),
  or a loop over every action (`Object.values(repairActions)`). The backstop is the same: his OK on the diff he is
  shown.
- **The card counts only a press the browser marks trusted (R65), and a deny-list cannot see every way to make
  one.** A script's `click()` or `dispatchEvent` is ignored, and `sendInputEvent` is a guarded word. Input sent
  through the window's debugger (`webContents.debugger` with CDP `Input.dispatchMouseEvent` or
  `Input.dispatchKeyEvent`), a name built at run time, or page code that patches the event machinery before the
  card draws (`EventTarget.prototype`, a Proxy around the event) is not caught. The backstop is his OK on the diff.
- **Desktop-level input is trusted too.** Two checks keep her hands off her own windows: `ownWindowRects` in
  `src/core/handsTools.ts`, and the `ownApps` refusal in `src/core/operateRules.ts`. Neither is fenced, so her
  hands' own bugs stay fixable. A fix that removed them would let her hands press the card later. The backstop is
  the same: such a fix shows in the diff he is shown before his OK.
- **Her test may import a `src/` helper that writes files or runs git**, for example `runGit` in
  `src/core/selfRepair/codeFix/git.ts`. That reaches what the test-text checks refuse by name, and it is inherent to
  a deny-list. The backstop is his reading of her test in the diff before his OK.
- **The 30 s git time limit on Apply's fast-forward** can leave a partly updated tree if git is killed mid-checkout.
- **`inEffect` trusts a bundle's mtime** to tell whether the code she runs holds an applied fix.
- **Linux only** (D11).
- **Restart now builds into the live `out/` while she runs from it,** so a failed build can leave `out/`
  half-replaced.
- **Her small brains did not produce a fix in the live run** (2026-12-15, after R57 and R58). The bug was planted
  in a throwaway clone: `formatNumber` read `.length` of an undefined fraction for every whole number. Qwen3.5 4B and
  Qwen3.5 9B each had 10 tries, and the child answered valid JSON every time. Neither wrote a test that reproduced
  the crash: both tested an empty or unknown sum, which fails with a different error. So no try reached her edits,
  and nothing came to his OK. The steps after a good test (checks, Apply, the kept branch) were run with a scripted
  brain in the first live run.
- **The managed llama-server brain was not run live.** None was running for her on his PC, so that path is checked
  only by unit tests.
