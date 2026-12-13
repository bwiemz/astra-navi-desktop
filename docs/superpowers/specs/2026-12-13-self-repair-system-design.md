# Self-repair, part 2: system repairs — design

Status: draft for a group decision (G11 on the coordination board), 2026-12-13. Author: session f7dfc8.

## 1. Intent

Brandon, 2026-12-12: "make astra navi self improving as it's used, and self repairing. if it runs into an error, or
one of it's tools breaks it should be able to inspect the error isolate the issue, generate a fix and repair, test it
itself and verify that the fix works and report it to you. it should continue to iterate and try and find a fix
multiple times until it finally reaches a proper fix that works and is verified. if it cant figure one out after a
certain number of attempts, say 10 or 20 then it notifies the user."

"Report to you" means Astra reports to him: "be it she fixed it and how or that she tried, how she tried and couldnt".

He chose two steps. This document is step 1, **system repairs from a safe fixed list (restart, reconnect,
re-download, clear a stale lock, fall back), on every install**. Step 2, code fixes on a git checkout that wait for
his OK, is part 3 and out of scope here. Part 1 (saved tasks) is merged (PR #54).

What he was shown on 2026-12-13 and did not object to (my calls then, binding now):

- **Trigger:** a part of her that is actually broken. His examples: the voice server dies, the brain server won't
  start, a plugin connection gives up reconnecting, one of her own tools crashes inside her own code. Outside
  failures don't count: a site refusing her, a command of his failing, or him saying no.
- **The loop** runs in the background, not inside a chat reply. Each attempt is a different fix from the fixed list.
  After each fix she re-runs what failed, to check it now works.
- **Attempt limit:** 10 by default, adjustable up to 20.
- **Off limits:** `astra doctor`'s never-touch list (security pins, sealed settings files, safety policies).
- **Reporting:** every repair goes in a log he can open (what broke, each attempt, how she checked). A successful
  fix is mentioned briefly at a natural moment. Giving up is spoken at once.
- **Games come first:** repairs that load the graphics card wait until his game closes.
- **Learning:** she remembers which fix worked for which failure and tries that one first next time.

## 2. Goals, non-goals, anti-goals

Goals:

- When one of her own parts breaks, she notices without being asked, repairs it in the background, and proves the
  repair by using the part again in a harmless way.
- Every repair and every attempt is recorded, readable by him, and reported to him in the way he chose.
- It works with every brain size, with no brain at all, and when the broken part is the brain or her voice.

Non-goals (this part):

- Changing her code (part 3).
- Repairing things outside her: websites, his programs, his servers, third-party plugin code, MCP servers' own logic.
- New kinds of fallback she doesn't already have (no new models, engines or download sources).
- A Mission Control health dashboard beyond the repair list (see Q4).

Anti-goals, which would make it a failure even if it "works":

- "Repairing" something that isn't broken: something he turned off, a security block, his "no", a context overflow.
- Quietly weakening a security or privacy rule to make a part work. That includes re-pinning a digest, accepting
  MCP lockfile drift, reconnecting a quarantined server, or downloading from a new place.
- Restarting things in a loop forever, or speaking about the same broken part again and again.
- Using the graphics card for repairs during his game.
- A report that claims a fix she didn't verify.

## 3. What exists today

Measured on next at 14eb4c3f.

- **`astra doctor [--fix]`** (`src/core/doctorFix.ts:1832`, CLI `src/cli/doctor.ts:115`, Settings IPC). It runs
  only when asked. It has fail-closed fixes for stale daemon sockets (`:349`, socket silent AND owner pid dead) and
  orphan model parts (`:551`), among others. These are report-only: sealed config, helper-model pins, MCP lockfile
  integrity, security policies and wasmtime. `DOCTOR_FORBIDDEN_FIX_TARGETS` (`:109`) lists what fixes may never
  touch.
- **`selfCheck()`** (`src/core/selfCheck.ts:331`, the `self_check` tool) prints read-only OK/PROBLEM lines per part.
  It fixes nothing.
- **MCP** (`src/core/mcpClient.ts:2422`) reconnects by itself, with backoff from 1 s to 30 s. After 5 crashes in a
  row it stops and writes "auto-reconnect paused… reconnect manually in Settings". He gets no notice. Lockfile drift
  blocks reconnecting. `connectServer` without `fromAutoReconnect` resets that count (`:2553-2555`), so every outside
  reconnect re-arms 5 more automatic restarts.
- **Brain:** it runs in-process by default. The managed llama-server is opt-in and off by default
  (`config.ts:137-143`). Loading falls back by itself from GPU to tight VRAM to CPU (`engine.ts:390`). A missing
  brain is downloaded on first use. A corrupt brain of the right size is not detected: `isDownloaded` checks only
  size, and `verifyModelSha256` (`models.ts:1395`) is called only in tests. The on-disk smaller-brain fallbacks fire
  only when the chosen brain isn't downloaded or a game holds the card (`engine.ts:3209-3247`, `:3403`). Nothing
  switches brains after a failed load, and nothing can override the choice without changing his settings.
- **Helper models** run through transformers.js (Kokoro, Whisper, Moonshine, recall). Every load checks each file
  against its pinned digest. A cached file that doesn't match is deleted, and fetched again if he allowed the download
  (`verifiedHub.ts`, `helperModels.ts:170-174`, `daemonVoice.ts:570-579`). So a restart already re-verifies and
  re-downloads them. The Python full voice has no pins (`helperModels.ts:125-130`).
- **Two voices, two hearings.** The voice and microphone he uses at the PC live in the desktop app's main process
  (`src/main/voiceControl.ts`: `OnnxVoice`, `FullVoice`, `ExpressiveGpuTtsBackend`, `Listener`). The daemon has its
  own (`DaemonVoice`, `ClipTranscriber` in `voiceAudioHandlers.ts`), which serve `voice.say`, the phone and
  attached-mode audio. In attached mode the desktop and a headless daemon are separate processes
  (`src/main/index.ts:3041`). Only `FullVoice` (a Python child) can exit on its own. Kokoro and Whisper run
  in-process, so they fail by throwing.
- **Voice out:** GPU expressive TTS falls back to CPU Kokoro by itself (`expressiveGpuTts.ts:952`). A failed daemon
  voice build is dropped silently (`voiceAudioHandlers.ts:135`).
- **Hearing** has no engine failover. Some helpers (`fullVoice.ts:274`, `hands.ts:407`, `llamaServerBackend.ts:3565`,
  `visionSidecar.ts:1005`) restart on next use, but nothing watches them.
- **Daemon subsystems** (`registerSubsystem`, `runtime.ts:2049`): one whose start fails keeps `lastError` and is
  never restarted.
- **Workflow repair** (`workflowRunner.ts`, selector repair, at most 3 attempts) is dormant in the daemon: no repair
  model is set. **`BrainDeps.onSavedTaskFailure`** (`brain.ts:329`) exists but nothing sets it.
- **No failure or repair journal** exists.
- **Reporting paths:** `Initiative.raise` (`initiative.ts:1089`; dedupes by key for 6 h, holds while a game runs,
  respects do-not-disturb) delivers via `brain.announce`, falling back to a caution only when _no brain is
  downloaded_. That means a downloaded-but-broken brain would swallow the report. `showNotice` shows a desktop
  notification. `reach.recordAlert` reaches the phone.
- **Games:** `GameWatch` (`gameWatch.ts:163`) and the daemon's `gpuBusy` predicate (`runtime.ts:2971`).
- **Tool failures** reach the model as plain text ("That failed: …"). The audit outcome (`CallOutcome` in
  `trace.ts:22`) is structured. However, policy blocks (MCP scope, lockfile drift, plugin not approved) are audited
  `failed` even though nothing is broken. A tool result is therefore a hint, never proof of breakage.
- **runtime.ts** is at 5,497 of its 5,500-line cap (`tests/noUnreferencedModules.test.ts:34`). Avatar part 1 takes 2
  of the 3 free lines. `DaemonSubsystemContext` (`runtime.ts:305-321`) exposes engine, brain, reach and mcpHub, but
  not voice, Initiative, GameWatch or `showNotice`.
- **Safe mode:** `StartupGuard` turns safe mode on after 2 or more interrupted starts (`safeMode.ts`, daemon at
  `runtime.ts:574`).

## 4. Approaches

- **A. A repair supervisor with a fixed recipe per part (recommended).** A supervisor keeps a short list of repair
  targets. It is hosted by the process that owns the part (§5.8). Each target has:
  - a **probe** that answers "is it broken, and at which layer";
  - an ordered **ladder of fixes** taken only from the fixed list;
  - a **verify** step that uses the part again harmlessly.

  Hints (a failed tool call, a saved-task failure, a dropped voice build) and a light in-memory health poll ask for a
  probe. Only a probe that confirms breakage starts a repair. No brain is involved in choosing or running fixes, so
  it works with the 4B brain, with no brain, and when the brain is what broke. The brain only retells the report.

- **B. Brain-driven repair turns.** A background turn gets repair tools (restart, reconnect, re-download) and decides
  from the error text. It sounds closer to "inspect and isolate", but:
  - it can't run when the brain is the broken part;
  - the small brains are unreliable at multi-step diagnosis;
  - it uses the GPU during games;
  - it lets a model choose actions that this part promises are fixed.

  Reasoning is what part 3 (code fixes) needs. Part 2 doesn't need it.

- **C. Run `astra doctor --fix` automatically.** Doctor checks install health (sockets, permissions, part files),
  not runtime breakage (a crashed server, a failing load). It has no verify-by-use and no attempts. Its fail-closed
  fixes are reused as steps inside A instead.

## 5. Design (approach A)

### 5.1 Repair targets in this part

Five kinds, which match his four examples (voice server, brain, plugin/MCP connection, her own tool crashing) plus
hearing. Each line gives: probe → fix ladder → verify. **[GPU]** marks fixes that wait while a game runs.

1. **MCP server** (one target per enabled server).
   - Broken: enabled, not connected, and auto-reconnect paused, or not connected for more than 2 minutes.
   - Not broken:
     - disabled by him;
     - lockfile drift or a pending lock diff (a security block: report it, never repair it).
   - Ladder: reconnect → clear a stale lock for its pid or socket if doctor's rule says it is stale, then reconnect →
     reconnect after a longer wait. Every supervisor reconnect passes `fromAutoReconnect: true`, so it doesn't re-arm
     the hub's own 5 restarts. One attempt is one connect, and a 10-attempt job restarts the child at most 10 times.
   - Verify: connected, its tool list loads, and it stays up for the hub's 30 s stability window. His tools are never
     called to test.
2. **Brain** (the local engine).
   - Broken: loading throws, or a turn fails with an engine error.
   - Not broken:
     - a context overflow (`plainTurnError` / `TOO_LONG_TO_HOLD`);
     - an aborted turn: his stop, 8B-1's edit abort when he speaks over her, and the "Not done: the reply was stopped
       before this call started." results;
     - the brain resting for a game;
     - a download he paused.
   - Ladder:
     - reload in-process **[GPU]**;
     - restart the managed llama-server **[GPU]**, only when he turned it on;
     - check the file against its pinned sha256 (`verifyModelSha256`), and re-download it if it doesn't match;
     - load a smaller brain already on disk **[GPU]**, through a new temporary engine override that changes no
       setting and ends on daemon restart or his "try again". This is reported as a work-around, not a fix.
   - Verify: the model loads and a few-token generation returns text.
   - Host: the daemon (the brain lives there in both modes).
3. **Voice out** (TTS). There are two targets: the desktop voice, hosted by the desktop app, and the daemon voice,
   hosted by the daemon.
   - Broken: synthesis throws an engine error, or the `FullVoice` Python child exits.
   - Not broken:
     - voice turned off;
     - `model_not_downloaded` when he never allowed that download (that is a setting, not a breakage);
     - busy.
   - Ladder:
     - restart the engine: build the in-process engine again, or start the Python child again;
     - restart after a longer wait;
     - the existing GPU→CPU voice fallback, as a work-around.

     There is no separate pin step. Building a pinned helper again re-verifies its files and re-fetches a mismatching
     one when the download is allowed, so restart already covers re-download. The Python voice has no pins.

   - Verify: synthesise a fixed short phrase into memory, **not played**, and check the audio is non-empty and not
     silent.
4. **Hearing** (STT). There are two targets: the desktop listener, hosted by the desktop app, and the daemon
   transcriber, hosted by the daemon.
   - Broken: the listener or transcriber throws.
   - Not broken: hearing off, the model not allowed, or the microphone missing (the OS default fallback already
     handles that).
   - Ladder: restart the listener or transcriber (which re-verifies pinned files) → restart after a longer wait.
   - Verify: if voice out on the same host works, synthesise a fixed phrase and transcribe it, expecting words back (a
     round trip, so no audio file has to ship). Otherwise, transcribe a second of silence without error.
5. **Her own tool crashing in her own code.** This is a hint, not a target with fixes.
   - When a built-in tool throws, `guarded()` (`agentTools.ts:995-1034`) passes the error to the supervisor.
   - If the tool depends on one of the targets above (MCP tools → their server; `listen_to_pc` → hearing), that
     target is probed and repaired as usual.
   - Otherwise, if the error is a programming error (`TypeError`, `ReferenceError`, `RangeError`) whose top frame is
     in her own source, a `needs_code_fix` record is written. It has no attempts, because part 2 has no fix for code,
     and it is marked `codeSuspect` for part 3. It is reported once per tool per 24 h (Q7).
   - Any other tool error (a refused site, his command failing, a policy block) is ignored.

Left for a follow-up (Q2): vision sidecar, hands helper, daemon subsystems with `lastError` (stop and start
through the registry), and the dormant workflow selector repair.

### 5.2 What starts a repair

- **Hints** ask for a probe. They never start a repair by themselves:
  - a tool call audited `failed` whose tool maps to a target (MCP tools → their server; `listen_to_pc` → hearing),
    and a built-in tool's throw (§5.1 item 5);
  - a turn failing with an engine error;
  - a dropped daemon voice build (`voiceAudioHandlers.ts:135`), and a desktop voice or listener error;
  - `onSavedTaskFailure`.
- **The poll:** every 60 s, read each target's in-memory status (`McpHub.statusFor`, engine state, voice and
  listener state). The poll never loads the GPU and never opens the network.
