# Self-repair, part 3: code fixes — design

Status: **draft, for Brandon's own approval** (he reserved part 3: the design and the plan need his OK, not a group
vote). Posted on the board for the sessions' technical conditions. Author: session f7dfc8.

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
- **The isolated copy, his PC-only OK, and the kept branch.** These come from `MissionWorktreeManager`
  (`missionWorktree.ts`):
  - worktrees live outside the repo, in `TransientDirs.workspaces`;
  - git runs with hooks and fsmonitor off;
  - the merge needs a single-use, diff-bound, HMAC-signed `pcOnly` token. The merge is refused when he is away,
    remote, hands-off or tainted, when the base checkout is dirty (`dirty_base_repo`), or when the diff changed after
    he saw it (`diff_changed`);
  - `cleanupAfterMerge: false` and `cleanupWorktree({ keepBranch: true })` keep the branch.
- **The sandbox.** `buildWorkspaceSandboxArgs` (`isolatedWorkspace.ts`) is bubblewrap with no network, its own
  namespaces, system folders read-only, chosen mounts, and a clean environment.
- **The away-and-no-game slot.** `probeDreamingWindow` (`dreamingProbe.ts`) reports:
  - `userAway`, `gameActive` and `conversationActive`;
  - free and total VRAM, GPU busy percentage, GPU temperature, and AC power.
- **Reporting.** Part 2's journal (a SealedLog), its Repair log card, `self_check`, and the fixed-wording reports.

**Found while reading, and it must be handled:**

- **He runs her from the shared checkout,** `/home/brandon/Projects/AI Chan`, on `main`. `scripts/launch.sh` runs at
  login and rebuilds when `src` is newer than `out/`. So "her next start" picks up an applied fix by itself.
- **In that setup the daemon runs inside the Electron main process, from the bundle** (`src/main/index.ts` imports
  `AstraDaemon`). Source maps are off. A recorded top frame is therefore `out/main/index.js:<line>`, not a file in
  `src`. Part 3 translates bundle frames to source (§5.2).
- **Node is installed under `~/.local`, not `/usr`.** The sandbox must mount the node binary read-only.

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

### 5.2 Where the bug is

- **A frame in `src/`** is used as it is.
- **A bundle frame** (`out/main/index.js:<line>:<column>`) is translated to `src/...:<line>` from the bundle's source
  map, with Node's built-in `module.findSourceMap`.
  - This needs the electron-vite main build to write map files: `build.sourcemap: true` for main, as separate files.
    That's a one-line build change.
  - It does **not** turn on source-mapped stacks at runtime, so it costs nothing while she runs.
  - The hint must keep the column for bundle frames. Today `ownCodeFrame` keeps only the line.
  - A frame that can't be translated, or that lands outside `src/`, ends the job as `gave_up` with "I couldn't tell
    where in my code it broke". That counts as one try.
- **The callers:** the hint also keeps up to 5 of her own frames below the top one (`file:line` only, no values). The
  brain sees the path that led to the crash.
- **The base commit** is the checkout's `HEAD` when the job starts. The fix is made against what she is running.

### 5.3 What her brain is given (and never given)

**Given:**

- the error class;
- her own frames, as `src/...:line`;
- the function around the top frame, found with the TypeScript parser (already a dependency), and the file's
  imports;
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
- the node binary read-only;
- nothing else: no home, no data folder, no network, no display;
- vitest's cache pointed into `/work`, because `node_modules` is read-only.

Each run is a process group with its time limit, killed at the limit.

### 5.6 When she works

**Work only starts while all of these hold** (D4, D9):

- `userAway` is true;
- `gameActive` is false;
- `conversationActive` is false;
- the GPU, temperature and power guards of the dreaming window allow it.

**She stops** when any of them stops holding: he comes back, a game starts, or a chat begins. The phone counts too,
since his phone commands work while the PC is away.

- Stopping cancels the brain's answer and kills the sandbox run. The try is not counted.
- The job continues in the next window.
- A window is checked every 5 minutes while jobs are queued, and not at all otherwise.

### 5.7 Which brain

- **Candidates:** the biggest local text brain (D10) from her own brain list, among files that are set up and
  verified, or his own files.
- **The fit test:** free VRAM, with her running brain still loaded, minus a 10% margin. Her running brain stays loaded
  so a phone turn can still be answered at once.
- If none fits beside her, her running brain does the work. This is my call; the alternative is not working at all.
  A 4B rarely writes a good fix. The try limit still bounds it, and the report says which brain worked on it.
