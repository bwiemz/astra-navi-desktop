# Self-repair, part 2: system repairs — design

Status: **approved by group decision G11, 2026-12-13** (~18:10Z, all seven sessions: f7dfc8 proposing, the
coordinator, 3cfb4f, 63c502, d9bb79, 3a98d3, adbb97; Q1-Q7 as recommended). Each session's conditions are folded in
below and listed in §9. Brandon's rule while he is away: the sessions decide design calls together, and he reviews.
Author: session f7dfc8.

**Corrected after the plan (G12) and its execution:** §3 and §5.1 are updated to match plan rulings R1-R4 and R6-R7.
Every ruling, and each execution ruling that changes behaviour against this spec, is listed in §10. Where any other
section still reads otherwise, §10 wins.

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
  reconnect re-arms 5 more automatic restarts. Its transports are `stdio` and `http` (`:998`), so a server has no
  socket to clear. The locks on these paths already clear themselves: `withExclusiveLockFile` treats a lock as stale
  after 60 s with a dead pid, and the daemon unlinks a dead socket at start (`ipcServer.ts:894`) (R1).
- **Brain:** it runs in-process by default. The managed llama-server is opt-in and off by default
  (`config.ts:137-143`). Loading falls back by itself from GPU to tight VRAM to CPU (`engine.ts:390`). A missing
  brain is downloaded on first use. Every load runs `ensureFileMatchesPin` (`engine.ts:3318`): a file that doesn't
  match its pin is removed, and the next load downloads it again. But a `.verified` marker (size and mtime,
  `pinnedDigest.ts:127-166`) skips the hash, so damage after that first check goes unnoticed (R2).
  `isVramMemoryError` (`engine.ts:264`) misses node-llama-cpp's `InsufficientMemoryError`, which never sets `name`,
  and its message "Not enough VRAM to fit the model…" (R3). The on-disk smaller-brain fallbacks fire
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
  of the 3 free lines. (A point-in-time count, superseded, §10: R9 moved a block out to fund self-repair's lines.) `DaemonSubsystemContext` (`runtime.ts:305-321`) exposes engine, brain, reach and mcpHub, but
  not voice, Initiative, GameWatch or `showNotice`.
- **Safe mode:** `StartupGuard` turns safe mode on after 2 or more interrupted starts (`safeMode.ts`, daemon at
  `runtime.ts:574`). `markBootHealthy()` resets it after 15 s of healthy uptime (`runtime.ts:4172`), so it can't see
  a crash during a repair minutes later. On Windows a shutdown, update restart or logoff sends no signal Node sees
  (libuv maps only Ctrl+C, Ctrl+Break and a console close), and Electron's `before-quit`, `will-quit` and `quit`
  don't fire then either. So a missing clean-stop record can't by itself mean a crash (R4).
- **Mission Control's Missions panel** (`missions.ts:135-191`) builds `article.card` > `div.card-header`
  (`h2.card-title`, `p.muted`), `span.badge <state>`, and `div.step-list > div.step-item > div.list-row-top`. Its
  step output is `details > summary.muted`, built with `document.createElement` (~202-215). There is no
  `section.card[data-panel]` markup there (R6).
- **A chat entry** is built by `entryElements` (`src/renderer/src/main.ts:966`), with its own `p.caution` at ~1007.
  No test of G9's mark exists on next to copy (R7).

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
   - Ladder: reconnect → reconnect after a longer wait. There is no stale-lock step: a server has no socket of its
     own, and the locks on these paths already clear themselves (§3, R1). Every supervisor reconnect passes
     `fromAutoReconnect: true`, so it doesn't re-arm the hub's own 5 restarts. One attempt is one connect, and a
     10-attempt job restarts the child at most 10 times.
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
     - re-hash the file against its pin with `fileMatchesPin`, ignoring the `.verified` marker **[GPU]** (the reload
       after it uses the card). On a mismatch, first unload the brain, then remove the file and its marker exactly as
       `ensureFileMatchesPin` does, and the reload downloads the pinned file. The unload comes first because
       llama.cpp maps the model file, and on Windows a file with a mapped view can't be deleted (R2);
     - load a smaller brain already on disk **[GPU]**, through a new temporary engine override that changes no
       setting and ends on daemon restart or his "try again". This is reported as a work-around, not a fix.
   - Verify: the model loads and a few-token generation returns text. This uses the card, so it waits during a game
     like a [GPU] fix (§5.3).
   - **A GPU out-of-memory on load means the card is busy, not that the brain is broken.** Brandon also runs Unreal
     Editor on the same card, and GameWatch doesn't count it. So an out-of-memory is treated like a game wait (not an
     attempt, and probed again later), or the job goes straight to the smaller-brain or CPU work-around. The big load
     is never retried 10 times against his editor. As built, a turn that failed out of memory makes the probe answer
     "busy", so no job starts (§10, GPU gating).
   - **Out-of-memory detection is fixed at its source (R3).** `isVramMemoryError` also matches node-llama-cpp's
     `InsufficientMemoryError`, by constructor name and by its "Not enough VRAM to fit the model…" message. As
     intended, the loader's own VRAM fallbacks (the 8,192-token retry, then CPU) now catch it too.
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
     target is probed and repaired as usual. (`listen_to_pc` → hearing is superseded, §10 "Tool hints".)
   - Otherwise, if the error is a programming error (`TypeError`, `ReferenceError`, `RangeError`) whose top frame is
     in her own source, a `needs_code_fix` record is written. It has no attempts, because part 2 has no fix for code,
     and it is marked `codeSuspect` for part 3. It keeps the error class and her own top frame (`src/...:line`). The
     error message is kept, scrubbed, for his log only and never enters her context. It is reported once per tool per
     24 h (Q7).
   - Any other tool error (a refused site, his command failing, a policy block) is ignored.

