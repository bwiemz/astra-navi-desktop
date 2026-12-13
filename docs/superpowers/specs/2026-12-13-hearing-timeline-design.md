# When did he hear her: a timing record for each spoken turn

Status: design, phase 7a of the companion roadmap (group decision G1, 2026-12-13). Approval is by
group decision while the owner is away (board rule 7); see "Decisions" at the end.

## Why

The roadmap's phase 7 is about how quickly she answers. Every later speed change (a per-turn time
budget for the tool loop, a smaller thinking budget for small talk, prompt reuse, the RTX
experiments) needs a baseline of **what he actually waits for**: the time from the end of his
speech until he hears her. Today the app can't measure that.

- Nothing stamps the end of his speech. The listener only counts silence frames
  (`src/core/voice/listener.ts` ~L1422-1433).
- Fast voice commands start their clock at handler entry, after speech-to-text, on the desktop
  route (`fastVoiceCommands.ts` L2592-2593; `voiceControl.ts` L1248 passes no `eosAtMs`).
- Turn X-Ray's "time to first audio" (`main/index.ts` L2165-2169 `latestTtfaMs`) is the last
  fast-command cue, not the last turn. It is empty when the desktop app is attached to a separate
  daemon.
- Its fallback (`companionSoulIpc.ts` L735-749, repeated in `turnXrayPanel.ts` L95-103) adds the
  time of her first **text** to the **running total** of synthesis time. That is neither time to
  first audio nor anything he hears.
- The renderer already reports when each answer chunk is scheduled to play (`voice.ts` L502,
  L565) and when the audio thread starts it (L320-329), but nothing joins those to a turn.

## Goals

For each turn he speaks to the desktop app, keep a record of these moments, as milliseconds after
the end of his speech:

| Moment | Meaning | Where it is observed |
| --- | --- | --- |
| `transcript` | speech-to-text finished, final words ready | main: `voiceControl.handleUtterance` |
| `firstCue` | the first sound she sends for the turn (earcon or fast-command cue) is scheduled | main: the cue `sendVoice` in `voiceControl.ts` ~L1311-1314 |
| `answerScheduled` | the first chunk of her spoken answer is scheduled in the renderer (predicted start) | renderer ack, `voice.ts` L502/L565 |
| `answerStarted` | the audio thread started the first answer chunk (the closest thing to "audible") | renderer ack from the worklet, `voice.ts` L320-329 |
| `firstResult` | the first tool call of the turn that finished `done` | the turn's trace, which main receives through `setTraceForTurn` **in embedded mode only** (see §4) |
| interruptions | for each barge-in: when he interrupted, and how long until her audio went silent | main `triggerSpeechInterruption`; a new renderer "stopped" ack |

- **"Heard her after"** for a turn is `answerStarted`. If that is missing, it falls back to
  `answerScheduled`, then to `firstCue` (fast commands that only play a cue). It is shown with
  which one was used.
- Turn X-Ray's settings strip shows "heard her after" for the latest spoken turn in **both**
  embedded and attached modes, plus a small table of the last 10 spoken turns.
- On the desktop spoken route, fast commands measure from the end of his speech, using the
  listener's stamp, so the existing fast-voice telemetry becomes true end-of-speech-to-first-sound
  there.

## Non-goals (this step)

- Phone, Station, voice satellites and typed turns. They get no record. (The phone's `eosAtMs` is
  request arrival, not end of speech.)
- True device output latency. `answerStarted` is when the audio thread began the chunk. The
  speaker hardware adds an unknown, roughly constant delay.
- Any change to speed or behaviour. This only measures.
- Persistence, export, the support bundle, telemetry upload. The record lives in memory in the
  desktop app (the last 50 spoken turns) and is gone on restart.
- A turn id carried end to end through `chat.send`, the brain and `TurnTrace`. See Approaches.
- Restoring `ms.stt` in attached mode. `chat.send` drops `sttMs` today. Fixing that needs a
  `runtime.ts` change, so it is left as a known gap. The new record's `transcript` covers the same
  ground.
- `firstResult` in attached mode. When the desktop app is attached to a separate daemon, main
  holds no daemon object. `traceForTurn` is set only by the embedded daemon's `setTraceForTurn`
  (`main/index.ts` ~L2926), and even the settings trace list reads `daemon?.traces.list() ?? []`,
  so it is empty when attached (a gap that predates this design). Getting traces to an attached
  desktop needs a daemon RPC, which means `runtime.ts` lines. That is a follow-up. Attached mode
  shows "—" for `firstResult`.

## Anti-goals

