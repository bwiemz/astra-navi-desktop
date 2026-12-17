# Build watch: a record of what she promised

Status: draft for review, 2026-12-11. Target branch: `next`. It is built on PR #28, because it needs that PR's digest reconciler, held-alert path and same-name project resolver.

## Why

The 2026-12-11 companion review's flagship request was: *"Keep an eye on the Unreal build, and only interrupt me if you need me."*

That one sentence tests both halves of the product:

- **Cortana:** she takes on a job, judges what matters, speaks once while it can still help, and closes the loop.
- **Ai-chan:** it is a promise she made to you. She keeps it in her own record, can tell you about it, and lets you call it off.

Today she cannot make that promise honestly:

- **`keep_watch`** is the only live watch. It re-runs a command or checks a URL on a timer for a fixed 7 days. The brain can list and cancel it only through the `reminders` tool, the app shows no list, and it cannot tell a retry from a new failure.
- **The Unreal log watcher, the build tracker and the digest reconciler** all exist, but nothing connects them. Nothing reads which git branch a project is on. Nothing has a deadline.

## Approaches considered

Approach A was picked by the owner on 2026-12-11.

**A. A record of what she promised (picked).**
- A sealed store of promises. "Watch a build" is the first kind.
- A supervisor runs a real build source for each watch, stamps every result with a build identity, and applies a quiet/interrupt policy.
- Later kinds of promise ("I'll remind you to…", "I'll check the PR") reuse the record.
- It is the most work, about three PRs. It is the only option that can tell a retried failure from a real one, show what she is watching, and grow into commitment tracking.

**B. Extend `keep_watch` with a build check and a deadline.**
- One PR, but it stays poll-and-edge based.
- It cannot know the branch or the run, has no visible list, and shares the 12-order cap.

**C. Run a watch as a long Mission-board mission.**
- It would get the inbox, approvals and phone for free.
- But missions are built to do work in their own checkout, in steps, and the board keeps only 30 finished ones. A watch that sits idle for hours would crowd out real work.

## Goals

The steps below are the order of delivery. Each step must work end to end on its own.

**Step 1: the record, the two Unreal sources (editor and UnrealBuildTool), and the quiet/interrupt rules on the desktop.**
1. You ask in chat or by voice, through the brain: "keep an eye on the Orbit build", "watch the Unreal build until 6".
   - She resolves the project and records the promise.
   - She confirms back exactly what she is watching, including which builds she will see: "Watching the Orbit build on `main`: builds from Rider or Visual Studio, and from the editor while it's open."
   - If she can't watch it, she says why and records nothing.
2. Watches survive a restart. They are sealed at rest like the rest of her data.
3. You can see and stop watches:
   - by voice: "what are you watching?", "stop watching the Orbit build" (a fast path);
   - as an item in the Mission Inbox, where Stop cancels the watch;
   - over RPC: `watches.list` and `watches.cancel`.
4. **The policy:**
   - A failure that a later run of the same lineage fixes within a grace period is never spoken.
   - A failure that stands is told once.
   - The same failure again is not told again.
   - A pass after a failure she told you about is told quietly (digest level).
   - She says when the watch ends and how it ended.
5. Every result she raises carries a `BuildLineage` (workspace, branch, target, run, outcome, sequence), so PR #28's digest reconciler finally has a producer.

**Step 2: the deadline and the phone.**
- "Until 6", "before my 3 o'clock" as a clock time, or "for the next hour" set the watch's end.
- As the deadline nears, the grace period shrinks, so a failure close to the deadline is told at once.
- A standing failure also reaches the phone (`reach.recordAlert`) when you are away from the desk.
- A "needs you" decision card in the Mission Inbox can be answered from the phone.

**Step 2 as built.** The owner approved these six decisions, and the build settled three more behaviours.