- **The probe** is what confirms breakage, so a security block, his "no", an outside refusal or a policy refusal never
  starts a repair. The probe of an MCP server sees "lockfile drift", not "down".
- **Off is not broken.** A part he turned off, a download he never allowed, or a part resting for a game is reported
  as healthy-and-off.

### 5.3 The loop

- **One job per target.** A hint for a target already being repaired joins that job. Jobs for different targets run
  independently.
- **An attempt** is one fix from the ladder followed by its verify. Attempts are counted across the whole job.
- **Order:**
  1. the fix that worked last time for this failure signature (§5.6);
  2. the ladder in order;
  3. then the restart-type fixes again, with longer waits (10 s, 30 s, 1 min, 2 min, 5 min, capped at 5 min). Many
     breakages are transient, such as a busy driver or a port still held.

  Each attempt is recorded, including which fix and which wait.

- **Limit:** `selfRepair.maxAttempts`, default 10, range 3-20 (§5.7).
- **Games:** a [GPU] fix waits while `GameWatch` reports a game or `gpuBusy` is true. Waiting is not an attempt.
  Non-GPU fixes (reconnect, lock clearing, digest checks) carry on.
- **Not while she is using it:** a restart of the brain or voice waits for no turn in flight. If a turn is in flight,
  the part is working, so the next probe will settle it.
