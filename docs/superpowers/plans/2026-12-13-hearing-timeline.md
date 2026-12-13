# When did he hear her (phase 7a) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A timing-only record for each spoken desktop turn of when he heard her, shown in Turn X-Ray.

**Architecture:** A pure recorder lives in the desktop app's main process, fed by:
- the listener's end-of-speech stamp;
- voiceControl's turn, cue and interruption points;
- the renderer's playback acks (with a new `phase`) and a new "stopped" ack;
- the embedded trace hand-off, for the first tool result.

Turn X-Ray reads the recorder instead of the daemon's fast-command telemetry.

**Tech Stack:** Electron (main, preload, renderer), strict TypeScript on Node 24 type stripping (`erasableSyntaxOnly`), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-hearing-timeline-design.md`, approved by group decision G2 (board rule 7).

## Global Constraints

- **Text:** none in the record. No words of his or hers, tool names, inputs or titles; only numbers, `route`, `base`, `heardFrom` and `waitedOnHim`.
- **Storage:** memory only. At most 50 turns, nothing persisted, nothing in the support bundle.
- **Clock:** `Date.now()` epoch ms is the cross-process base. The record stores whole ms after its base.
- **Tests:** no wall-clock speed bounds. Inject the clock, and test the 10 s silence window and the 2-minute idle close by moving it (adbb97, G2).
- **Line budgets:** `src/daemon/runtime.ts` gets **0** lines. `src/core/brain.ts` gets one field, in the `traced:` callback only (~L4702-4713).
- **Shapes:** `VoiceEvent` and `sendVoice` are unchanged, and so are voiceControl's `[Interrupted mid-sentence … user heard: "…"]` prefix and the `<pointed_element …>` wrappers (3a98d3 parses them). Don't insert beside the avatar's Task 8 additions: the `stage:*` handlers in desktopIpc, `onWorkPresence`/`report*` in preload and AichanBridge, and `onWorkTarget`, "ui.workTarget", the turn-end calls and `syncWindowPerching` in `main/index.ts`.
- **UI:** use the `theme.css` tokens `--holo`, `--hull` and `--font-code` (for numbers), and no all-caps labels.
- **Formatting:** Prettier on our own lines only, never a whole-file `--write` on a file that was unformatted on `next`.
- **New modules:** must be reachable from a production entrypoint (`tests/noUnreferencedModules.test.ts`).
- **README:** every task that adds a test file regenerates the counts in its own commit with `node scripts/check-doc-counts.mjs --write` (pre-flight ruling P2). Only `noUnreferencedModules` may be red between tasks, until Task 5 wires the module in.

## Review Focus

1. **A late "stopped" ack** arriving after his next utterance began must still pair with the previous turn's interruption, within 10 s. It must never create an interruption on the new turn.
2. **Leftover audio:** an ack for the previous turn's audio (scheduled before the new turn's `transcript`) must not mark the new turn's `answerScheduled` or `answerStarted`.
3. **A typed turn after a spoken one:** Turn X-Ray must label the latest typed turn's number as text ("first words on screen after …"). It must not show the previous spoken turn's number as if it were the latest.
4. **Attached mode** (no daemon in main): "heard her after" still works, and `firstResult` shows "—" without throwing.
5. **Clock skew** (a mark earlier than the base): ignored, and never stored as a negative offset.

---

### Task 1: The record and the recorder

**Files:**
- Create: `src/shared/hearingTimeline.ts` (types and the pure `heardAfter()` helper; Node-free)
- Create: `src/main/hearingTimeline.ts` (`createHearingTimeline`)
- Test: `tests/hearingTimeline.test.ts`

**Interfaces:**
- Produces, in `src/shared/hearingTimeline.ts`:
  - `HearingMoment = "transcript" | "firstCue" | "answerScheduled" | "answerStarted" | "firstResult"`
  - `HearingInterruption { atMs: number; silentAfterMs?: number }`
  - `HearingTurn { seq; route: "voice" | "fast"; base: "speech-end" | "transcript"; startedAt; marks: Partial<Record<HearingMoment, number>>; interruptions; heardAfterMs?; heardFrom?: "answerStarted" | "answerScheduled" | "firstCue"; waitedOnHim?: boolean }`
  - `heardAfter(marks): { ms: number; from: … } | undefined`
- Produces, in `src/main/hearingTimeline.ts`:
  - `export interface HearingTimeline { begin(o: { speechEndAt?: number }): void; setRoute(r: "fast"): void; mark(m: Exclude<HearingMoment, "firstResult">, at: number): void; interrupted(at: number): void; silent(at: number): void; waited(): void; attachTrace(t: HearingTraceInput): void; latest(): HearingTurn | undefined; recent(n: number): HearingTurn[]; transcriptAt(): number | undefined }`
  - `export function createHearingTimeline(o?: { now?: () => number; capacity?: number }): HearingTimeline`
  - The values: capacity 50, idle close 120_000 ms, silence window 10_000 ms.
  - `export interface HearingTraceInput { at: string; spoken: boolean; away?: boolean; calls: readonly { outcome: string; asked: boolean; endedAt?: number }[] }`. This is structural, so Task 1 doesn't depend on Task 2's field, and a `TurnTrace` fits it once Task 2 lands. Only `spoken && !away` traces are joined, so a typed turn or a phone turn is never joined to a spoken record (pre-flight ruling P1).

- [ ] **Step 1: Write the failing tests** in `tests/hearingTimeline.test.ts`, with an injected `now`:
  - `"marks are ms after the end of his speech, and the first value wins"`:
    - begin at 1000 with `speechEndAt` 1000;
    - mark transcript at 1400, then again at 1500;
    - expect `latest().marks.transcript === 400` and `base === "speech-end"`.
  - `"without a speech-end stamp the base is the transcript"`: begin `{}`, mark transcript at 2000; expect `base === "transcript"`, `marks.transcript === 0` and `startedAt === 2000`.
  - `"a mark before the base or with no open turn is ignored"`: before any `begin`, `mark` does not throw and `recent(5)` is empty. After begin at 1000, a mark at 900 leaves the moment unset.
  - `"heard her after prefers answerStarted, then answerScheduled, then firstCue"`: three turns, one per fallback; check `heardAfterMs` and `heardFrom`.
  - `"setRoute marks a fast-command turn"`.
  - `"a late stopped ack pairs with the previous turn's interruption"`:
    - turn 1: interrupted at 5000;
    - begin turn 2 at 6000;
    - silent at 6200;
    - expect turn 1 `interruptions[0].silentAfterMs === 1200`, and turn 2 has no interruptions.
  - `"silence more than 10 s after the interruption is ignored"`: move the clock; `silentAfterMs` stays undefined.
  - `"a turn stops taking marks 2 minutes after its last mark"`: move the clock past 120_000; mark answerStarted; it is not set.
  - `"the ring keeps the last 50 turns"`: 55 begins; `recent(100).length === 50`, and the oldest `seq` is 6.
  - `"attachTrace joins a trace by its start time and takes the first done call"`:
    - turn at 1000, next turn at 9000;
    - a trace with `at` = ISO(3000) and calls `[failed endedAt 3500, done endedAt 4200, done endedAt 4800]`;
    - turn 1 gets `firstResult` 3200, and turn 2 is untouched.
  - `"attachTrace sets waitedOnHim when a call up to the first result asked him"`.
  - `"waited() flags the open turn, and does nothing with no open turn"`. This covers asks that write no trace record: saved-task `workflow:` re-runs aren't `guarded()` (f7dfc8, G3).
  - `"a trace matching no turn is ignored"`.
  - `"a typed or away trace is never joined"` (`spoken: false`; `away: true`).
- [ ] **Step 2: Run the tests to verify they fail.** Run `npx vitest run tests/hearingTimeline.test.ts`. Expected: FAIL, because the modules don't exist.
- [ ] **Step 3: Implement both files to the interfaces above.**
  - The ring is an array trimmed from the front.
  - "Open turn" = the newest turn, while `now() - lastMarkAt ≤ 120_000`.
  - `attachTrace` scans the ring for `startedAt ≤ Date.parse(at) < next.startedAt` (the newest turn has an open upper bound).
- [ ] **Step 4: Run the tests to verify they pass**, plus `npm run -s typecheck` and `npx eslint src/shared/hearingTimeline.ts src/main/hearingTimeline.ts tests/hearingTimeline.test.ts`.
- [ ] **Step 5: Commit** (`feat(hearing): a timing-only record of when he heard her`). `noUnreferencedModules` stays red until Task 5 wires the module; record that in the ledger.

### Task 2: When each tool call ended

**Files:**
- Modify: `src/core/trace.ts` (`TracedCall`: add `endedAt?: number`, with a doc comment)
- Modify: `src/core/brain.ts`, `traced:` callback (~L4702-4713): add `endedAt: Date.now()` to the pushed object
- Test: `tests/trace.test.ts`, or the existing brain trace test that covers `traced`. Find it with `grep -rln "tracedCalls\|traced:" tests`.

**Interfaces:**
- Produces: `TracedCall.endedAt?: number` (epoch ms at the time the call was traced), consumed by Task 1's `attachTrace`.

- [ ] **Step 1: Write the failing test** `"each traced call records when it ended"`: drive a turn with one tool call through the existing brain test harness. Expect `trace.calls[0].endedAt` to be a number with `Date.parse(trace.at) ≤ endedAt ≤ Date.now()`. The order is the assertion, not a duration.
- [ ] **Step 2: Run it to verify it fails** (`endedAt` is undefined).
- [ ] **Step 3: Add the field and the one line in `traced:`.**
- [ ] **Step 4: Run the test, then the trace tests** (`tests/trace.test.ts`, `tests/traceFile.test.ts`), typecheck and lint.
- [ ] **Step 5: Commit** (`feat(trace): record when each tool call ended`).

### Task 3: The end of his speech, from the listener

**Files:**
- Modify: `src/core/voice/listener.ts`:
  - stamp `Date.now()` where the endpoint is committed (~L1422-1433);
  - add an optional trailing `meta?: { speechEndAt?: number }` argument to `onUtterance` (declaration ~L999, call ~L1491).
- Test: the listener test that drives `onUtterance` (start from `tests/p4VoiceSub500ms.test.ts` or `tests/p0VoiceStageUx.test.ts`, whichever drives the endpoint path), as a new `it`.

**Interfaces:**
- Produces: `onUtterance(text, sttMs, speaker, audioStats, meta?: { speechEndAt?: number })`. Existing callers compile unchanged.

- [ ] **Step 1: Write the failing test** `"the listener passes when his speech ended to onUtterance"`: drive an utterance to commit with a stubbed `Date.now`. Expect `meta.speechEndAt` to equal the stamp taken at commit, and to be ≤ the time `onUtterance` was called.
- [ ] **Step 2: Run it to verify it fails.**
- [ ] **Step 3: Implement.** Keep the stamp on the utterance being processed, so a second utterance can't overwrite it.
- [ ] **Step 4: Run the listener tests, typecheck and lint.**
- [ ] **Step 5: Commit** (`feat(voice): pass when his speech ended`).

### Task 4: voiceControl and the playback acks

**Files:**
- Modify: `src/shared/ipc.ts`: `VoicePlaybackAck` gains `phase?: "scheduled" | "started"` (not `VoiceEvent`).
- Modify: `src/renderer/src/voice.ts`: L320-329 (worklet `chunk-started`) sends `phase: "started"`; L502 and L565 send `phase: "scheduled"`.
- Modify: `src/main/voiceControl.ts`:
  - new optional dep `hearing?: HearingTimeline`;
  - `handleUtterance` start (~L1068-1075): `begin({ speechEndAt })`, `mark("transcript", Date.now())`;
  - fast path (~L1248): pass `nowMs: Date.now` and `eosAtMs: speechEndAt` when known; `setRoute("fast")` when the fast command handled it and no brain turn follows;
  - just before the cue `sendVoice` (~L1311-1314): `mark("firstCue", Date.now())`;
  - `ackPlaybackStart` (~L1025): when `ack.chunkId !== undefined` and `ack.startedAtMs ≥ hearing.transcriptAt()`, mark `answerStarted` if `phase === "started"`, else `answerScheduled`;
  - `triggerSpeechInterruption` (~L1047): `interrupted(Date.now())`.
  - `onBrainEvent`: a `{ type: "permission" }` event during the open turn calls `hearing.waited()`. Brain events reach main in both embedded and attached modes, so this works in both.
- Test: `tests/hearingVoiceControl.test.ts` (new), modelled on `tests/buildWatchVoiceControl.test.ts`'s setup (electron stand-in, ConfigStore in a temp dir, listener internals).

**Interfaces:**
- Consumes: Task 1's `HearingTimeline`; Task 3's `meta.speechEndAt`.
- Produces: `VoiceControlDeps.hearing?` (wired in Task 5); `VoicePlaybackAck.phase?`.

- [ ] **Step 1: Write the failing tests:**
  - `"a spoken turn begins a record and marks the transcript"`: drive `onUtterance("hello", 120, null, stats, { speechEndAt: T })`. Expect `hearing.latest().base === "speech-end"` and a `transcript` mark ≥ 0.
  - `"a fast command times from the end of his speech and marks the cue"`: assert that the stubbed fast command received `ctx.eosAtMs === T`; route `"fast"`; `firstCue` set.
  - `"acks mark scheduled and started answer audio"`: two acks with `chunkId` set and `phase` scheduled, then started.
  - `"an ack for audio scheduled before this turn's transcript is ignored"` (review focus 2).
  - `"an ack without a chunkId is ignored"`.
  - `"a barge-in records an interruption"`.
  - `"a permission request during the turn marks that it waited on him"`.
  - `"with no hearing dep nothing changes"`: the existing behaviour, with no throw.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement the edits listed under Files.** Keep each to one or two lines at the named spots, away from the avatar's ~L1114-1117.
- [ ] **Step 4: Run the new tests, `tests/buildWatchVoiceControl.test.ts`, `tests/voiceBargeInWiring.test.ts`, `tests/aecBargeIn.test.ts`, `tests/p4VoiceSub500ms.test.ts`, typecheck and lint.**
- [ ] **Step 5: Commit** (`feat(hearing): mark his turn, her cue, her answer audio and barge-ins`).

### Task 5: Silence, wiring and the first result

**Files:**
- Modify: `src/renderer/src/voice.ts`, `stopPlayback` (~L649): after the fade and the worklet clear, call a new callback `onPlaybackStopped?({ at: Date.now() })`.
- Modify: `src/renderer/src/main.ts`: forward `onPlaybackStopped` to `bridge.reportPlaybackStopped?.(…)`, next to the existing `onPlaybackScheduled` line (L1969).
- Modify: `src/preload/index.ts`: `reportPlaybackStopped: (s: { at: number }) => ipcRenderer.send("voice:playback-stopped", s)`, next to `reportPlaybackAck` (L72). Add it to `AichanBridge` in `src/shared/ipc.ts`.
- Modify: `src/main/desktopIpc.ts`: `ipcMain.on("voice:playback-stopped", …)`, validating that `at` is a finite number and calling `deps.voice.playbackStopped(at)`, next to the `voice:playback-ack` handler (L180).
- Modify: `src/main/voiceControl.ts`: a `playbackStopped(at)` method that calls `hearing?.silent(at)`.
- Modify: `src/main/index.ts`:
  - create one `createHearingTimeline()` next to the voice controller and pass it as `hearing`;
  - in the embedded `setTraceForTurn` hook (~L2926), also call `hearing.attachTrace(t)`;
  - `latestTtfaMs` (L2165-2169) returns `hearing.latest()?.heardAfterMs ?? null`.
- Test: `tests/hearingWiring.test.ts` (new). If `tests/preloadSandboxBundle.test.ts` lists preload methods, extend it too.

**Interfaces:**
- Consumes: Tasks 1, 2 and 4.
- Produces: the channel `voice:playback-stopped`; `AichanBridge.reportPlaybackStopped?`; `VoiceController.playbackStopped(at)`.

- [ ] **Step 1: Write the failing tests:**
  - `"the renderer reports when her audio went silent"`: a voice.ts unit with a stub worklet; `stopPlayback()` calls `onPlaybackStopped` once, with a number.
  - `"the stopped ack reaches the record"`: the desktopIpc handler with a fake `voice.playbackStopped`. A non-number `at` is dropped.
  - `"latestTtfaMs reads the record, with no daemon in main"`: build the main-side wiring the way `tests/p3IntegrationWiring.test.ts` does, with `daemon` null and a timeline that has an `answerStarted`. It returns that number (review focus 4).
  - `"an embedded trace hand-off sets the first result"`.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement the edits listed under Files**, away from the avatar's Task 8 lines.
- [ ] **Step 4: Run the new tests, `tests/noUnreferencedModules.test.ts` (now green), `tests/p3IntegrationWiring.test.ts`, `tests/preloadSandboxBundle.test.ts`, typecheck and lint.**
- [ ] **Step 5: Commit** (`feat(hearing): her silence after a barge-in, and the record wired in`).

### Task 6: Turn X-Ray shows when he heard her

**Files:**
- Modify: `src/shared/phase3SettingsIpc.ts` (`TurnXrayDiagnosticsSnapshot`, L122): keep `ttfaMs`, which now means heard-her-after for the latest spoken turn. Add `heardFrom?`, `recentHearing?: HearingTurn[]` (at most 10) and `firstTextMs?: number | null`.
- Modify: `src/main/settingsHandlers/companionSoulIpc.ts` (L725-761):
  - remove the firstWord + tts fallback;
  - fill `heardFrom` and `recentHearing` from a new dep `hearing?: () => { latest; recent }`;
  - set `firstTextMs` from the latest trace's `ms.firstWord` only when that trace has `spoken === false` (a typed turn, P1).
- Modify: `src/main/settingsIpc.ts` (L358, L2397): pass the new dep through.
- Modify: `src/main/index.ts`: supply the `hearing` dep (one line beside `latestTtfaMs`).
- Modify: `src/renderer/src/settings/turnXrayPanel.ts`:
  - remove `deriveTtfaFromTraces` (L191);
  - show "heard her after N ms (from her first audio / scheduled audio / cue)", or "first words on screen after N ms" for a typed turn;
  - add a compact table of `recentHearing` with three columns: heard after (with its source), when, and route (voice or fast). Each row's details hold transcript, cue, answer scheduled, answer started, first result (with a "waited on you" mark) and interruption → silence (d9bb79, G3);
  - use "—" for a missing value.
- Modify: the panel CSS (`src/renderer/src/settings.css`, the Turn X-Ray block): use the tokens only.
- UI notes from d9bb79 (G2):
  - an empty state that says why it's empty ("No spoken turns yet since the app started");
  - a narrow table of at most 10 rows, with the details inside each row rather than many wide columns;
  - sentence-case labels.
- Test: extend `tests/p3ControlCenterUi.test.ts` (panel) and `tests/p3IntegrationWiring.test.ts` (snapshot).

**Interfaces:**
- Consumes: Tasks 1 and 5.

- [ ] **Step 1: Write the failing tests:**
  - `"the snapshot carries the latest spoken turn and the last 10 records"`;
  - `"a typed latest turn is shown as text, not audio"` (review focus 3);
  - `"the panel shows heard-her-after with its source and a row per turn"`;
  - `"a missing first result shows a dash"`;
  - `"no text from the turn appears in the panel"`: seed traces with distinctive `said`/`replyPreview` strings and assert they are absent from the strip.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.** Check the UI rules: the CSS uses the `theme.css` tokens, numbers use `--font-code`, and there are no all-caps labels.
- [ ] **Step 4: Run the panel and wiring tests, typecheck and lint.**
- [ ] **Step 5: Commit** (`feat(turn-xray): show when he heard her`).

### Task 7: Docs and counts

**Files:**
- Modify: `CHANGELOG.md` `[Unreleased]`: one "Added" entry in the project's plain voice. Say what he now sees, that it is timing only and kept in memory, and the attached-mode limit for the first result. Hand-edit; no whole-file Prettier.
- Modify: `README.md` counts via `node scripts/check-doc-counts.mjs --write`.
- Modify: the spec's "Decisions" section: record G2 ("Group decision 2026-12-13: approved; weighed in: …") and any rulings made during the build.

- [ ] **Step 1:** Write the entry, run the count script, then `node scripts/check-doc-counts.mjs` (expected: PASS).
- [ ] **Step 2:** Full checks: `npm run -s typecheck`, `npm run -s lint`, `npx vitest run` and `npx vitest run --config vitest.e2e.config.ts`. A file that fails only under load must pass alone and be named in the report.
- [ ] **Step 3: Commit** (`docs: when he heard her, in the changelog and counts`).