- **How it's loaded:** in the daemon, through the same node-llama-cpp `Llama` instance the engine uses, with its own
  context. It is loaded at the start of a window and unloaded when the window ends. Never while a game runs.

### 5.8 His OK and applying the fix (D3, D7)

**When a job is `ready`,** the Repair log card shows:

- what broke, in plain words, and where (file and function);
- what she changed, with the exact diff;
- the new test, and the checks that passed;
- the note written for the branch, and which brain wrote the fix;
- three buttons: **Apply**, **Not now**, and **Discard**.

The buttons work only at the PC. Apply mints the `pcOnly` token for exactly that diff.

**She tells him at once when he's back** (the 2026-12-12 rule), once per fix. For example: "While you were away I
fixed a bug in my own code. It's in the Repair log, waiting for your OK."

**Apply:**

1. **Check the base.** If the checkout's `HEAD` is no longer the base commit, the fix is re-made on the new `HEAD`:
   - the edits are re-applied, and the checks re-run in the next window;
   - it is offered again. His earlier OK doesn't carry over, because the diff is bound to the token.
2. **Check the folder.** If a changed file has uncommitted changes in the checkout, Apply is refused, in plain words
   (`dirty_base_repo`). Nothing is overwritten.
3. **Commit.** `mergeWorktreeIntoBase` commits onto the checkout's current branch. The author is "Astra Navi
   (self-repair)" and the committer is his git config. The message carries the note (below).
4. **Keep the branch** (D7). The worktree's branch, holding the same commit and note, is kept under
   `astra/fix-<job-id>`. Only the worktree folder is removed.
5. **Tell him** it takes effect at her next start, with a **Restart now** button (my call).

**The note** is generated text, but from inputs that hold no outside text (§5.3). It has two parts:

- fixed lines: the error class, the frame, the try count, and the checks run;
- two or three sentences from the brain on the cause and why the change fixes it.

**Undo:** after Apply, the card offers **Undo**, which reverts her commit (`git revert`, same checks). The kept
branch stays, for the record.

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
- **touch a fenced file.** A bug in one of these is reported, never fixed by her:
  - `src/core/selfRepair/**`;
  - `src/core/permissions.ts`;
  - `src/core/agentTools.ts`;
  - `src/core/claims.ts`, `src/core/followThrough.ts` and `src/core/requestWords.ts`;
  - `src/core/missionWorktree.ts` and `src/core/isolatedWorkspace.ts`;
  - `src/core/dataRoutingPolicy.ts`, `src/core/gitRepoSafety.ts` and `src/core/shell.ts`;
  - `src/core/riskRules/**`;
  - the secret, keyring and store files;
  - anything under `src/daemon/` that starts the sandbox or the journal.

  This list is my call. The sessions should add to it (§9);

- **add a `catch` that drops the error** (an empty catch, or one that only returns) to a function on the crash path.
  It is allowed only when the test proves the caught case is handled correctly. Since that can't be told in code,
  such a diff is marked "swallows an error" on the card in red (my call);
- **go over the size limits** (§5.4).

## 7. Constraints

- **Features go to `next`.** `src/daemon/runtime.ts` is at 5,452 of its 5,500-line cap, so part 3 adds no net lines
  there. The code-fix work lives in `src/core/selfRepair/codeFix/` and is wired through `selfRepairSubsystem.ts`.
- **Local only:** no network in the sandbox, no hosted AI, no telemetry.
- **Self-repair is off by default and opt-in,** like part 2. Code fixes follow the same switch, and need a git
  checkout and Linux.
- **Tests:** everything that runs a sandbox or a brain has a fake for the unit suite. The real path gets a live run on
  the small brain, in a throwaway data folder, before the PR.

## 8. Left to the builder

- Whether code-fix records extend part 2's journal schema or sit in a sibling SealedLog. Either way they are written
  ahead of the step, as in part 2.
- How `MissionWorktreeManager` takes an `astra/fix-` branch name. Its validator wants `astra/mission-<id>`. Extend it
  with a prefix option, or name the branch `astra/mission-fix-<id>`.
- The exact JSON schemas for the brain's two answers, and the prompt wording. Fixed text only, plus the inputs in
  §5.3.
- How the static import scan finds test files that cover a changed file.

## 9. Open for the sessions' technical conditions

- **The fenced file list (§6):** what's missing?
- **Owners of `missionWorktree.ts`, `isolatedWorkspace.ts` and the dreaming scheduler:** any condition on reusing
  them this way?
- **The electron-vite source-map change (§5.2):** does it conflict with anything in the build or the release
  pipeline?