Left for a follow-up (Q2): vision sidecar, hands helper, daemon subsystems with `lastError` (stop and start
through the registry), and the dormant workflow selector repair.

### 5.2 What starts a repair

- **Hints** ask for a probe. They never start a repair by themselves. **A hint carries a kind and a tool name, nothing
  else.** It never carries the call's arguments (his search words, a path), its result text, or a saved task's error
  text, all of which can hold outside text. Hints come from:
  - a tool call audited `failed` whose tool maps to a target (MCP tools → their server; `listen_to_pc` → hearing,
    superseded, §10 "Tool hints"), and a built-in tool's throw (§5.1 item 5);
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
- **Games:** a [GPU] fix waits while `GameWatch` reports a game or `gpuBusy` is true. So does a verify that loads
  the card: the brain's few-token check, a GPU voice synthesis, and the hearing round trip through Whisper. Waiting is
  not an attempt. Non-GPU fixes and verifies (reconnect, lock clearing, digest checks) carry on.
- **One attempt at a time, and every verify ends.** A job runs one fix or verify at a time, and each verify has its
  own time limit. An in-process model load that times out can't be cancelled, so the job never starts a second load
  while the first still runs. Two loads at once would cause an out-of-memory, the very thing being repaired. The job
  waits for the timed-out load to settle, treating the host as busy, before the next fix. (The wait is bounded,
  superseded, §10 "Every step ends".)
- **Not while she is using it:** a restart of the brain or voice waits for no turn in flight. If a turn is in flight,
  the part is working, so the next probe will settle it.
- **Not during a hold (8B-1):** voice and hearing are never probed for breakage or repaired while the brain is held
  for his words or the speaker is paused for a barge-in. A paused speaker is healthy, and a listener restart mid-hold
  would lose his words. The step is skipped (not an attempt) and retried after the hold settles; one skipped for
  longer than the part's in-use cap counts after all (§10 "Every step ends").
- **No sound:** a voice-out verify synthesises into memory and never plays. Nothing self-repair does makes a sound,
  except the report.
- **Flapping:** if a target breaks again within 10 minutes of a verified fix, the old job resumes with its attempt
  count. A part that keeps falling over therefore still reaches the limit and a report. (Superseded, §10: a new job
  carries the count forward, R-M, and its give-up reports the whole run.)
- **Giving up** marks the target "given up". It is not tried again until he asks ("try fixing your hearing again"), the
  host restarts, or 6 hours pass. A second give-up for the same target within 24 hours is logged and shown, not
  spoken again.
