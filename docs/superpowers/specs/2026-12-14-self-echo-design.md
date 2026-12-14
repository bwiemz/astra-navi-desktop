# Her own voice heard back is never his words: design

Status: **G17 decided** (2026-12-14) by all six sessions: approach A with every condition below. Base:
`next` at d0c6afe9 (8B-2 merged). The echo follow-up from G16 and from 8B-2's decisions R10 and R24.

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
- Text written without spaces (Japanese, Chinese). It counts as one word per run, so the 3-word floor never catches its
  echoes. Found while planning; a follow-up. A likely route (5f0faf): tokenize such runs per character or as character
  bigrams in `echoWords`, with their own floor (about 6 characters) so a short real reply never matches; the 80% and
  stretch rule then apply unchanged.
- `main`. It is in the beta freeze, its voiceControl.ts differs from next's (8B-1, 8B-2), and the R10/R24 cases exist
  only on next. **Open item:** the timer echo exists on main too (main 43fda6ee: "Timer set for 2 minutes for tea."
  parses as a new set, adbb97). It reaches main when next does.
- Voice satellites (Wyoming, localApiServer.ts ~1455-1490). The daemon only serves them speech-to-text and
  text-to-speech, one clip and one text at a time. Wake word, turn-taking and the microphone live on the satellite and
  in Home Assistant's pipeline, their transcripts never pass through `handleUtterance`, and the daemon has no playback
  timeline to compare them with (5f0faf C3).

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

- `noteSpoken(text, durationMs, chunkId?)`. Called from voiceControl's `onAudio` (every speaker chunk carries `meta.text`,
  speaker.ts ~612, so Initiative announcements and her repair reports are included). It is also called for a voiced
  filler with `clip.text`.
- **A chunk counts only from its playback-start ack** (`ackPlaybackStart`, matched by `chunkId`). A chunk that is sent
  but never acked is not audible and finds no echo, which is the safe direction (adbb97 a).
- **One clock** (63c502): epoch ms of the OS wall clock. In main, the history reads it only through voiceControl's
  `nowMs()` (`deps.now`, a `Date` in production). The listener stamps `speechStartAt` and `speechEndAt` with `Date.now()`
  in main. The renderer stamps a playback ack's `startedAtMs` with its own `Date.now()` (renderer voice.ts ~325, ~504),
  which is the same OS clock. The ack keeps its own time, because a scheduled chunk can start seconds after the ack
  arrives, and receipt time would misplace every word. An ack whose `startedAtMs` is more than 5 s before or 30 min after
  `nowMs()` is treated as skewed and stamped `nowMs()` instead. Tests supply every time on the injected clock.
  _(Corrected while planning: the receipt-time stamping first written here would be wrong by seconds for scheduled
  chunks.)_
  _(Changed in the final review: the bound was 60 s. The speaker has no backpressure, so a reply longer than about a
  minute schedules later chunks more than 60 s ahead; both processes read the same OS clock, so far ahead means a long
  queue, not skew.)_
- **Clipped on every playback cut** (f7dfc8 C1): stop, the barge-in pause, a backend rebuild or dispose
  (`rebuildVoice`), a backend error, and anything else that ends her audio early. The segment's end becomes the cut
  time, so his words just after a cut are never "while she was audible".
- **Word times** (5f0faf C1, 63c502, d9bb79): each segment's ack-corrected duration is spread over its characters, which
  gives every word an estimated play time, clipped at a cut. The check compares words by their own times, never whole
  segments. A chunk is often a whole sentence, so a whole-segment window would pull in her earlier options.
- It keeps segments for **15 s** after they end, and drops older ones on every call.
- `isEcho(words, speechStartAt, speechEndAt): boolean`, the rule in §2.

### 2. The rule

An utterance is her echo when **all** of these hold:

1. **It began while she was audible:** `speechStartAt` is at or before the end of a played segment plus **250 ms**
   (Q1). Words that start after she has stopped are never an echo, whatever they say.
2. **It has at least 3 words** after normalising (Q3). One- and two-word utterances are always his.
3. **It matches what she was saying then:** take her words whose estimated play time falls in
   `[speechStartAt − 800 ms, speechEndAt]` (Q2, as narrowed by d9bb79). The recogniser gets audio from 320 ms before
   `speechStartAt` (pre-roll, listener.ts ~915), so an echo can't hold an earlier word; the rest is slack for output
   latency and the estimate. At least **80%** of the utterance's words (rounded up) must appear among those words in
   order, inside a stretch no longer than **1.5×** the utterance's word count (Q3).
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
  It is traced by one log line, `[voice] self-echo: dropped N words`, always on and with no words in it; the words
  themselves are logged only under `AI_CHAN_DEBUG` (Q4, adbb97 b). _(Corrected while planning: words that are not for
  her never open a hearing turn, since `notForHer()` returns before `hearing.begin`, so there is no record to carry a
  reason field. Adding turns for them would change the hearing panel.)_ The window shows nothing (d9bb79).
