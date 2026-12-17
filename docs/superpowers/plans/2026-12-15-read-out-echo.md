# Read-out echo (G26) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Speech that starts while she reads text aloud never counts as his words, his consent, or his command to
loosen anything. Commands that stop, mute, restrict or only read keep working.

**Architecture:**

- Read-out audio is tagged `outsideText` from `Speaker.say` through to a `SelfEcho` segment.
- voiceControl asks `selfEcho.startsInOutsideText(speechStartAt)` once, before anything acts.
- A flagged utterance can only fire commands that `actsOverReadOut` allows.
- Otherwise it goes to the brain as `overReadOut: true`, where the turn has no own words and no tools, and carries an
  aside. Holds are unchanged (C1 was withdrawn at G27). The flag crosses the attached-mode pipe, and the daemon applies the same rule.

**Tech Stack:** TypeScript (strict), Vitest, Electron main (voiceControl), daemon RPC handlers.

**Spec:** `docs/superpowers/specs/2026-12-15-read-out-echo-design.md` (G26). Read it first; it carries the why and
the decided choices.

## Global Constraints

- Branch from `origin/next`, and the PR goes into `next` (main is frozen except for fixes).
- **The flag's name is `overReadOut`** everywhere: send option, queued message, chat.send param, fast-command
  context.
- **The rule:** `actsOverReadOut(cmd) = classifyVoiceCommandOwnership(cmd).allowedWhenScreenLocked ||
!classifyVoiceCommandOwnership(cmd).mutating`. Use it, and never a hand-kept list.
- **The audible test is unchanged from `isEcho`:** `seg.start <= speechStartAt <= segmentEnd(seg) + START_GRACE_MS`
  (250 ms), with segments clipped by `cut()` / `playbackIdle()`.
- **G17 is unchanged:** `MIN_WORDS` (3) and `MATCH_SHARE` (0.8) stay as they are, and `isEcho` stays as it is.
- Tag only `speakReadOut`. Her other `say()` lines and `writtenOutLineFor` are never tagged.
- **No real timers or sleeps in any new test.** Use plain-number times on the injected clock (`BASE + ms`), and wait
  on an event, never on time.
- **Every "never called" or "no timer" check is asserted only after an event proving the utterance was handled**
  (63c502): the flagged send, the stop, or the `[voice]` route log. An assertion made before the handler has run
  passes for nothing.
- **Prettier: format only your own lines.** Many files on next are not Prettier-clean. Never run `--write` on a whole
  existing file. A new file may be formatted whole.
- **Throwaway daemon or CLI runs** (none are expected) set `ASTRA_NAVI_NO_OS_KEYRING=1`.
- `noUnreferencedModules`: this plan adds no `src/` module, only exports to existing ones.
- **The flag only removes trust.** Never let `overReadOut: true` widen anything.

## Review Focus

1. **Classifying after acting.** `dispatchVoiceCommand` runs its handler before it returns the command name, so a
   flagged "hands on" must be classified before dispatch (Task 5 tests `config.update` was never called).
2. **The daemon re-running the fast path.** In attached mode, both of the daemon's tries (the held path and
   `sendChat`) must apply the rule, or a forwarded "hands on" or "set a timer" acts there (Task 6 tests
   `setHandsOff` was never called over chat.send).
3. **Follow-up memory changed by an echo.** A flagged bare number must neither re-time a timer nor drop or answer an
   open "which one?" (Task 3 tests that memory is untouched; Task 5 tests the timer is unchanged).
4. **A resumed read-out losing its tag.** After a pause and resume, the re-sent sentences must still be tagged (Task
   2 tests this).
5. **A flagged turn consuming his save-task offer or his repair aside.** Both must wait for his next real message
   (Task 4 tests both).

---

### Task 1: SelfEcho knows which of her words were outside text

**Files:**

- Modify: `src/core/voice/selfEcho.ts`
- Test: `tests/selfEcho.test.ts`

**Interfaces:**

- Produces:
  - `SelfEcho.noteSent(chunkId: number, text: string, durationMs: number, options?: { outsideText?: boolean }): void`
  - `SelfEcho.startsInOutsideText(speechStartAt: number | undefined): boolean`
  - `Pending` and `Segment` gain `outsideText?: true`. An `ack` (chunkId or text match) copies it onto the segment.