1. A phone alert counts as the tell. On return she does not interrupt again; the failure is a digest line ("The Orbit build failed on main at 09:41. I sent it to your phone."), naming the build, branch and time but never the compiler text, and the inbox card waits for an answer. "Green again" and the end line are not sent to the phone.
2. A bare hour means the next one on a 12-hour clock ("until 6" at 15:00 is 18:00; at 19:00 it is 06:00 tomorrow). The confirmation names the exact time and says "tomorrow" when the date differs.
3. A deadline runs from 2 minutes to 24 hours. Outside that she refuses and records nothing.
4. Do-not-disturb while away sends nothing to the phone. While away it waits for your return, like away without a reachable phone; otherwise it counts as busy, so only the deadline break-through applies.
5. Inside the deadline window the 30-minute gap between failure tells becomes 5 minutes.
6. If the failure text would make the Station keep the decision card PC-only (`isPcOnlyApprovalCard`), the prompt becomes a neutral sentence that names the project and the error goes in the item summary.

Settled while building:

- While you are away with a reachable phone, a failure in the deadline's last 15 minutes goes to the phone, not spoken to an empty desk.
- The digest says "I sent it to your phone" only when the Station recorded the alert; otherwise it holds "...; the error is on its Mission Inbox item" (just the build, branch and time when there is no inbox). Neither line carries compiler text.
- Away waits: away without a reachable phone, or with do-not-disturb or a quiet game on, nothing is spoken to the empty desk, even in the deadline's last 15 minutes; the failure waits and is told when you are back. The phone is not reachable while do-not-disturb holds.
- If the project's own name is what would make the neutral card prompt PC-only, the name is dropped and the sentence is nameless.