- **No text in the record:** not his words, her words, tool names, inputs or window titles. Only
  numbers, the route ("voice" or "fast") and which fallback was used.
- **No tight wall-clock bounds in tests** (from adbb97, G1). Tests pin order, completeness and
  first-wins rules with an injected clock. If a bound is ever unavoidable:
  `process.env.CI ? looser : strict`.
- **No lines added to `src/daemon/runtime.ts`** (5,494 of 5,500 with build watch; the avatar part 1
  holds 2).
- **No change to the `VoiceEvent` or `sendVoice` shapes.** The avatar's part 1, Task 12, edits them
  (G1, 3cfb4f).

## Constraints

- Strict TypeScript, Node 24 type stripping (`erasableSyntaxOnly`): no enums, namespaces or
  parameter properties.
- Local only; nothing leaves the machine.
- **brain.ts is a hot file:**
  - this design touches only the `traced:` callback (~L4702-4713) with one field;
  - the claimed ranges of saved tasks, avatar and memory provenance are elsewhere.
- **UI:** the new rows use `theme.css` tokens (`--holo`, `--hull`, `--font-code` for numbers) and no
  all-caps labels (d9bb79, G1). d9bb79 reviews the UI part.
- Prettier only on our own lines.

## Approaches considered

1. **A recorder in the desktop app's main process (chosen).** All the audible moments happen in
   main or in the renderer, which already reports to main over IPC. The one daemon-side moment,
   the first tool result, arrives with the turn's trace, which main already receives and holds as
   `traceForTurn`. A turn is identified inside main as "the spoken turn in flight". This needs no
   `runtime.ts` lines and no cross-process id, and adds one field to `TracedCall`.
2. **An end-to-end turn id** (`handleUtterance` → `onSpokenSend` → `chat.send` → `brain.send` →
   `TurnTrace`). This gives exact joins even with overlapping turns. But it touches `runtime.ts`
   (no room), the attached client, the brain's send signature and `TurnTrace`, all contended. It's
   worth doing only if overlapping spoken turns turn out to matter. They can't today: the
   desktop listener is one turn at a time.
3. **A recorder in the renderer.** The renderer sees playback, but not the listener or
   speech-to-text, so it would need more IPC than option 1. It's also the avatar's busiest area
   right now.

## Design

### 1. Clock

`Date.now()` (epoch ms) is the one clock all three processes share on the same machine. Each moment
is stamped with it where it happens. The record stores **offsets in whole ms from the end of his
speech**. If the end of speech is unknown, the offset is measured from `transcript`, and the record
says so (`base: "transcript"`).

### 2. The record (new `src/shared/hearingTimeline.ts`, Node-free)

```ts
export type HearingMoment = "transcript" | "firstCue" | "answerScheduled" | "answerStarted" | "firstResult";
export interface HearingInterruption { atMs: number; silentAfterMs?: number }
export interface HearingTurn {
  seq: number;                       // 1, 2, 3 … since the app started
  route: "voice" | "fast";           // "fast" = handled by a fast command, no brain turn
  base: "speech-end" | "transcript";
  startedAt: number;                 // epoch ms of the base moment
  marks: Partial<Record<HearingMoment, number>>; // ms after the base; first value wins
  interruptions: HearingInterruption[];
  heardAfterMs?: number;             // derived: answerStarted ?? answerScheduled ?? firstCue
  heardFrom?: "answerStarted" | "answerScheduled" | "firstCue";
  waitedOnHim?: boolean;              // a call up to the first result asked him first (TracedCall.asked)
}
```

### 3. The recorder (new `src/main/hearingTimeline.ts`)

`createHearingTimeline({ now?, capacity? })` returns:

- `begin({ speechEndAt? })`: opens a turn with route `"voice"`.
- `setRoute("fast")`: when a fast command handled the utterance and no brain turn follows. A fast
  command that hands the utterance on to the brain leaves the route as `"voice"`.
- `mark(moment, at)`: keeps the first value per moment, and applies only to the open turn. A mark
  with no open turn, or before the turn's base time, is ignored.
- `interrupted(at)`: adds an interruption to the open turn.
- `silent(at)`: pairs with the most recent interruption anywhere in the ring that has no silence
  yet, if it is no more than 10 s old. Otherwise it is ignored. The stopped ack can arrive after the
  next turn has begun.