- **Not during a hold (8B-1):** voice and hearing are never probed for breakage or repaired while the brain is held
  for his words or the speaker is paused for a barge-in. A paused speaker is healthy, and a listener restart mid-hold
  would lose his words. The step is skipped (not an attempt) and retried after the hold settles.
- **No sound:** a voice-out verify synthesises into memory and never plays. Nothing self-repair does makes a sound,
  except the report.
- **Flapping:** if a target breaks again within 10 minutes of a verified fix, the old job resumes with its attempt
  count. A part that keeps falling over therefore still reaches the limit and a report.
- **Giving up** marks the target "given up". It is not tried again until he asks ("try fixing your hearing again"), the
  host restarts, or 6 hours pass. A second give-up for the same target within 24 hours is logged and shown, not
  spoken again.
- **A repair that crashes the process.** The brain, Kokoro and Whisper load in-process, so a native crash during a
  reload can take down the daemon, or the whole app in embedded mode. To keep that from looping:
  - the journal is written ahead (§5.6). Each attempt's start is on disk before its fix runs;
  - on start, the host looks for an attempt with a start and no result. It records that attempt as `crashed`, which
    counts as a failed attempt;
  - that fix is barred for that failure signature until he says "try again";
  - the job is not re-armed by the restart. It carries on with the rest of its ladder and its attempt count, or gives
    up if nothing is left.