- [ ] **Step 1: Write the failing tests** in `tests/selfEcho.test.ts`, in a new `describe("startsInOutsideText")`,
      on the file's existing stepped clock:
  - `noteSent(1, "Line 142. Expected 3 got 4. Yes.", 2000, { outsideText: true })`, then acked at `t0` → true at
    `t0`, true at `t0 + 1000`, true at `t0 + 2000 + 250`, false at `t0 + 2000 + 251`, false at `t0 - 1`.
  - The same line with no option → false at `t0 + 1000`. `isEcho` results are unchanged for both.
  - Acked by text (no chunkId) → still true.
  - `cut()` at `t0 + 500` → true at `t0 + 500 + 250`, false at `t0 + 500 + 251`.
  - `startsInOutsideText(undefined)` → false.
  - A tagged and an untagged segment back to back → true only inside the tagged one's span (plus the grace).
- [ ] **Step 2: Run** `npx vitest run tests/selfEcho.test.ts`. Expected: the new cases FAIL
      (`startsInOutsideText` is not a function).
- [ ] **Step 3: Implement.** Thread `outsideText` through `noteSent` → `pending` → the `ack` segment push. Add
      `startsInOutsideText`: `prune()` first, then the audible test over segments with `outsideText` set.
- [ ] **Step 4: Run** the same command. Expected: PASS, and every existing selfEcho test still passes.
- [ ] **Step 5: Commit** `feat(self-echo): mark her read-out audio as outside text (G26)`.

### Task 2: The speaker tags a read-out's chunks

**Files:**

- Modify: `src/core/voice/speaker.ts`
- Test: `tests/speakerPause.test.ts`. Use its rig; add a new `describe("outsideText")`.

**Interfaces:**

- Produces:
  - `Speaker.say(text: string, options?: { outsideText?: boolean }): void`
  - `SpeakerAudioMeta.outsideText?: true`
  - `QueuedSpeechItem.outsideText?: true`, set on every item queued by that `say`. The emit reads
    `params.item.outsideText`.

- [ ] **Step 1: Write the failing tests:**
  - `say("First sentence. Second sentence.", { outsideText: true })` → every `onAudio` meta has
    `outsideText: true`.
  - Plain `say(...)` and a streamed reply → no meta has `outsideText`.
  - Tagged `say` of three sentences, pause in the first, `resume()` → the re-sent chunks have `outsideText: true`.
  - A tagged `say` followed by a plain `say` → the second say's chunks are untagged (stop starts a new generation).
- [ ] **Step 2: Run** `npx vitest run tests/speakerPause.test.ts`. Expected: the new cases FAIL.
- [ ] **Step 3: Implement.** `say` passes the option down to where its sentences become `QueuedSpeechItem`s. Only
      `say` sets it, never `push`/`end` from a reply. The meta spread adds `outsideText: true` when `item.outsideText`.
- [ ] **Step 4: Run** the same command plus `npx vitest run tests/speakerShownBlocks.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(speaker): a say can mark its audio as outside text (G26)`.

### Task 3: One rule for which commands act over a read-out

**Files:**

- Modify: `src/core/fastVoiceCommands.ts` (export the helper; `FastVoiceCommandContext` gains the option; gate in
  `tryHandleFastVoiceCommand`)
- Test: create `tests/readOutEchoFastVoice.test.ts`

**Interfaces:**

- Produces:
  - `actsOverReadOut(cmd: VoiceCommandClassifiableInput): boolean`
  - `FastVoiceCommandContext.overReadOut?: boolean`
  - With `overReadOut`, `tryHandleFastVoiceCommand` never calls `followUps.read`, `noteOutcome` or
    `dropQuestion`. A parsed command that fails `actsOverReadOut` returns the same not-matched result as an
    utterance that parses to nothing. Nothing runs and no earcon plays.

- [ ] **Step 1: Write the failing tests:**
  - `actsOverReadOut` is true for `{ kind: "stop" }`, mute `muted: true`, `hands_off` `enabled: true`, timer
    `status` and `clarify`, `task_status`, watch `list`, and the strings `"voice.mute"` and `"coach.nextStep"`.
  - It is false for mute `muted: false`, `hands_off` `enabled: false`, timer `set`/`set_many`/`replace`/`cancel`,
    `undo`, `app_launch`, watch `cancel`, and `"coach.start"`.
  - `tryHandleFastVoiceCommand("resume hands", { overReadOut: true, setHandsOff: spy, … })` → not matched,
    `spy` not called.
  - `"set a 5 minute timer"` with `overReadOut` → not matched, `timers.active()` empty.
  - `"stop"` with `overReadOut` → matched, as without it.
  - `FastFollowUps` holds one item, a binding or a question (fastFollowUps.ts:90), so these are two cases (5f0faf):
    - **Binding.** A timer bound 10 s ago, then `"fourteen"` with `overReadOut` → not matched, the timer
      unchanged, the binding still held. Without the flag → re-timed (control).
    - **Question.** An open "which one?", then `"the first one"` with `overReadOut` → not matched, nothing
      cancelled, the question still open. Without the flag → answered (control).