- `attachTrace(trace)`:
  - joins the trace to the turn whose window holds `Date.parse(trace.at)`: base time ≤ `trace.at` <
    the next turn's base time (or now). Turns stay joinable while they are in the ring, not only
    while open.
  - sets `firstResult` from the first call with outcome `done` and an `endedAt`, if that turn has
    none yet.
  - sets `waitedOnHim` when any call up to and including that one has `asked: true`. His thinking
    time is then inside `firstResult`, and the table marks the turn so the time isn't read as her
    latency (f7dfc8, G2). Summing the time spent waiting on him needs per-ask timing in the tool loop;
    that is left for 7b.
  - `waited()` also sets it, called by voiceControl when a `permission` brain event arrives during the open
    turn. Saved-task re-runs (`workflow:` calls) aren't `guarded()` and write no trace record, so
    `TracedCall.asked` alone misses them (f7dfc8, G3). Brain events reach main in both modes. An ask
    that sends no permission event is left for 7b's per-ask timing.
  - ignores a trace that matches no turn.
- `latest()` and `recent(n)`.

A turn stops taking marks when the next one begins, or 2 minutes after its last mark. Capacity is
50. It is pure, with an injected clock.

**Ownership:** one instance, created in `main/index.ts` next to `voiceControl`. It is passed into
`voiceControl`'s deps and into the desktop IPC deps (for the stopped ack). Both files sit in the
avatar session's claims (3cfb4f). The touch is one dep line each plus one IPC handler, agreed with
3cfb4f before editing.

### 4. Hooks

- **listener (`src/core/voice/listener.ts`):** stamp `Date.now()` where the endpoint is committed
  (~L1427), and pass it to `onUtterance` as a new optional trailing field (~L1491, signature ~L999)
  so existing callers are unaffected.
- **voiceControl (`src/main/voiceControl.ts`):**
  - `handleUtterance` calls `begin()` with the listener's stamp, then marks `transcript`.
  - On the fast-command route it passes `nowMs: Date.now` and `eosAtMs: <listener stamp>` to
    `tryHandleFastVoiceCommand`.
  - It marks `firstCue` just before the existing cue `sendVoice` (no shape change).
  - `ackPlaybackStart` marks `answerScheduled` or `answerStarted` from the ack.
  - `triggerSpeechInterruption` calls `interrupted()`.
- **Playback ack (`VoicePlaybackAck` in `src/shared/ipc.ts`):** add optional
  `phase?: "scheduled" | "started"`. `voice.ts` L320-329 (worklet `chunk-started`) sends
  `"started"`; L502/L565 send `"scheduled"`. If `phase` is missing, it counts as `"scheduled"`.
  The type sits in the same file the avatar edits, but it is a different type; 3cfb4f has been told.
- **Which time:** the moment is the ack's own `startedAtMs`, not main's receive time. The renderer
  computes it as `Date.now() + (audioTime − ctx.currentTime) × 1000`. For the worklet's
  `chunk-started` that is the start the audio thread reported. For the other two it is the
  predicted start. Both use the renderer's wall clock, which is the same `Date.now()` base as main.
- Only acks that arrive while a spoken turn is open, and that come after its `transcript`, count.
  Earcons carry no `chunkId` and are covered by `firstCue`, so an ack without a `chunkId` is
  ignored.
- **Silence (new):** after `stopPlayback` (`voice.ts` ~L649) has faded out and cleared the
  worklet, the renderer reports `{ at }` on a new IPC channel (preload `reportPlaybackStopped`,
  channel `voice:playback-stopped`). Main calls `silent(at)`.
- **First result:**
  - `TracedCall` (`src/core/trace.ts`) gains `endedAt?: number` (epoch ms), set in brain.ts's
    `traced:` callback.
  - In embedded mode, main's existing `setTraceForTurn` hook (`main/index.ts` ~L2926) also calls
    `timeline.attachTrace(t)`.
  - Attached mode: none this step (see Non-goals).
- **Turn X-Ray:** the readers of the current number are `companionSoulIpc.ts` L735-761,
  `settingsIpc.ts` L358/L2397 (pass-through), `TurnXrayDiagnosticsSnapshot` in
  `shared/phase3SettingsIpc.ts` L122, and `turnXrayPanel.ts` (L26, L115, L191
  `deriveTtfaFromTraces`). Nothing in the support bundle or the workbench X-Ray reads it.
  - `latestTtfaMs` (`main/index.ts` L2165-2169) reads `timeline.latest()?.heardAfterMs` instead of
    the daemon's fast telemetry.
  - `TurnXrayDiagnosticsSnapshot` keeps `ttfaMs`, which now means "heard her after" for the latest
    spoken turn. It gains `heardFrom`, `recentHearing: HearingTurn[]` (last 10) and `firstTextMs`.
    `firstTextMs` is the latest trace's `ms.firstWord`, shown only when the latest turn was typed,
    and labelled "first words on screen after …".
  - The firstWord + tts sum in `companionSoulIpc.ts` and the `deriveTtfaFromTraces` fallback in
    `turnXrayPanel.ts` are removed.
  - `recentHearing` is shown as a compact table.