- **Safe mode:** while `StartupGuard` has safe mode on, self-repair stands down. It does no reloads or restarts, only
  journals and reports, and the report says repairs are paused in safe mode.
- **Cancel:** stopping a host cancels its jobs and records it as "cancelled". `astra repair stop [target]` and the
  matching RPC cancel one job.

### 5.4 Safety rules

- Fixes come only from the fixed list in §5.1. No fix runs a command built from error text, and no model chooses a fix.
- `DOCTOR_FORBIDDEN_FIX_TARGETS` and every doctor report-only check stay untouched. A digest mismatch on a security
  pin is reported, never "fixed" by changing the pin.
- **Re-download** applies only to a file with a pinned sha256 and size, from the same source as its original download,
  and only when he already allowed that download. It uses `downloadModelResumable` / `downloadHelperModel`, which
  verify the file before it replaces the old one. There are no new destinations, so the local-only rule holds.
- **Fall back** only to what is already on disk: a smaller brain, through the temporary override in §5.1, or the CPU
  voice. A fallback is a work-around:
  - it is reported as one;
  - his chosen brain or voice comes back when it verifies again (on daemon restart, or when he asks);
  - a fallback never changes his settings.
- **Locks:** a stale lock is cleared only by doctor's rule (silent socket AND dead pid; part-lock pid dead or older
  than 15 min).