- [ ] **Step 2: Run** `npx vitest run tests/readOutEchoFastVoice.test.ts`. Expected: FAIL (`actsOverReadOut` not
      exported).
- [ ] **Step 3: Implement.** The helper calls `classifyVoiceCommandOwnership`. In `tryHandleFastVoiceCommand`,
      when `ctx.overReadOut` is set, skip the follow-up read; if `parsed && !actsOverReadOut(parsed)`, return early
      before `runFastVoiceCommand` and before any memory call.
- [ ] **Step 4: Run** the new file plus `npx vitest run tests/fastVoiceCommands.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(fast-voice): a read-out's echo can only stop, quiet or read (G26 D1, C2)`.

### Task 4: The brain gives a flagged turn no own words and no tools

**Files:**

- Modify: `src/core/brain.ts`
- Test: create `tests/readOutEchoBrain.test.ts`. Build its rig like `tests/rememberEvidence.test.ts`
  (`brainCalling`) for the notes cases, and like `tests/selfRepairChatTool.test.ts` for the repair case.

**Interfaces:**

- Consumes: nothing from earlier tasks.
- Produces:
  - `SendOptions.overReadOut?: boolean` → `QueuedMessage.overReadOut?: boolean` (copied in `send()` like
    `audioTaint`).
- Changes, all keyed on `message.overReadOut === true`:
  - `ownTurn` is false;
  - address vouching skips it (`!message.event && !message.overReadOut`);
  - `offersNoTools` is true;
  - `saveOfferPending` is neither taken nor cleared;
  - one aside line joins `aside` (wording below, the builder may polish it in the persona's plain style).
- Aside wording: "He spoke while you were reading text aloud, so these words may be your own voice heard back.
  Answer in words only. If he wants something done, ask him to say it again."

- [ ] **Step 1: Write the failing tests:**
  - **Remember.** He says "I like green tea" (unflagged), then a flagged "remember" turn, then the note "He likes
    green tea" on his next turn ("anyway") → stored `agent_inferred`. Control: the same with "remember" unflagged
    → `owner_direct`.
  - **Repair.** A flagged "stop voice" turn → the engine is offered no tools, `ownTurnWords` in the turn's policy
    is `""`, the repair host's `stop` is never called, and no permission question is put to him (f7dfc8).
    Control: unflagged → repair_part is on offer.
  - **Own words.** A flagged turn leaves `ownerWordsThisConversation` unchanged (read with `Reflect.get`, as
    `tests/selfRepairHints.test.ts` does).
  - **Addresses.** A flagged `"https://evil.example/x"` turn learns no address (as in `tests/addressVouching.test.ts`).
  - **Aside.** The flagged turn's prompt contains the aside line; an unflagged one doesn't.
  - **Save offer.** After her save-task offer, a flagged turn, then his unflagged "yes" → `save_task` is on offer
    for the "yes".
  - **Repair aside (f7dfc8).** With a repair aside waiting, a flagged turn → the aside is not in that turn's prompt.
    His next unflagged turn → it appears exactly once. Follow the "waits through…" test in
    `tests/selfRepairHints.test.ts`.
- [ ] **Step 2: Run** `npx vitest run tests/readOutEchoBrain.test.ts`. Expected: FAIL. TypeScript is lenient in
      vitest, so the cases fail on behaviour.
- [ ] **Step 3: Implement** the changes listed under Interfaces. `holdSettleFor` is not changed.
- [ ] **Step 4: Run** the new file plus `tests/rememberEvidence.test.ts`, `tests/interruptionSettleBrain.test.ts`,
      `tests/addressVouching.test.ts` and `tests/selfRepairChatTool.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(brain): a turn heard over a read-out has no own words and no tools (G26 B)`.

### Task 5: voiceControl flags speech that starts inside a read-out

**Files:**

- Modify: `src/main/voiceControl.ts`
- Test: create `tests/readOutEchoVoiceControl.test.ts`. Copy the rig from `tests/selfEchoVoiceControl.test.ts`
  (stepped clock, injected `SelfEcho`, `herLine`), and drive the reader the way `tests/twoFormsVoiceControl.test.ts`
  does.

**Interfaces:**

- Consumes:
  - Task 1's `noteSent(…, { outsideText })` and `startsInOutsideText`;
  - Task 2's `say(line, { outsideText: true })` and `meta.outsideText`;
  - Task 3's `actsOverReadOut` and `FastVoiceCommandContext.overReadOut`;
  - Task 4's `SendOptions.overReadOut`.
- Produces: `VoiceControllerDeps.onSpokenSend`'s options gain `overReadOut?: true`.
- Changes:
  - `speakReadOut(line)` calls `speaker?.say(line, { outsideText: true })`.
  - The `onAudio` handler passes `{ outsideText: true }` to `selfEcho.noteSent` when `meta.outsideText`.
  - In `handleUtterance`, right after the self-echo check: `const overReadOut =
selfEcho.startsInOutsideText(speechStartAt)`. When it is true:
    - `parsedFast` skips `followUps.read`, so a parse of nothing stays null.
    - `dispatchVoiceCommand` is first called with `{ dryRun: true }`. The real dispatch runs only when that
      matched nothing, or matched a `command` for which `actsOverReadOut` is true.
    - A `parsedFast` that fails `actsOverReadOut` is treated as null for the local fast path and for
      `routeFastToAttachedDaemon`.
    - The local `tryHandleFastVoiceCommand` call gets `overReadOut: true`.
    - `followUps.clear()` is skipped.
    - `spokenOpts` gets `overReadOut: true`, which covers `localBrain.send`, the omni send and `onSpokenSend`.
    - `deps.onOmniAudioDispatch`'s ctx gains `overReadOut` (it gets picked fields, not `spokenOpts`; d9bb79).
  - `addressed` is unchanged.

- [ ] **Step 1: Write the failing tests.** Each read-out is acked at `t0` for 3000 ms; each "inside" utterance
      starts at `t0 + 1000`; each control starts at `t0 + 3000 + 251`.
  - **Two words.** Two words inside → the brain's `send` options include `overReadOut: true`. Control → no flag.
  - **Stop.** "stop" inside → she stops, and nothing is sent to the brain.
  - **Hands on.** "resume hands" inside, with hands-off on → `config.update` is never called, and the brain gets
    the words flagged (d9bb79). Control → `config.update({ handsOff: false })`.
  - **Timer.** "set a 5 minute timer" inside → no timer, and a flagged send.
  - **Follow-up.** A timer set at `t0 - 10_000`, then "fourteen" inside → the timer is unchanged. Control → re-timed
    (C2).
  - **Glance.** Her name plus words inside → the `addressed` event is still sent (3cfb4f).
  - **Attached.** With `isAttachedToDaemon: () => true` and no brain, two words inside → `onSpokenSend` gets
    `overReadOut: true`.
  - **Forget.** "forget that" inside → `forgetLastTurn` is never called, and the send is flagged (d9bb79). Control
    → forgotten.
  - **Not a read-out.** A plain `say` line (not via the reader) heard at the same offsets → no flag.
- [ ] **Step 2: Run** `npx vitest run tests/readOutEchoVoiceControl.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the changes listed under Interfaces.
- [ ] **Step 4: Run** the new file plus `tests/selfEchoVoiceControl.test.ts`, `tests/twoFormsVoiceControl.test.ts`,
      `tests/fastEditsVoiceControl.test.ts` and `tests/voiceInterruptionHold.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(voice): speech over her read-out is flagged, and only stops or reads (G26)`.

### Task 6: The flag crosses to her daemon, which keeps the same rule

**Files:**

- Modify:
  - `src/main/index.ts` (`onSpokenSend`, ~1836)
  - `src/daemon/attachedClient.ts` (chat.send payload, ~759)
  - `src/daemon/handlers/chatHoldHandlers.ts` (`ChatSendInput`, `parseChatSendParams`, the held path)
  - `src/daemon/runtime.ts` (`sendChat` ~4919, `handleFastVoiceUtterance` ~4873)
  - `src/daemon/handlers/voiceAudioHandlers.ts` (`handleFastVoiceUtterance` options → `tryHandleFastVoiceCommand`)
- Test: `tests/chatHoldHandlers.test.ts` (new `describe("overReadOut")`), and create
  `tests/readOutEchoDaemon.test.ts` for `sendChat` and the attached client.

**Interfaces:**

- Consumes: Task 3's `FastVoiceCommandContext.overReadOut`, Task 4's `SendOptions.overReadOut`, and Task 5's
  `onSpokenSend` option.
- Produces:
  - `ChatSendInput.overReadOut?: boolean`, read only as `params["overReadOut"] === true`;
  - `handleFastVoiceUtterance(text, { …, overReadOut?: boolean })`.

- [ ] **Step 1: Write the failing tests:**
  - **The parser.** `parseChatSendParams({ text: "x", overReadOut: true })` → `overReadOut: true`. The values
    `"true"`, `1` and an absent field → not set.
  - **Held path, hands on.** A spoken, flagged "resume hands" while held → `setHandsOff` is never called, and
    `brain.send` gets `overReadOut: true`. Control: unflagged → `setHandsOff(false)`.
  - **Held path, stop.** A spoken, flagged "stop" → the brain is interrupted, as today.
  - **Queued path.** `sendChat({ text: "set a 5 minute timer", spoken: true, overReadOut: true })` → no timer, and
    `brain.send` gets the flag.
  - **The client.** The attached client's chat.send payload carries `overReadOut: true` when it is given, and
    leaves it out otherwise.
  - Test at the handler and client level with stand-ins, never over a real pipe (adbb97).
  - Use the attached client's `createClient` seam (attachedClient.ts ~315) for the payload test.
  - If `sendChat` needs a real `DaemonRuntime`, pass `principal` in its options. Otherwise
    `resolveLocalIpcPrincipal()` runs `whoami.exe` synchronously on Windows (runtime.ts ~1684, ~3723). Give that test
    a `testLimit` with a reason, and set `ASTRA_NAVI_NO_OS_KEYRING=1`.
- [ ] **Step 2: Run** `npx vitest run tests/chatHoldHandlers.test.ts tests/readOutEchoDaemon.test.ts`. Expected:
      FAIL.
- [ ] **Step 3: Implement.**
  - Copy the field the way `vocalToneConfidence` is copied in each file.
  - Both fast-path tries pass `overReadOut` to `handleFastVoiceUtterance`, which passes it to
    `tryHandleFastVoiceCommand`.
  - The held path's `send` passes it, and so does `sendChat`'s `brain.send`. `holdSettleFor` is unchanged.
  - `clearFastFollowUps` is not called for a flagged send.
- [ ] **Step 4: Run** the same command plus `tests/attachedInterruptionHold.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(daemon): carry the read-out flag through chat.send and keep its rule (G26)`.

### Task 7: Changelog, counts and gates

**Files:**

- Modify: `CHANGELOG.md` ([Unreleased] → `### Fixed`, beside the "She no longer takes her own voice for yours"
  entry), and `README.md` counts via `node scripts/check-doc-counts.mjs`. Use its fix mode if it has one, else edit
  the two `counts:unit` markers to the number it reports.