### 5. Testing

- **Recorder:**
  - order and first-wins;
  - a mark with no open turn is ignored;
  - the fallback base when there is no speech end;
  - interruption/silence pairing, including silence with no open interruption;
  - the capacity ring;
  - closing after idle;
  - `attachTrace` ignores a trace from outside the turn, and picks the first `done` call;
  - `heardAfterMs`/`heardFrom` fallbacks.
- **Hooks, with existing fakes:**
  - `handleUtterance` begins the record and marks `transcript`;
  - the fast path passes the listener stamp as `eosAtMs`;
  - a cue marks `firstCue`;
  - acks with each `phase` mark the right moment;
  - the stopped ack marks silence;
  - the preload exposes the new channel only (if there is a channel allow-list test, extend it);
  - brain `traced` sets `endedAt`.
- **UI:** the panel renders the latest number and table rows with no text from the turn. A typed
  turn is labelled as text.
- **No test asserts how fast anything is.**

## Left to the builder

- The exact table columns and wording in the settings strip (with d9bb79's review).
- Whether the workbench X-Ray also shows the record (optional this step).
- The idle-close time (2 min proposed) and capacity (50).
- How the record handles a spoken turn that becomes a fast command and then also a brain turn, if
  that path exists.

## Decisions

- **G2.** Group decision 2026-12-13 (board rule 7, while the owner was away): design approved; weighed in: companion roadmap [5f0faf], UI redesign [d9bb79], avatar presence [3cfb4f], memory provenance [3a98d3], saved tasks / self-repair [f7dfc8], Windows CI flakes [adbb97]. The UI review of the Turn X-Ray strip was by d9bb79.
- **G3.** The implementation plan was approved by the same six sessions.

Rulings made during the build:

- **P1.** The trace join takes a small structural input and joins only spoken, not-away traces, so a typed or phone turn never marks a spoken record and the record stays independent of the trace module. The Turn X-Ray panel tells a typed latest turn by the same flag.
- **P2.** Each task that adds a test file regenerates the README counts in its own commit, so the release-readiness check stays green between tasks.
- **Training export (Task 2).** The per-call end time was upgraded from a minor review note to an important one: the training export passes tool calls whole, so the new absolute timestamps would have leaked into an export meant to be shareable. The export now strips `endedAt`.
- **Speech end (Task 3).** The end of his speech is the commit time minus the listener's trailing silence, taken before that silence is reset. A commit-time stamp would hide the 700 ms endpoint wait he really sits through, which is what this record exists to measure.
- **T4a.** A turn opens after the wake/name gate, not at the start of utterance handling, so room-gate rejects, speech not meant for her and bare wake words never open one.
- **T4b.** The playback-ack handler in the desktop IPC rebuilt the ack field by field and would have dropped `phase`, so Task 4 validates and forwards it too.
- **T4c.** Marks from playback acks use the audio's own start time on the renderer clock, not the arrival time, because that is when he hears it.
- **T4d.** The fast route is set only inside the matched fast-command branch, which returns before any brain turn; her first cue is marked only once audio is actually sent.
- **T4e.** The record can be closed explicitly. A reply that is not to his spoken turn (typed, she speaks first, from his phone) closes it, so it never marks the open record; a correction does not close it.
- **I3.** The "no hearing dependency changes nothing" test must actually run the controller without the dependency and assert behaviour, not build an object it never passes.
- **T5a.** Her silence after a barge-in is reported at the time of the stop plus the fade actually applied, since that is when it goes quiet; stops with no pending interruption are ignored.
- **T6a.** The Turn X-Ray styles live in the phase 3 panels stylesheet, not the settings stylesheet the plan named.
- **T6b.** The metric is labelled "Heard her after" (its data key and the 1000 ms target hint stay), because the old name would mislead now that the number is the spoken-turn figure.
- **T6c.** The shown trace carries an optional `spoken` flag, which the plan had assumed; a boolean is not turn text.
- **T6d.** The latest turn is the newer of the newest user trace and the newest hearing record. A typed latest turn shows no audio number and sets a `latestTyped` flag; a fast voice command writes no trace, so comparing times keeps a newer spoken record in front of an older typed trace.
- **T6e.** The review's six UI fixes went into the first fix round: the value is the number only, the source words move to the detail line (with the target hint), and an optional beacon colour is accepted.