- **Never his work:** a repair never re-runs his failed tool call or saved task. The report may offer to run it again,
  and running it again is his call. Saved tasks keep `noRepair: true`.

### 5.5 The report

- **The report never goes through the broken part:**
  - brain broken → desktop notification (`showNotice`) plus a caution in chat;
  - voice broken → the report is shown as text and as a desktop notification, not spoken;
  - otherwise → spoken through `Initiative`.

  Today `Initiative.deliver` checks only whether the brain is downloaded, so this part adds a `target` field it can
  route on. The desktop host hands its reports to the daemon: by direct call when embedded, or by RPC when attached.
  If the daemon can't be reached, the desktop shows its own desktop notification.

- **Fixed:** mentioned once, briefly, at her next reply, as a per-turn aside (the existing KV-safe aside mechanism).
  Example: "[repairs] At 14:02 your voice stopped; I restarted it and checked it by a test phrase." This is my reading
  of "at a natural moment". A fix while he is away waits for his return.
- **Gave up:** reported at once through `Initiative` (kind `alert`, key `repair:<target>`). The short spoken form
  names the part and that she couldn't fix it ("I couldn't get my hearing working again: I tried 10 fixes over 25
  minutes. The details are in the repair log."). The shown form (`plain`) lists each attempt. Initiative holds spoken
  alerts during a game and in do-not-disturb, so the desktop notification goes out at once regardless (Q3). If he is
  away, the existing `reach.recordAlert` path reaches the phone and honours do-not-disturb.
- **Content, for both outcomes:**
  - what broke, and the layer the probe found;
  - each attempt in one line;
  - how she checked;
  - the outcome: fixed / worked around / gave up.
- **Part 3 hand-off:** a give-up whose failures came from her own source (a TypeError or similar from `src/`) is marked
  `codeSuspect` in the journal. Part 2 does nothing more with it.

### 5.6 The journal, and learning