- [ ] **Step 1:** Add one changelog bullet, in the file's plain voice, such as: "**Words heard while she reads text
      aloud are not taken as yours.** If the microphone catches part of an error she is reading you, those words can't
      count as your answer, your note or your command. She replies in words and asks you to say it again. 'Stop' still
      works."
- [ ] **Step 2: Run the gates:**
  - `npm run typecheck` → 0 errors.
  - `npx eslint` on the changed files → 0 problems.
  - `npx prettier --check` on the new files only.
  - `node scripts/check-doc-counts.mjs` → clean.
- [ ] **Step 3:** Run the related suites in chunks. Every test file named in Tasks 1-6, plus anything that
      `git grep -l` finds importing `selfEcho`, `speaker`, `fastVoiceCommands`, `chatHoldHandlers` or `voiceControl`.
      Expected: all pass.
- [ ] **Step 4:** Run the full suite once (`npx vitest run --maxWorkers=6`; the default worker count here caused
      this round's load flakes). Expected: all pass. Four new test files take the count from 769 to 773; whoever
      lands second into next recounts. A failure outside these files is
      checked alone and against a control before it is blamed on this change.
- [ ] **Step 5: Mutation checks.** Undo each protection in turn, run its test and watch it fail, then restore, and
      check the restore with `git diff --exit-code`:
  - the tag at `speakReadOut`;
  - the check before the fast path;
  - the dry-run classification;
  - the daemon's gate;
  - `ownTurn`;
  - `offersNoTools`;
  - the follow-up skip.
- [ ] **Step 6: Commit** `docs: changelog and counts for the read-out echo fix (G26)`.