- **Never breakage** (f7dfc8 C2): a dropped echo sends no repair hint and no hearing error. The check stays in
  `handleUtterance` and never moves into the listener, because self-repair's hearing round-trip check feeds a test
  phrase through `Listener.transcribeQueued` and must hear it.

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
  **Accept.** It is not a command he meant her to act on. The same goes for him cutting in with at least 3 of her
  words while she is saying them (adbb97 b). Both are traceable through the `self-echo` log line.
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
  - **the window's edge** (63c502): "the pasta timer" starting 0.5 s after she finished saying it, while she goes on, is
    an echo; at 1.2 s it is his;
  - **same chunk** (5f0faf C1): in the one-chunk options sentence, his "pasta with 5 minutes left" said while she is on
    "…and tea" is his;
  - **next sentence** (d9bb79): his "pasta with 10 minutes left" starting 0.4 s into "Which one do you mean?" is his,
    while an echo of the options sentence itself is still an echo;
  - a segment cut mid-way (stop, pause, rebuild or error), then his words 300 ms after the cut, are his (f7dfc8 C1);
  - a chunk sent but never acked finds no echo (adbb97 a);
  - all times are stamped by the injected `now`, and a renderer `startedAtMs` far off main time changes nothing
    (63c502);
  - segments are gone 15 s after they end.
- **voiceControl wiring:**
  - an echo returns not-for-her, resumes paused speech and releases a hold `not-for-her`;
  - an echo sends nothing to the attached daemon and makes no fast try and no brain send;
  - with an open "which one?" question, an echoed question leaves it open, and his "the second one" after it still
    answers (embedded, with the daemon-shaped ctx);
  - an echoed "Actually, 15 minutes is plenty" with a live binding changes no timer (R24);
  - a real answer after she stops is routed as today;
  - "stop" said over her still stops her;
  - a dropped echo sends no repair hint (f7dfc8 C2);
  - every grace and expiry test steps the injected clock, with no real waits.
- **Her short replies** (5f0faf C2): none of her fast replies under 3 words parses as a fast command ("I'm listening.",
  "Right here.", "Stopped.", "Yes?" and any others in fastVoiceCommands.ts / fastFollowUps.ts / voiceControl.ts). All of
  these parsed to null on d0c6afe9. If one ever parses, it is reworded.
- **Module graph** (5f0faf C4): if `readTimerNumber` is exported, `tests/noUnreferencedModules.test.ts` keeps its
  value-import cycle count at 0 (selfEcho → fastVoiceCommands only). Per-test limits per G10.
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

## Group decision 2026-12-14 (G17)

A, with Q1 (250 ms), Q3, Q4, Q5 and Q6 as recommended. Q2 was narrowed to word-level times in
`[start − 800 ms, end]`. Weighed in, all approving: 5f0faf, f7dfc8, 63c502, adbb97, d9bb79, 3cfb4f and 3a98d3
(proposer). 3cfb4f noted that her glance toward him on speech detection can still follow an echo briefly; that is left
alone. Conditions folded in above:

- word-level times within a chunk (5f0faf C1, 63c502, d9bb79);
- one clock (63c502);
- clip on every playback cut, and no repair hint, with the check never in the listener (f7dfc8 C1, C2);
- a chunk counts from its ack, and a `self-echo` trace (adbb97 a, b; a log line, see §3);
- main's timer echo as an open item (adbb97 c);
- short replies don't parse, satellites are a non-goal, and no value-import cycle (5f0faf C2-C4).

## Decisions made while building

- The test of her short lines builds its list from the code: the reply literals in `fastVoiceCommands.ts` and
  `fastFollowUps.ts`, plus the voiced fillers of every language. To reach the fillers it stubs electron. None of those
  lines parses as a command, so no line was reworded, and `fastVoiceCommands.ts` is unchanged.
- The plan's grace-edge test case was impossible under the 800 ms lookback: an echo that starts 250 ms after her end can
  only hold her last words. The case now uses a chunk ending "... right now ok" with the utterance "right now ok": true
  at 1850, false at 1900. The rule is unchanged.
- Every playback ack, "scheduled" or "started", goes to the matcher. The first ack for a chunk sets its start time, and
  a started ack re-times its segment unless a cut had clipped it.
- The skew bound ahead is 30 min, not 60 s: a long reply queues its later chunks minutes out, and the same OS clock
  means a far-ahead time is a queue, not skew. The text fallback for an ack runs only when the ack names no chunk.
- Speech resumed after a barge-in pause comes back through `onAudio` as a new chunk with a new id. It becomes matchable
  once acked, so no new hook was needed.
- Apostrophes inside words are dropped when normalising ("it's" becomes "its").
- A stop at the exact moment a chunk starts counts that chunk as not yet started, since nothing of it was heard.
- The full unit suite ran once, at the end of the build, not after every task (it has about 690 files and flakes under
  load on the build machine). Each task ran its own focused files plus typecheck.