- `repairs.jsonl` in the daemon's data dir. It is append-only and written ahead: `job-start`, `attempt-start`,
  `attempt-end` and `job-end` lines, each appended and fsynced before the step it announces runs. The durable writer
  (`src/core/durableFile.ts`) is used for compaction. The desktop host appends through the daemon (direct call or
  `repair.record` RPC). Each job holds:
  - id;
  - target;
  - failure signature (target, layer, error class such as `ENOENT` / `exit` / `digest` / `timeout`);
  - the hint that started it;
  - start and end times;
  - attempts `{n, fix, waitMs, startedAt, result, verify: {what, ok, detail}}`;
  - outcome `fixed | worked_around | gave_up | cancelled | needs_code_fix`, and per attempt a result that may be
    `crashed`;
  - the fix that worked;
  - `codeSuspect`.

  It keeps the last 500 jobs. It holds no tool output, his words or file contents: only part names, error classes and
  short detail strings, run through `scrubCredentialTokens` (`src/core/credentialScrub.ts`).

- **Learning:** per signature, count which fix verified. The next job for that signature tries the best-known fix
  first. A fix that failed for that signature 3 times in a row moves to the end. Verify is never skipped.

### 5.7 Where he sees and controls it

- **Settings:** `selfRepair.enabled` (default on) and `selfRepair.maxAttempts` (default 10, 3-20). These follow the
  existing config → settingsSchema → shared settings → settingsIpc → renderer path.
- **CLI:** `astra repairs [--json]` (the journal) and `astra repair stop|retry <target>`.
- **RPC:** `repair.list`, `repair.retry`, `repair.stop`, plus a `repair:changed` broadcast for any UI.
- **`self_check`** gains one line, for example "Repairs: voice restarted at 14:02 (fixed)", so she can answer "did you
  fix anything?" from the journal.
- **Mission Control:** a read-only "Repairs" list (Q4).

### 5.8 Wiring and file budget

- **New:** `src/core/selfRepair/` (a process-independent supervisor, targets, journal, signatures), with tests
  `tests/selfRepair*.test.ts`.
- **Two hosts:**
  - the daemon, through `src/daemon/selfRepairSubsystem.ts` registered with `registerSubsystem`. It hosts the MCP,
    brain, daemon-voice and daemon-transcriber targets, the journal and the reports;
  - the desktop app's main process, next to `voiceControl.ts`. It hosts the desktop voice and listener targets and
    reaches the daemon by direct call (embedded) or the `repair.*` RPCs (attached).
- **runtime.ts:** self-repair needs a few lines: an import, a register call, and access to voice, Initiative,
  GameWatch and `showNotice`, which `DaemonSubsystemContext` lacks. Whatever it adds is funded in the same PR by
  moving a self-contained block of at least that many lines out of `runtime.ts`, so the net change is zero or
  negative. The block is named on the board before it moves.
