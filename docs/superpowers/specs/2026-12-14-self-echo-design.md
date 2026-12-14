# Her own voice heard back is never his words: design

Status: proposed by 3a98d3 as board **G17** (2026-12-14). Base: `next` at d0c6afe9 (8B-2 merged). The echo follow-up
from G16 and from 8B-2's decisions R10 and R24.

## Intent

When the microphone picks up her own speech and the recogniser writes it down, the words are routed as if he said
them. Three cases found so far, all on `next`:

- Her timer reply "Timer set for 10 minutes." (fastVoiceCommands.ts ~2820) parses as an explicit set
  (`{subcommand: "set", durationMs: 600000}`), so an echo sets a second timer (found while voting on G16).
- Her colliding-label question ("3 timers are running: pasta with 5 minutes left, pasta with 10 minutes left and tea.
  Which one do you mean?") parses as an explicit `unclear_split`. She answers "say it again", and the open question
  clears, so his real "the second one" goes to the model (8B-2 R10).
- A model or proactive line she speaks that carries an edit marker ("Actually, 15 minutes is…") would bind as a bare
  edit while a binding is live (8B-2 R24).

The same path matters for memory, which is why this sits with the anti-hallucination work. An echo that reaches the
brain arrives as a spoken message, and the brain records `ownerWordsOf(text)` as his words for the conversation. So a
sentence she read aloud from a web page or an email can vouch for an address in it (#60) or make a `remember` note
`owner_direct` (step 1). Outside text that she speaks must not come back as his.

Rewording her lines one by one doesn't reach the model's lines or the brain path, and every new reply line reopens the
question. So the fix is one check where his words enter: words she was saying at that moment are hers.

The PC already cancels a lot of echo: the renderer captures with WebRTC `echoCancellation`, the listener runs a short
NLMS filter while she speaks, and it raises its speech threshold then (`guarded`, listener.ts ~1052, ~1341, ~1398).
An echo needs loud speakers or a long room path to get through. When one does, today it pauses her (barge-in) and is
then routed as his words. This design leaves the barge-in alone and changes only what the words do.

## Goals

1. Words that began while she was audibly speaking, and that closely match what she was saying then, are not routed:
   no fast command, no bound edit or answer, no brain turn, no change to the fast memory or an open question.
2. Her paused speech picks up again and a hold on her work is released, as for words that were not for her.
3. His own words are never dropped by this check unless they start while she is speaking and repeat at least three of
   her words from that same moment.

## Non-goals

- The phone. It is push-to-talk, spoken replies are off by default, and its live stream uses Android's
  `VOICE_COMMUNICATION` source with `AcousticEchoCanceler` (phone-app OpusVoiceStreamClient.java ~55).
- Better barge-in detection (an echo still pauses her briefly). That is an audio problem, not a words problem.
- Rewording any of her lines. The check makes it unnecessary.
- `main`. It is in the beta freeze, its voiceControl.ts differs from next's (8B-1, 8B-2), and the R10/R24 cases exist
  only on next.

## Anti-goals (a failure even if it "works")

- An answer to her question is dropped: "pasta with 10 minutes left" said after her question ends.
- A short barge-in is dropped: "stop", "wait", "no".
- An echo is routed only partly, for example the brain turn is dropped but the fast memory was already cleared.

## Approaches

- **(A) One self-echo check at the start of `handleUtterance` (recommended).** voiceControl keeps a short history of
  what she spoke, with times. An utterance that began while she was speaking and matches those words is dropped
  through the existing not-for-her route. It covers every route at once (embedded, attached, fast, bound, brain)
  because all of them start in `handleUtterance` on the PC.
- (B) Reword the lines that parse ("Your 10-minute timer is running."), and add a test that no fast reply parses. Cheap,
  but it misses model lines and the brain path, and it must be redone for every new line.
- (C) While she is speaking, accept only stop-type commands. It stops echoes, but it also refuses a real barge-in such as
  "set a timer for five minutes" said over a long reply.

## Design (A)

### 1. What she said: `src/core/voice/selfEcho.ts` (new, pure)

A small class with an injected clock (`{ now?: () => number }`). It starts no timers.

- `noteSpoken(text, startedAtMs, durationMs, chunkId?)`. Called from voiceControl's `onAudio` (every speaker chunk carries
  `meta.text`, speaker.ts ~612). It is also called for a voiced filler with `clip.text`. `ackPlaybackStart` corrects a
  chunk's start and duration by `chunkId`, as the barge-in timeline does.
- When her speech is stopped or paused partway, only what has played counts. A segment's end is clipped to the moment
  it stopped (`stopSpeaking` / `pauseForBargeIn`, which call into the history).
- It keeps segments for **15 s** after they end, and drops older ones on every call.
- `isEcho(words, speechStartAt, speechEndAt): boolean`, the rule in §2.

### 2. The rule

An utterance is her echo when **all** of these hold:

1. **It began while she was audible:** `speechStartAt` is at or before the end of a played segment plus **250 ms**
   (Q1). Words that start after she has stopped are never an echo, whatever they say.
2. **It has at least 3 words** after normalising (Q3). One- and two-word utterances are always his.
3. **It matches what she was saying then:** take the text of the segments whose playback overlaps
   `[speechStartAt − 1 s, speechEndAt]` (Q2). At least **80%** of the utterance's words (rounded up) must appear in that
   text in order, inside a stretch no longer than **1.5×** the utterance's word count (Q3).
4. **Normalising:** lower case, punctuation dropped, and number words read as digits on both sides ("ten" = "10"),
   reusing the timer number reader (fastVoiceCommands.ts `readTimerNumber` ~1068, exported for this) or a small local
   table. Nothing else is fuzzed. A recogniser slip beyond that makes the match
   fail, which leaves things as they are today.

### 3. Where it runs

- **Listener:** the utterance meta gains `speechStartAt` (epoch ms, the start of the utterance's audio, pre-roll
  excluded), next to today's `speechEndAt` (listener.ts ~1005, ~1502).
- **voiceControl `handleUtterance`:** the check is the first routing step, right after `if (!listening)` and the
  call-hush gate, and before the wake-name gate. So an echo of her own name wakes nothing, and an echo never extends the
  conversation window. It is checked on the raw recogniser text, before the pointer element or the interruption
  prefix is added.
- **What an echo does:** `return notForHer()` (voiceControl ~1091). Paused speech resumes, a hold is released with
  `not-for-her`, and the barge-in snapshot is spent. Nothing is sent to the daemon, so attached mode needs no daemon
  change and the daemon's fast memory and open question are untouched. A debug line logs it under `AI_CHAN_DEBUG`.
  The hearing record marks the route as not-for-her (Q4).

### 4. What stays as it is

The barge-in still pauses her when it hears speech, and `fastFollowUps.ts` keeps its own "her lines never bind" tests.
Nothing on the brain side changes, and there are **no brain.ts, runtime.ts or fastFollowUps.ts hunks**.

## Questions for the group (recommendation in bold)

- **Q1 start grace:** **250 ms** after her last played segment ends. It allows for the renderer's playback report and
  speaker latency. Longer would catch fast real answers.
- **Q2 text window:** **her words overlapping `[start − 1 s, end]`**. An echo lags her playback by the room path plus the
  listener's pre-roll. Earlier words she said are not compared, so repeating one of her earlier options while she
  goes on speaking is still his.
- **Q3 match:** **at least 3 words, 80% in order, within a 1.5× stretch, numbers normalised.** Stricter misses echoes the
  recogniser garbled slightly; looser starts catching barge-ins.
- **Q4 route:** **reuse not-for-her** rather than a new `"echo"` route, so held work, paused speech and the hearing record
  behave exactly as for words that were not for her. A new route label would only add telemetry.
- **Q5 accepted miss:** he says the very words she is saying, at the same moment (a chorus), and they are dropped.
  **Accept.** It is not a command he meant her to act on.
- **Q6 base:** **next only** (see Non-goals).

## Tests (by behaviour)

- **selfEcho.ts (pure, stepped clock):**
  - "Timer set for 10 minutes." spoken from t=0 to 1.6 s, with an utterance of the same words starting at 0.9 s, is an
    echo, and so is "timer set for ten minutes";
  - the same words starting 300 ms after she stopped are not;
  - the colliding-label question echoed is an echo, and "pasta with 10 minutes left" starting after the question ended
    is not;
  - a two-word utterance is never an echo;
  - words she said 5 s earlier, repeated while she goes on speaking, are not;
  - a segment cut off by a pause counts only up to the pause;
  - segments are gone 15 s after they end.
- **voiceControl wiring:**
  - an echo returns not-for-her, resumes paused speech and releases a hold `not-for-her`;
  - an echo sends nothing to the attached daemon and makes no fast try and no brain send;
  - with an open "which one?" question, an echoed question leaves it open, and his "the second one" after it still
    answers (embedded, with the daemon-shaped ctx);
  - an echoed "Actually, 15 minutes is plenty" with a live binding changes no timer (R24);
  - a real answer after she stops is routed as today;
  - "stop" said over her still stops her.
- **Listener:** the meta carries `speechStartAt` ≤ `speechEndAt`.

## Files

- New: `src/core/voice/selfEcho.ts`, `tests/selfEcho.test.ts`, plus wiring cases in an existing voiceControl test file
  (doc counts `--write` for the new test file).
- `src/core/voice/listener.ts`: the meta type and one field at commit (~1005, ~1502, and wherever recording starts).
- `src/main/voiceControl.ts`: one history instance; `noteSpoken` in `onAudio` (~1878) and the voiced filler (~1258);
  the ack (~1283); the clip in `stopSpeaking` and the barge-in pause; the check at the top of `handleUtterance` (~1352).
- Maybe `src/core/fastVoiceCommands.ts`: one `export` on the number reader, if the builder reuses it (§2.4).
- `CHANGELOG.md`: one `[Unreleased]` / `### Fixed` bullet.

## Left to the builder

- Whether the history lives in voiceControl or beside the speaker's own playback timeline, as long as stopped and paused
  speech are clipped.
- The exact normaliser, within §2.4.
- How `speechStartAt` is computed in the listener (the first frame after pre-roll, or end minus length).