**Step 3: other kinds of promise.**
- The same record carries other kinds of promise (the review's commitment tracking).
- This design keeps the record generic, but step 3 is designed separately.

## Non-goals (for steps 1–2)

- Launching, retrying or fixing builds. She watches, judges and tells.
  - `diagnoseRedBuild` can be offered as a follow-up action later.
- Non-Unreal builds (CI, cargo, npm). The record and policy are source-agnostic, but only an Unreal source ships in step 1.
- Deadlines taken from a calendar.
- Station or phone app UI changes. The phone gets alerts through the existing alert path, of kind `"order"`.

## Anti-goals

The feature fails if it does any of these, even if it technically works:

- It interrupts for every red line, or announces a failure that a retry fixed.
- It says "I'm watching" when the source can't be read. Registration must be honest: no readable log folder or an unresolved project means no watch, and she says which.
- It watches a folder you never approved.
- It spawns `git` inside your repositories, where repository config can run programs (fsmonitor, hooks).
- It stores project paths or branch names in plain text.
- It makes any network call. Local only.

## Constraints

- **Feature freeze:** main stays frozen until 1.0.0. This lands on `next`.
- **`src/daemon/runtime.ts` is at 5,460 of its 5,500-line cap** (`tests/noUnreferencedModules.test.ts`). New daemon logic goes in a handler factory under `src/daemon/handlers/`, with only a deps block, one spread line and one stop call added to `runtime.ts`.
- **Wiring:** every new `src/` module must be reachable from a production entry point in the same change. There must be no new value-import cycle between `core/` and `daemon/`.
- **Tests** reach loopback only and use temp data dirs. They never touch the real data dir or keyring.

## Design

### 1. The record: `CommitmentLedger` (`src/core/commitments.ts`)

- **Storage:**
  - A `SealedDocument` (`src/core/sealedFile.ts`) at a new `commitmentsFile(rootDir)` path helper in `src/core/paths.ts`.
  - It is modelled on `FastVoiceTimerManager` (`fastVoiceCommands.ts`): zod schema with a version literal, a serialised `writeChain`, `flush()`, `stop()`, and an injected clock.
  - Without an encrypted store it falls back to `writeFileDurably`, as that class does.
- **Entry shape (version 1):**

```ts
type Commitment = {
  id: string;                       // random, stable
  kind: "build_watch";              // the only kind in steps 1–2
  status: "watching" | "needs_you" | "ended";
  endReason?: "deadline" | "lifetime" | "cancelled" | "source_lost";
  createdAt: string;                // ISO
  endsAt: string;                   // the deadline, or createdAt + default lifetime
  deadline?: string;                // set only when the user gave one (step 2)
  promise: string;                  // her confirmation, as said ("Watching the Orbit build on main until 6:00 pm")
  subject: {
    projectName: string;
    projectPath: string;            // the .uproject
    projectDir: string;
    logsDir: string;                // <projectDir>/Saved/Logs
  };
  last?: {                          // newest result seen
    at: string; outcome: "failed" | "passed"; branch: string; run: string;
    firstError?: { file?: string; line?: number; phase?: string; message: string };
  };
  told?: { run: string; at: string; firstErrorKey: string };  // the failure she interrupted for
  history: Array<{ at: string; outcome: "failed" | "passed"; branch: string; run: string }>; // last 20
};
```

- **Caps (my call):**
  - At most 8 active watches.
  - One watch per project: asking again for the same `.uproject` updates its end time instead of adding a second.
  - Ended watches are kept for 24 h and then dropped, so "how did the build go?" still has an answer the next morning.
- **Default lifetime when no deadline is given (my call):** 12 hours. A watch is a today-promise; `keep_watch`'s 7 days is for standing orders.

### 2. Which project

Resolution reuses `SharedAttention.resolveProjectByName` and `resolveAmongProjects` from PR #28:
- pin;
- then the IDE's open folder;
- then a unique workspace match;
- otherwise she asks "Which Orbit: experimental or main?" and records nothing until answered.

"The Unreal build" with no name resolves to the active project the same way.

**Approved folders (open; see "Questions for the owner"):**
- Today she can only see projects inside her workspace folder, and the IDE sync that would tell her the open folders is never called.
- **Owner decision:** watching a project outside approved folders asks once per project, at the PC, to approve that project's folder for read-only watching. It is remembered as an approved watch root.
  - The first such approval also covers reading UnrealBuildTool's shared log file (read-only), and the prompt says so.
  - Approval covers reading the project's logs, plus that project's repository HEAD files wherever git keeps them: the repository root above the project, or the main repository's `.git/worktrees/<name>/` for a linked worktree. Nothing else is read.
  - The approval prompt says so in plain words.
  - Approved watch roots are their own list. They must not reuse the project resolver's rule that an empty allowed list means everything is allowed.
- Wiring `syncFromIdeBridge` from the IDE bridge's `listWorkspaces()` is part of step 1, so "the build" can mean the project open in your editor.

### 3. Which branch: `readGitBranch(dir)`

- A new helper reads `.git/HEAD` without spawning git:
  - it follows a `.git` file (`gitdir: …`, for linked worktrees);
  - it walks up from the project folder to the repository root;
  - it parses `ref: refs/heads/<name>`.
- It returns `{ branch }`, `{ detached: <short sha> }`, or `null` for "not a git repo".
- Prefer exporting the existing resolution helpers in `src/core/gitRepoSafety.ts` (`gitDirOfWorkTree`, `readSmallFile`) over re-implementing them.
- The branch is read **per result**, not once at watch time, because you can switch branches under a running watch.

### 4. The source and build identity

- **Step 1 has two sources (owner decision: he builds from Rider or Visual Studio and from the editor):**
  - **Editor builds:** `UnrealBuildWatcher` on the project's `Saved/Logs` (`watchNextBuild` in `src/core/unrealBuildWatch.ts`), one per watch. It already parses the latest build segment into red/green with the first error. These logs are written only while the editor is open.
  - **Rider, Visual Studio and command-line builds:** UnrealBuildTool's own log. All projects share it, so there is **one** UBT source for all watches, not one per watch.
    - Locations, all checked: `%LOCALAPPDATA%\UnrealBuildTool\Log.txt` (Windows, UE 5); `~/.config/Epic/UnrealBuildTool/Log.txt` (Linux); `<engine>/Engine/Programs/UnrealBuildTool/Log.txt` (older engines).
    - The builder verifies these against a real log from the owner's engine version before relying on them. A captured real log becomes the test fixture. Strip private paths from it first.
    - Each UBT run rewrites `Log.txt`, keeping backups, so a replaced or truncated file is a new run.
    - **Tying a result to a project:** the command line near the top of the log names the target and `-Project=…\<Name>.uproject`. A result is used only if that path is a watched project. Results for other projects are ignored and never stored.
    - **First task of step 1:** check that `parseUnrealBuildLog` reads a UBT log correctly: its start markers, `error` lines, and the `Result: Succeeded/Failed` or exit-code line. If it doesn't, add a UBT-specific parse that produces the same `UnrealBuildParseResult`.
  - **Honest registration with two sources:**
    - She watches whichever sources exist and says which.
    - If neither the project's `Saved/Logs` nor UBT's log folder exists, she refuses and records nothing.
    - If the editor is not running, her confirmation says she'll see editor builds once it's open. Telling whether the editor is running is the builder's choice: the editor log's recent mtime is enough.
- Known traits the supervisor must handle:
  - `start()` takes a baseline and does not emit an already-red build. So when a watch starts, the supervisor parses once itself and includes the current state in her confirmation: "…the last build failed at Foo.cpp:12."
  - A rotated or renamed log appears as a new file with no baseline. Two events for one run must collapse; the `run` key below does this.
  - It polls every 250 ms plus `fs.watch`. With up to 8 watches, keep the default or lengthen to 1 s (builder's call; measure idle CPU).
- **Build identity per result (`BuildLineage`):**
  - `workspace` = `projectDir`.
  - `branch` = `readGitBranch` (`detached:<sha>` or `"-"` when not a repo).
  - `target` = `projectName`, or the parsed build target if the log names one.
  - `run` = a **chain id**, so a retry carries the run it retries, as `BuildLineage` documents.
    - A failure with no open chain for this branch + target opens one. The chain id is a short hash of the segment's start: the timestamped header line, or, if the header carries no timestamp, the log file's mtime at the first sighting plus a per-watch counter.
    - Every later result on the same branch + target carries that chain id until a pass, which carries it too and closes the chain.
    - So fail → retry fail → pass is one lineage, and PR #28's reconciler can say "passed after a retry".
    - The log file's name is not part of any key, so a log renamed to `<Project>-backup-<timestamp>.log` when the editor restarts doesn't split a run. The same segment seen twice (same header) is one result.
  - `outcome` is the result. `sequence` is the result's epoch ms.
  - **Every result is reported to the arbiter**, including interruptions, which skip routing. A small public `AttentionArbiter.noteBuildResult(lineage)` wraps the private `noteLineage`, so a queued older line is never read out after a newer result was told directly.

### 5. The policy (the core of "only interrupt me if you need me")

The policy lives in the supervisor and is pure and clock-injected, so it can be tested without files.

| Event | What she does |
| --- | --- |
| Failure | Record it and start a **grace hold** for this watch's branch + target. Say nothing yet. |
| Pass during a grace hold | Cancel the hold silently. Record "fixed by a later run". |
| Grace hold expires with the failure standing | **Interrupt once.** Status becomes `needs_you`. `told` records the run and an error key (file + line + message). |
| Failure with the same error key as `told` | Record it. Don't interrupt again. |
| Failure with a different error after `told` | Interrupt once more. It is new information. At most one interruption per 30 min per watch (my call). |
| Pass after `told` | Told once at the next interruptible moment ("The Orbit build is green again."). Status goes back to `watching`. |
| Branch changes | Record it. The hold is keyed by branch, so a failure on the old branch does not carry over. |
| End (deadline, lifetime, cancel) | One line: "I've stopped watching the Orbit build. The last build passed at 5:40." Said at the next interruptible moment if a failure is standing or you gave a deadline; otherwise quiet. A cancel you asked for is confirmed in reply and needs no line. |
| Logs folder disappears for 10 min | End with `source_lost` and say so. Never keep claiming to watch. |

- **Grace period (my call):** 3 minutes by default. Long enough for an Unreal incremental retry, short enough to still be useful.
- **Step 2:** the grace period becomes `min(3 min, 10% of the time left)`, and drops to zero in the last 15 minutes before a deadline.
- **The watch owns its own hold.**
  - Initiative never holds a `requested: true` event. It is spoken during do-not-disturb, in deep focus, to an empty room, or shown at once in a game.
  - Initiative's own holding list for other events knows nothing about lineages, so a failure held through a game would still be told after a retry fixed it.
  - So the supervisor decides *when* to tell. A standing failure becomes `needs_you` in the ledger with a `pendingTell`. It is told only when the user is interruptible: idle at the desk or talking to her, no do-not-disturb, no game, not in deep focus.
  - **Owner decision:** in a game, on do-not-disturb or in deep focus it waits until you're free.
    - The exception is the last 15 minutes before a deadline you gave, when it breaks through: an overlay notice in a game, not voice; spoken otherwise.
    - Step 1 has no deadlines, so in step 1 it always waits.
  - It re-checks on every attention change (subscribe to the arbiter's observations) and every 20 s.
  - A pass, or a newer different failure, before the tell replaces or cancels the pending tell silently. A held failure that a retry fixed is therefore never told.
  - Away from the desk in step 1, the tell waits for your return and is told then as an interruption, not as a digest line. Step 2 adds the phone.
- **What "interrupt" means:** at the moment of telling, `initiative.raise({ kind: "mission", urgency: "timely", requested: true, key: "watch:<id>:<run>:<errorKey>", buildLineage, text, plain })`. The supervisor has already checked that now is a good time, so `requested: true` only avoids being routed a second time. It goes with an inbox decision card on the watch's item: "Got it" / "Stop watching".
- **What "quiet" means:** never spoken unprompted.
  - Quiet results are written to the watch's history and its inbox item, and answered when asked ("what are you watching?", "how did the build go?").
  - They also go into the digest with `holdInDigest` and a `buildLineage`, so they are read out with "While you were away/focused/playing:" when you come back. Someone who never leaves the desk sees them only on the inbox item or by asking. That is intended.
  - Routing them with `urgency: "digestible"` is not used: at the desk that speaks at once, counts against the hourly budget, and a quieted "mission" category would drop them.
- **Closing the loop (my call):** two lines are not quiet, because they finish something she started:
  - "The Orbit build is green again" after a failure she interrupted you for. It goes through the same interruptible-moment check, and is said once.
  - The end of a watch, if a failure is still standing or you gave a deadline.
  - Any other end is quiet.

### 6. Entry points

- **Brain tool `watch_build`** with parameters `{ project?: string, until?: string }`. It resolves, confirms and records.
  - Adding a tool touches about ten registries (`permissions.ts` names, ask list, verdict and order wording; `requestWords.ts`; `toolRouter.ts`; `persona.ts`; `sequenceGuard.ts`; `workflowRunner.ts`; and others; see the map in the PR notes).
  - Builder's call: whether to add the tool through those registries, or to add a `build` kind to the existing `keep_watch` tool that forwards to the ledger. Either is fine if the brain-facing name stays clear.
  - **Permission (my call):** watching is read-only, so no approval step. Approving a new folder (section 2) is the one ask.
  - `until` is parsed with `settleWhen` (`src/core/reminders.ts`) in step 2. In step 1 a given `until` is refused politely ("I can't take a deadline yet; I'll watch for 12 hours") rather than silently ignored.
- **Listing and stopping from the brain (my call):** the existing `reminders` tool already lists and cancels standing orders. Extend its list and cancel to include build watches, rather than add a second tool. That costs no new registry entries, and typed "stop watching the Orbit build" or "how did the build go?" has a tool to answer from.
- **What counts as "watching" (my call):** the answer to "what are you watching?" names build watches and live standing orders (`keep_watch`), because both are things she promised to keep an eye on. "Stop watching X" matches either by name; if the name fits more than one, she asks which.
- **Fast voice** (`src/core/fastVoiceCommands.ts`):
  - "what are you watching?" is status and not mutating.
  - "stop watching [the X build]" is mutating, and is refused while the screen is locked, like timers.
  - "stop watching" with several watches and no name asks which; the question changes nothing.
  - These are placed before the app-launch fallthrough and do not collide with bare "stop".
  - The manager is passed through `FastVoiceCommandContext` at every `tryHandleFastVoiceCommand` call site (the daemon `voiceAudioHandlers.ts` and desktop `voiceControl.ts`).
- **Mission Inbox:**
  - Each watch is an item `watch:<id>` (`source: "mission"`, status running while watching), refreshed to the phone with `reach.updateMissionInbox`.
  - Stop on a `watch:` item must cancel the watch. Today `onStopTask` ignores its task. Hook it for `watch:` ids, or route `watch:` stops before `stopMission`.
  - The inbox keeps 50 items. An active watch's item is re-upserted on each result, so it isn't the oldest. The ledger, not the inbox, is the source of truth.
- **RPC:** `watches.list` and `watches.cancel`, from a new handler factory (`src/daemon/handlers/buildWatchHandlers.ts`), following the dotted-name pattern of `companionHandlers.ts`.

### 7. Daemon wiring

- The new factory `createBuildWatchHandlers(deps)` owns:
  - the ledger;
  - one `UnrealBuildWatcher` per active watch;
  - the policy timers.
- Its deps are getters for initiative, inbox, reach, SharedAttention, IDE bridge, data path, encrypted store and clock.
- `runtime.ts` adds:
  - a deps block;
  - a spread of `buildRpcHandlers()`;
  - `start()` after Initiative and the inbox exist;
  - `stop()` in `stopWithin` beside the fast-voice timers.
- **On start, the ledger loads:**
  - Active watches whose end has passed are ended, and the end line is held in the digest ("While you were away: I stopped watching…").
  - The rest resume, re-baselining their logs. A failure that happened while the daemon was down is reported in the resume line, not as an interruption.
- **Line budget:** stopping a watch from the inbox and answering its decision card need the inbox hooks (`onStopTask`, and `onDecisionResolved`, which is now wired). Both are written inline in `runtime.ts`. As built, `runtime.ts` is 5,493 of its 5,500-line cap by the cap test's count (`split("\n").length`), so about 7 lines are spare. Exceeding the cap fails CI.
- **No feature flag (my call).** The feature only acts when asked, and `next` is the place for it to bake.

### 8. Testing

All tests use temp dirs and fake clocks, with no network.

- **Ledger:**
  - round trip sealed and unsealed;
  - version check;
  - caps;
  - one per project;
  - ended-watch retention;
  - concurrent writes serialised.
- **`readGitBranch`:**
  - plain repo;
  - linked worktree (`.git` file);
  - detached HEAD;
  - project in a subfolder;
  - not a repo;
  - never spawns a process (spy on `child_process`).
- **Policy (pure):**
  - every table row above;
  - the grace boundary;
  - the 30-minute interruption limit;
  - a branch change during a hold;
  - a failure held through a game, do-not-disturb or deep focus and fixed meanwhile is never told;
  - a failure while away is told once on return;
  - the step-2 deadline shrink, and the step-2 break-through in the last 15 minutes before a deadline (overlay in a game).
- **Identity:** fail → retry fail → pass shares one chain id; a log renamed on editor restart doesn't split it; the reconciler gives "passed after a retry"; a result told directly makes an older queued line stale.
- **Source and identity:**
  - a UBT `Log.txt` fixture (real, with private paths stripped), tied to the right project by its `-Project=` path; another project's result ignored and not stored; a rewritten `Log.txt` read as a new run;
  - a temp Unreal project with `Saved/Logs/*.log`;
  - appended failure and pass segments;
  - a rotated log producing one run, not two;
  - the lineage fields asserted.
- **Daemon-level:**
  - a real `AstraDaemon` (as in `tests/fastVoiceCommands.test.ts`);
  - start a watch through the tool handler;
  - append a failure and see one interruption after grace;
  - append a fix before grace and see nothing;
  - "what are you watching?";
  - "stop watching";
  - Inbox Stop cancels;
  - restart resumes;
  - `watches.list` and `watches.cancel`.
- **Claims:** if README or docs claim the feature, add `docs/CLAIMS.md` rows and keep `scripts/check-doc-counts.mjs` passing.

## Owner decisions (2026-12-11)

1. **Build sources:** he builds from Rider or Visual Studio and from the Unreal Editor. Step 1 watches both UnrealBuildTool's shared log and the project's `Saved/Logs`.
2. **Projects live outside her workspace folder.** Approve once per project at the PC, read-only.
3. **Interrupting:** wait while he is in a game, on do-not-disturb or in deep focus, except in the last 15 minutes before a deadline he gave (step 2).

## Left to the builder

- Whether `watch_build` is a new tool or a `build` kind of `keep_watch`.
- The poll interval for up to 8 watches (measure idle CPU).
- Exact wording of her lines, within the examples above.
- The inbox decision options, as long as one of them stops the watch.