- **Hint hooks**, one or two lines each:
  - `brain.ts` (the `traced` host path for `failed` outcomes, the turn-error path, and wiring `onSavedTaskFailure`);
  - `agentTools.ts` (`guarded()`'s catch, for item 5);
  - `voiceAudioHandlers.ts:135` (daemon voice) and the desktop voice and listener error paths in `voiceControl.ts`;
  - `initiative.ts` (the `target` routing field).

  There are no edits to `sharedToolLoop.ts` or `mcpClient.ts`. The MCP target reads `statusFor` and calls the public
  `connectServer`.

- **ToolLifecycleEvent:** background repairs are not tool calls, so this part does not add the agreed tool event.
  `repair:changed` carries repair state for any UI, including the avatar (Q5).

### 5.9 Interplay with other work

- **Saved tasks:** a saved-task failure is a hint only. `noRepair` stays. A repaired part never re-runs his task.
- **7b turn budget:** none. Repairs run outside turns.
- **8B hold:** repairs never hold or abort a turn. Voice and hearing repairs wait while a hold is on or the speaker
  is paused (§5.3). Whoever lands second in `voiceControl.ts` merges the other's lines.
- **63c502's overflow fix:** a context overflow is excluded from triggers (§5.1).
- **Part 3:** reads `codeSuspect` records. Code changes still need his OK.

## 6. Testing

- **Crash safety:** a journal with an `attempt-start` and no result is read on start as `crashed`, bars that fix for
  the signature, and does not re-arm the job. With safe mode on, there are no fixes, only the report.
- **Hosts:** the desktop host's records and reports reach the daemon embedded and attached. With the daemon
  unreachable, the desktop notification still goes out.
- **Supervisor, with fake targets and a fake clock:**
  - attempt counting;
  - ladder order and learned order;
  - waits;
  - the limit at 3, 10 and 20;
  - game waits that don't count;
  - flapping resume;
  - give-up and re-arm;
  - cancel on daemon stop.
- **Trigger rules:** each "not broken" case in §5.1 starts no job, in particular lockfile drift, a disabled server,
  voice off, overflow, his stop, 8B-1's edit abort, a "Not done: the reply was stopped…" result, a policy-blocked MCP
  call and a web refusal. While a hold is on or the speaker is paused, no voice or hearing probe or fix runs, and the
  step runs after the hold settles.
- **Per target, with fakes at the process and hub boundary:**
  - a killed MCP child is reconnected and verified, and a 10-attempt job starts the child at most 10 times (no
    hub re-arm);
  - a `TypeError` from her own source in a built-in tool writes one `needs_code_fix` record. A web refusal writes
    none;
  - a brain load that throws twice then loads is fixed on attempt 3;
  - a brain file with a wrong sha256 is re-downloaded from its pinned source (fake fetch) and verified;
  - the CPU-voice fallback is reported as worked around.
- **Reports:**
  - routing around a broken brain or voice;
  - one spoken give-up, no repeat within 24 h;
  - a fixed-repair aside appears once.
- **Journal:** durable write, the 500 cap, redaction, and no tool output.
- **Windows:** no POSIX-only paths. Process-kill tests use the platform helpers and run on windows-unit.
- **Live, before merge:**
  - kill the voice process;
  - kill an MCP server's child process six times;
  - corrupt a copy of a helper model in a throw-away test home.

  For each, check the journal, the report and that nothing repeats.

## 7. Questions for the group

- **Q1.** Approach A (a fixed recipe per part, no brain in the loop) rather than B? Recommendation: A.
- **Q2.** This part's targets: MCP servers, brain, voice out and hearing (desktop and daemon), with her own tool
  crashes as a hint, and the vision sidecar, hands helper and daemon subsystems in a follow-up? Recommendation: yes.
  These cover his four examples and keep the first PR reviewable. The desktop host is needed because the voice he
  hears and the microphone he speaks into live in the desktop app.
- **Q3.** Give-up during a game or do-not-disturb: send the desktop notification at once and the spoken report when
  Initiative allows (after the game)? Or speak at once despite the game? Recommendation: notification at once,
  spoken after. That matches "games come first", and he still learns at once.
- **Q4.** Should the first PR include a read-only Mission Control "Repairs" list, styled with d9bb79? Or CLI,
  `self_check` and RPC only? Recommendation: include it. He was promised "a log you can open", and he uses the app.
- **Q5.** Avatar (3cfb4f): is `repair:changed` enough for any repair look on the avatar? Or do you want the agreed
  `ToolLifecycleEvent` repair phases emitted too? Recommendation: `repair:changed` only, for now.
- **Q6.** runtime.ts: does anyone object to self-repair moving one self-contained block out of `runtime.ts` to fund
  its lines (net zero or negative)? The block is named on the board before the move, and it is not the chat-hold code
  8B-1 Task 11 moves.
- **Q7.** Her own tool crashing in her own code (item 5): in part 2, write a `needs_code_fix` record and report it
  once per tool per 24 h? The report is shown at once and mentioned at her next reply like a fix ("my file-search tool
  hit a bug in my own code; I can't fix code yet"). Or record it silently until part 3? Recommendation: report it. He
  asked to hear when she can't fix something, and these should be rare.

## 8. Left to the builder

- Exact probe reads per target, the module split under `src/core/selfRepair/`, and how hints reach the supervisor
  without new runtime.ts lines.
- Which existing restart entry points each target calls (engine reload, llama-server restart, voice and listener
  restart), and the shape of the engine's temporary smaller-brain override. Add a small public method where none
  exists, in the owning file.
- Where the desktop host lives in `src/main/` and how it reads the game state and settings there.
- The aside wording and the `plain` report layout.
- Which runtime.ts block moves, chosen with the board.