- **A repair that crashes the process.** The brain, Kokoro and Whisper load in-process, so a native crash during a
  reload can take down the daemon, or the whole app in embedded mode. (Superseded by R4 in §10: the crash signal
  comes from the journal's `host-start` and `host-stop` records, not from StartupGuard.) To keep that from looping:
  - the journal is written ahead (§5.6). Each attempt's start is on disk before its fix runs;
  - on start, the host looks for an attempt with a start and no result. **Only if `StartupGuard` saw a crash** (its
    own interrupted-start signal) is that attempt recorded as `crashed`. A crashed attempt counts as a failed attempt,
    and that fix is barred for that failure signature until he says "try again";
  - otherwise the attempt is recorded as `interrupted` and is neither counted nor barred. He may have closed the app,
    the PC may have shut down, or Windows may have restarted for an update mid-attempt. A reload takes 20-40 s and a
    wait can last 5 minutes, so this happens;
  - the job is not re-armed by the restart. It carries on with the rest of its ladder and its attempt count, or gives
    up if nothing is left.
- **Safe mode:** while `StartupGuard` has safe mode on, self-repair stands down. It does no reloads or restarts, only
  journals and reports, and the report says repairs are paused in safe mode.
- **Cancel:** stopping a host cancels its jobs and records them as "cancelled" (shown as "Stopped"). It clears every
  wait timer, and awaits any journal append still in flight before it resolves, so `daemon.stop()` never leaves a
  write running after a test removes its folder. `astra repair stop [target]` and the matching RPC cancel one job.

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
- **Locks:** (superseded by R1 in §10: this part has no lock fix.) The only lock fix is doctor's stale-socket rule:
  the socket doesn't answer AND its owner pid is dead.
  Doctor's `.part` cleanup is never used, in particular its 15-minute age branch (`doctorFix.ts:645-690`). A download
  he paused leaves an unlocked `.part` older than 15 minutes, and deleting it would throw away his resume.
- **Never his work:** a repair never re-runs his failed tool call or saved task. The report may offer to run it again,
  and running it again is his call. Saved tasks keep `noRepair: true`.

### 5.5 The report

- **Only fixed wording reaches her (3a98d3).** Free text from a failing part is outside text: an MCP server's error
  or stderr, an HTTP body, a log line, an error `message`. So three things are built only from templates, part names,
  fixed error classes, times and counts:
  - the `[repairs]` aside;
  - the `text` of the Initiative report she retells;
  - the `self_check` line.

  Part names come from one shared label table (§5.7): her own parts by fixed label, and an MCP server by the name he
  gave it in his config, never a tool's self-description. Free detail strings appear only where he reads them: `astra
repairs`, the Repair log card, and the notification's `plain`. If detail is ever wanted in her context, it must latch
  outside-text taint, as `announce({ outsideText: true })` does. `scrubCredentialTokens` removes secrets, but it
  doesn't stop instructions.

- **"How she checked" names the check that actually ran.** Each verify has one fixed phrase. For example:
  - "a test phrase made in memory";
  - "it reconnected and listed its tools";
  - "it loaded and answered a short prompt";
  - "it heard a test phrase";
  - "it loaded and ran on silence", for the hearing fallback, never "I checked it can hear".

  A fallback says "worked around".

- **The report never goes through the broken part:**
  - brain broken → desktop notification (`showNotice`) plus a caution in chat. The caution attaches to that failed
    turn's chat entry, in its `.caution` slot (after the reply, before `.log-meta`), not as a separate entry. It
    appears once after a `renderLog` re-render, which is tested the same way as G9's mark;
  - voice broken → the report is shown as text and as a desktop notification, not spoken;
  - otherwise → spoken through `Initiative`.

  Today `Initiative.deliver` checks only whether the brain is downloaded, so this part adds a `target` field it can
  route on. The desktop host hands its reports to the daemon: by direct call when embedded, or by RPC when attached.
  If the daemon can't be reached, the desktop shows its own desktop notification.

- **Fixed:** mentioned once, briefly, at her next reply, as a per-turn aside (the existing KV-safe aside mechanism).
  Example: "[repairs] At 14:02 Voice (desktop app) stopped; restarted it; checked with a test phrase made in memory;
  fixed." This is my reading of "at a natural moment". A fix while he is away waits for his return. The aside goes in
  after `effectiveMessageText`, not into `message.text`, so it never counts as his words or vouches for an address.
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

- The journal is a **`SealedLog`** (`sealedFile.ts:293`) in the daemon's data dir, named `repairs`. Traces and reply
  records use the same class, `dataDirFreeze.ts` covers it, and it is sealed like her other records. A plain file
  would be a new unsealed writer that the plaintext scans exist to catch, and it would keep writing through a restore.
  - It is append-only and written ahead: `job-start`, `attempt-start`, `attempt-end` and `job-end` records. The fix
    or step a record announces waits until that `append()` promise has resolved with the segment on disk.
  - The journal exposes `whenSaved()` (over `SealedLog.whenWritten()`), which the host's stop awaits.
  - There is **one writer**. The desktop host appends through the daemon (direct call or the `repair.record` RPC).
  - Size is bounded: at daemon start, the single writer trims it to the newest 500 jobs by rewriting.

  Each job holds:
  - id;
  - target;
  - failure signature (target, layer, error class such as `ENOENT` / `exit` / `digest` / `timeout`);
  - the hint that started it;
  - start and end times;
  - attempts `{n, fix, waitMs, startedAt, result, verify: {what, ok, detail}}`;
  - outcome `fixed | worked_around | gave_up | cancelled | needs_code_fix`;
  - the fix that worked;
  - `codeSuspect`.

  It holds no tool output, hint arguments, his words or file contents: only part names, error classes, her own top
  frame for a code fix, and short detail strings run through `scrubCredentialTokens`
  (`src/core/credentialScrub.ts`). Attempt results include `crashed` and `interrupted` (§5.3).

- **Learning:** per signature, count which fix verified. The next job for that signature tries the best-known fix
  first. A fix that failed for that signature 3 times in a row moves to the end. Verify is never skipped. **The
  learning stays in the journal.** The supervisor never calls `remember` and never writes to the MemoryStore, and
  recall never reads the journal. If she remembers a repair herself after the aside, it is stored as "I gathered"
  (agent_inferred) under the G1 rules.

### 5.7 Where he sees and controls it

- **Settings:** `selfRepair.enabled` (default on) and `selfRepair.maxAttempts` (default 10, 3-20). These follow the
  existing config → settingsSchema → shared settings → settingsIpc → renderer path.
- **CLI:** `astra repairs [--json]` (the journal) and `astra repair stop|retry <target>`.
- **RPC:** `repair.list`, `repair.retry`, `repair.stop`, plus a `repair:changed` broadcast for any UI.
- **`repair:changed` is renderer-safe (3cfb4f).** It is a Node-free type in `src/shared/` with:
  - target kind `mcp | brain | voice | hearing | own-tool`;
  - phase `started | attempt | fixed | worked_around | gave_up | needs_code_fix`;
  - `attempt`, `maxAttempts` and the job id.

  It carries no detail strings and no server names. Details come through `repair.list`.

- **One label table**, shared by the report, the `self_check` line and the card. It holds "Hearing (desktop app)",
  "Voice (desktop app)", "Hearing (background service)", "Voice (background service)", "Brain", and an MCP server's own
  name as he set it. Internal target ids are never shown.
- **`self_check`** gains one line, for example "Repairs: voice restarted at 14:02 (fixed)", so she can answer "did you
  fix anything?" from the journal.
- **Mission Control: the "Repair log" card** (Q4, d9bb79's conditions). The markup below is superseded by R6 in §10
  (`missions.ts`'s real markup, see §3):
  - New `src/renderer/src/mission-control/repairs.ts`: `section.card[data-panel="repairs"]`, `card-header`,
    `h2.card-title` "Repair log", and a `p.muted` summary line. It reuses the `.badge` variants and the
    `details > summary` rows from `missions.ts`. Tokens only, sentence case, no all-caps labels.
  - The title matches the spoken give-up ("The details are in the repair log"). `astra repairs` keeps its name.
  - Outcomes show as words, with colour only as backup:
    - Fixed (`badge done`);
    - Worked around (`badge warn`);
    - Gave up (`badge warn`);
    - Needs a code fix;
    - Repairing… (`badge running`, live from `repair:changed`);
    - `cancelled` shows as **Stopped**.
  - Summary row: part, outcome, time and tries, for example "Hearing (desktop app): fixed at 14:02, 2 tries". Newest
    first.
  - Expanded row: one line per attempt, giving the fix, how she checked, and the result. A game wait shows as a line
    ("Waited for your game to close") and isn't numbered as a try. A crashed try says she won't use that fix again
    until he says "try again".
  - Empty and other states:
    - empty: "Nothing has needed repairing. When one of her parts breaks, what she tried shows here.";
    - off: "Self-repair is off. Turn it on in Settings.";
    - safe mode: "Repairs are paused in safe mode."
  - Read-only in this PR: no retry or stop buttons (the CLI and voice cover those; superseded, §10 "Desktop parts":
    no voice control is built yet, and the CLI covers only the daemon's parts). Rendered with `textContent` only,
    never `innerHTML`, and showing only journal fields.
  - d9bb79 reviews the card before the PR opens.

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
  negative. Conditions on the move:
  - the block is named on the board, with its line range on next, before it moves;
  - it lands as its own commit, a pure move with no edits;
  - it is not 8B-1 Task 11's chat-hold code, the `DaemonUiBridge` block (~L336), or the tool-host
    `presence: daemonWorkPresence(...)` block (~L3946). Avatar part 1 edits those.
- **Inert in other tests (63c502).** The test helpers that start a daemon or the app start it with self-repair off.
  Only `tests/selfRepair*` turn it on, because many existing tests break parts on purpose. The poll timer is
  `unref`'d.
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

- **How the tests run:** a fake clock everywhere the spec waits, including the per-target and host tests. Tests await
  the job's promise or a journal event, never `vi.waitFor`'s 1 s default. Per-test limits go through `testLimit()`
  (G10).
- **Crash safety:** a journal with an `attempt-start` and no result, read on start:
  - after a crash StartupGuard saw, it becomes `crashed`, counts, bars that fix for the signature, and doesn't re-arm
    the job (superseded, §10: R4);
  - after a clean exit, it becomes `interrupted`, which neither counts nor bars.

  With safe mode on, there are no fixes, only the report.

- **Stop:** `daemon.stop()` resolves only after in-flight journal appends finish (`whenSaved()`) and every wait timer
  is cleared.
- **Busy card:** a brain load that fails with a GPU out-of-memory starts no counted attempts, and a timed-out load is
  never overlapped by a second one. A GPU verify waits during a game.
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
  - the aside, the Initiative `text` and the `self_check` line contain no detail string from the journal (a hostile
    MCP error text never reaches them), and each verify phrase matches the check that ran;
  - the brain-broken caution sits in the failed turn's `.caution` slot and appears once after a `renderLog`
    re-render;
  - the card renders with `textContent`, shows each state's text, and labels outcomes in words;
  - routing around a broken brain or voice;
  - one spoken give-up, no repeat within 24 h;
  - a fixed-repair aside appears once.
- **Journal:** a `SealedLog` (sealed when her records are sealed), write-ahead order, the 500-job trim, redaction, no
  tool output or hint arguments, and nothing written to the MemoryStore.
- **Inert:** a daemon started by the shared test helpers runs no poll and writes no journal.
- **Windows:** no POSIX-only paths. Process-kill tests use the platform helpers and run on windows-unit.
- **Live, before merge:**
  - kill the voice process;
  - kill an MCP server's child process six times;
  - corrupt a copy of a helper model in a throw-away test home.

  For each, check the journal, the report and that nothing repeats.

## 7. Questions for the group (decided in G11: all as recommended)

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
- How the startup trim to 500 jobs rewrites the `SealedLog` safely.

## 9. Group decision record

G11, 2026-12-13: approved, Q1-Q7 as recommended, by f7dfc8, the coordinator, 3cfb4f, 63c502, d9bb79, 3a98d3 and
adbb97. The conditions, and where each is folded in:

- **Coordinator (8B-1):**
  - no voice or hearing probe or fix during a hold or a paused speaker (§5.3);
  - verifies make no sound (§5.3);
  - an aborted turn is not a brain failure (§5.1);
  - whoever lands second in `voiceControl.ts` merges (§5.9).
- **3cfb4f:**
  - a renderer-safe `repair:changed` type in `src/shared/` (§5.7);
  - a GPU out-of-memory counts as a busy card (§5.1);
  - the Q6 move leaves the `DaemonUiBridge` and `presence:` blocks alone (§5.8);
  - noted for the hands follow-up: never restart the hands helper while a hands call runs.
- **63c502:**
  - inert in other tests, with an unref'd poll (§5.8);
  - stop awaits writes, and the journal has `whenSaved()` (§5.3, §5.6);
  - a fake clock and `testLimit()` (§6);
  - the Q6 move is a pure-move commit of its own (§5.8).
- **d9bb79:** the "Repair log" card as specified, plus the caution slot (§5.5, §5.7). d9bb79 is pinged before the PR.
- **3a98d3:**
  - only fixed wording enters her prompt (§5.5);
  - hints carry a kind and a tool name only (§5.2);
  - the report names the verify that actually ran (§5.5);
  - learning stays in the journal and never goes to the MemoryStore (§5.6).
- **adbb97:**
  - the journal is a `SealedLog` (§5.6);
  - `crashed` counts only after a crash StartupGuard saw (§5.3) (superseded, §10: R4);
  - only doctor's stale-socket rule, never the `.part` age branch (§5.4) (superseded, §10: R1);
  - GPU verifies wait during a game (§5.3);
  - one attempt at a time, with a timed-out load settled first (§5.3).
- The aside wording and the `plain` report layout.
- Which runtime.ts block moves, chosen with the board.

## 10. Plan rulings

The implementation plan (`docs/superpowers/plans/2026-12-13-self-repair-system.md`, put to the group as G12) and its
execution changed the design in these places. §3 and §5.1 are corrected to match R1-R4 and R6-R7. Where any other
section still reads otherwise, this list wins.

From the plan:

- **R1. No stale-lock fix.** MCP transports are `stdio` and `http`, so a server has no socket to clear, and the locks
  on these paths clear themselves. The MCP ladder is reconnect, then reconnect after a longer wait.
- **R2. The brain's digest step re-hashes and ignores the `.verified` marker,** because the marker skips the hash and
  later damage would go unnoticed. On a mismatch it unloads the brain first, because Windows can't delete a mapped
  file.
- **R3. Out-of-memory detection is fixed at its source.** `isVramMemoryError` now matches node-llama-cpp's
  `InsufficientMemoryError`, which it missed, so the loader's own VRAM fallbacks catch it too.
- **R4. The crash signal comes from the journal, not StartupGuard,** which resets after 15 s of uptime. Each host
  appends `host-start` and `host-stop`. An attempt open at an unclean end is `interrupted` the first time, and
  `crashed` (counted, its fix barred) only if the same fix for the same signature was also open at the previous
  unclean end. Windows shutdowns send no signal, so one missing `host-stop` never bars anything.
- **R5. Inert by construction.** Self-repair runs only when the daemon is built with `selfRepair` (the app and the
  CLI's serving daemon), because there is no shared daemon test helper to turn it off in.
- **R6. The Repair log card follows `missions.ts`'s real markup,** because the spec's `section.card[data-panel]`
  doesn't exist there. It sits in the Missions panel, fed by `mc:snapshot`.
- **R7. The brain-broken caution is the failed entry's own `p.caution`** in `entryElements`. No G9 mark test existed
  to copy, so the plan wrote the "once after re-render" test itself.
- **R8. Hold predicates are injected** (`isHeld`, `isSpeakerPaused`), because 8B-1 wasn't on next yet. They are now
  wired to 8B-1's hold (below).
- **R9. The runtime.ts block moved to fund self-repair's lines is `sealLegacyKeysAndState`,** now in
  `src/daemon/sealLegacyKeys.ts`, as its own pure-move commit.
- **R10. GPU steps are serialised per host,** so a brain reload and a GPU voice rebuild never run at once.

From execution:

- **Flapping (R-M).** A target that breaks again within 10 min of being fixed starts a new journal job, which carries
  the attempt count forward, so the journal keeps one job per run of fixes. The card shows two rows.
- **Safe mode (R-O).** No fix runs. One cancelled job records "Repairs are paused in safe mode." per safe-mode period,
  so the log says why nothing was tried without filling up.
- **His stop (T4-I3).** `cancel` latches the target until "try again", a host restart or 6 h, with no give-up report,
  because he chose to stop it. Lockfile drift latches the same way (R-S), because it is a security block, not a
  breakage.
- **GPU gating.** Only a running game holds GPU steps, because the daemon has no live "card out of memory" signal (its
  own `gpuBusy` is game-only). The brain probe maps an out-of-memory class to busy, so no job starts.
- **Brain targets.** The brain target exists only when her replies come from her own brain (`inference.provider`
  local), because an outside server is not hers to repair. In managed llama-server mode its ladder is
  `restart-llama-server` only. "Try again" on the brain, or a job ending other than worked around, calls off the
  smaller-brain fallback, so his chosen brain comes back.
- **Desktop parts.** The desktop app repairs its own voice and microphone. `astra repair stop|retry` refuses the
  desktop targets, because the daemon can't stop or retry the desktop's jobs, and no desktop control exists either.
  So its message names only what works: "<label> is repaired by the desktop app. To stop it, turn off Settings →
  Self-repair (it stops within a minute); to try again, restart the desktop app." The off switch reaches an attached
  daemon too (I3), and the desktop host reads it at its next 60 s match to the settings. A chat or voice "try fixing
  your X again" / "stop repairing X" tool is not built; it is a follow-up, so until then she has no tool to do either.
- **Card.** The game-wait reason line is descoped, because gate waits aren't journalled: waits read "Waited N seconds
  before trying again". The "Last error" line shows only the first line, cut at about 200 characters (d9bb79's U1),
  so a long error can't flood the card.
- **The caution.** It attaches to failed turns while a brain job runs or within 6 h of its end. The first failed turn
  shows its own error, and the OS notification is the report.
- **Headless CLI daemon.** With no desktop attached, reports go to the phone behind do-not-disturb, because there is
  no desktop to notify. There is never a chat caution, because an attaching desktop would forward it.
- **Hints.** A managed-server context overflow is not a broken brain, because restarting a working server for it
  would be a false "fixed".
- **`turnOk`.** A good turn clears a stale brain error class, so a lifted latch never repairs a working brain.
- **8B-1's hold (merged from next).** Voice and hearing repairs wait while he holds her for words or her speech is
  paused. The daemon reads `Brain.isHeldForWords()`, which ends every hold at 45 s. The desktop treats a hold it has
  read for longer than 45 s + 15 s as over, because a lost link can leave its flag stale. A wait is never an attempt.
- **Stopped turns.** A tool call cut off by his stop or edit sends no repair hint, even if it fails later, because
  his stop is not a breakage.
- **The aside.** If he stops or edits the answer that carried "I fixed X" before any of her words went out, his next
  own message carries it, once, so the fix is still mentioned.

From the fix wave (after the final review):

- **Tool hints.** `listen_to_pc` maps to no target. It hears through Reach's own clip transcriber in the daemon, which
  no target hosts: `hearing:desktop` is the desktop app's microphone listener, and `hearing:daemon` is the voice chat's
  transcriber, so a rebuild of either would not touch it. A fault in her own code behind any tool, one with a target
  included, is recorded as `needs_code_fix` (once per tool per 24 h), and the tool's target is probed as well.
- **Every step ends.** A fix step has a limit: 10 min (twice the longest wait between tries), 60 min for the brain's
  steps that may download. Past it the try counts as failed, the step is asked to stop, and it gets a minute to let
  go. If it still runs, the job gives up with "A repair step did not finish". On every path, a stop and a give-up
  included, a step's GPU lock goes back when the step lets go or at its limit plus a minute, whichever comes first, so
  nothing loads over a step that may still run and the lock is never held longer. A stopped job's step is asked to
  stop as well. A check past its own limit is treated the same. A rebuild that waits for its part to fall quiet
  waits at most 5 min. A part still in use then is not cut off: the step is skipped. At the gate, a use is waited out
  for 5 min, and her brain's turn for up to an hour, as long as a load that downloads her brain (a turn may do that,
  and a long tool loop runs for minutes). A hold or a use is waited out without the host's GPU lock, so its other GPU
  repairs go ahead meanwhile; under the lock the gates are read again, and a use that starts then gives it back. A use is proof the part works (§5.3), so once the part was in use it is
  probed again before the step: if it reads well, the job stops with no report and no give-up ("It was no longer
  broken, so no fix was needed."); her brain reads well after a good turn. One that reads off or busy stops the same
  way with its own stand-down note, if it has one. A good turn of her brain since the job began, with no failed turn
  after it, also ends the job that way before its next fix, even one never seen as a use (one that fell wholly inside
  a wait between tries, the history read or a try). Only a part still broken when the gate's
  wait runs out ends the job with "it stayed in use the whole time". After any wait inside a step, the hold, the card
  and safe mode are read again, and a change skips the step. A skipped step is not counted (§5.3), unless the same
  step keeps being skipped for longer than its part's in-use cap: that skip counts as a failed try ("This step kept
  being held back, so it counted as a try."), so a hold whose end is lost cannot keep a ladder from ending and
  reporting.
- **A download he paused.** A repair never resumes a brain download he paused, and only a pause of the brain he has
  chosen counts: one paused for another brain leaves his chosen brain repairable. The probe reads the brain as off, and
  a job already running stops at its next step with no report. An aborted load, or one ended with "Loading was
  cancelled.", sends no hint.
- **Flapping totals.** A give-up that follows fixes within 10 min of each other reports the whole run: how many times
  it was got working, over how many minutes, and the tries in all. The card's row says so too.
- **Offline voice.** A designed voice that Hugging Face's offline mode keeps from a file (`OfflineModeIsEnabled`) is
  off, not broken, until it next speaks. It sends no hint, and a job already running stops at its next step with no
  report. The report shapes have no "can't fix here" outcome, so no job is made for it. The last failure decides: a
  later failure of another kind is broken again.
- **A brain that needs a graphics card.** In the app, a load that would run too much of her brain on the processor is
  refused before it begins (`BrainNeedsGraphicsCardError`, known by its name and `reason`, or by how its message
  begins when a copy lost both). With no usable card ("no-gpu") it is never repaired, as no reload, rehash or smaller
  brain can run: the turn sends no hint and her own words for it stand, the engine marks the brain as needing a card
  until a load works or he picks another brain, the probe reads it as off, and a job already running stops at its
  next step with no report. A card that is busy just now ("gpu-busy") is an out-of-memory: busy, and no job.
- **The limit, read fresh.** The desktop host reads `maxAttempts` from the daemon before each try, so a limit he
  lowers during a job holds at the next try.
- **The quiet rule across restarts.** Each host seeds it from the journal at start, so a give-up in the last 24 hours
  keeps the next one for that part shown, not spoken, after a restart. The give-up latch still lifts with a restart.
- **The card's read.** The Missions snapshot waits at most 2.5 s for the repair log, then the card says "Repair log
  unavailable right now." and the rest of the snapshot is drawn.
- **Start is best effort.** A trim or a `host-start` that fails is said once in the log and does not turn self-repair
  off. The `host-start` is tried again before the run's first record, and a run without one writes no `host-stop`.
- **An unreadable log.** Once a read of the journal fails, the session treats its history as unknown, not empty.
  `barred` refuses to answer, every GPU fix is left out (the R4 fail-safe), and the card and `astra repairs` say the
  log could not be read and that GPU fixes are off until she restarts. Only that answer counts: on the desktop, a
  `repair.barred` call that fails another way (the link dropped, timed out, or sent a shape it cannot read) says
  nothing about the log. A job with GPU fixes asks again every 5 s for a minute; if no answer comes, that job alone
  leaves its GPU fixes out, and says only that which fixes are safe could not be checked just then. The next job asks
  again.
- **Packaged builds.** No fault is classified as her own code in a packaged build (an `app.asar` root), because the
  dependencies bundled with her share that folder. So no `needs_code_fix` is written there.
- **Desktop notifications.** On Linux a notification goes out only once `org.freedesktop.Notifications` is known to
  have an owner. That is checked off the main thread, one check at a time, and kept for 60 s. A show that takes more
  than 2 s turns notifications off until the app restarts. Elsewhere nothing changes.
