# Phase 8B-1: an interruption is an edit — design

Roadmap phase 8B, first part. Agreed by all six sessions on the coordination board as G7 (2026-12-13), under the
owner's rule that design calls are made by the group while he is away. Every condition the sessions set is folded in
below and credited by session. Calls I made where nobody ruled are marked **(my call)**. Calls that answer the builder
check's six questions are marked **(my call, builder Qn)** and are listed for the group in G8.

## Why

From the roadmap: "Wait, the other branch." "Stop reading, keep working." She keeps the last clear request, what she
had said, and the action's status together for a short time. She changes only the part he changed, and if an action
already went through she says what really happened. His emergency stop stays immediate. Success: "a user can
interrupt, correct the target and continue without re-explaining."

Today about 120 ms of his voice over her speech does four things before a single word is transcribed:
- stops her speech;
- aborts the whole turn;
- drops his queued messages;
- denies every pending approval.

So a cough throws away the work. "Stop reading, keep working" is impossible because the work is already gone. And the
next turn knows only one line: `[Interrupted mid-sentence at word N; user heard: "…"]`.

## Goals

- Talking over her stops her speech at once, as today.
- **The work of an answer to his own message holds until his words are known**, and then they decide what happens:
  - a stop word stops everything, as today;
  - "keep working" lets the work go on without her reading it aloud;
  - anything else becomes an **edit turn** that knows what she was doing when he cut in.
- A cough or a noise costs nothing, whether or not there was work to hold. She resumes speaking from the next
  sentence.
- The edit turn gets a typed **interruption record** and a prompt rule for using it. The record holds:
  - his request;
  - what she had shown;
  - the calls done, with their results, under history's rules;
  - the call that was running.
- The hold is visible on screen ("Paused, listening"). It works the same in attached mode, where the daemon owns it.

## Non-goals

- **8B-2** ("make that fifteen", binding an answer to its question, editing reminders) and **8B-3** (spoken line vs.
  detail shown, the jump button, "read me the exact …"). Each gets its own design later.
- "The other one / the other branch". That needs 8A's two-item selection, after avatar part 1.
- **Spoken answers to approvals** (f7dfc8). Only a click or the phone answers an approval, as today.
- **Holding turns that are not answers to his own words**: reminders, announcements, screen-watch notices, queued
  jobs. A barge-in over those keeps today's abort. Their "request" is app or outside text, so an edit record would
  present it as his words (R19/R22) **(my call, builder Q5)**. Speech still pauses and resumes the same way for them.
- The daemon's own voice path (voice satellites, `voiceAudioHandlers.ts` `interruptTurn`). It keeps today's abort.
  8B-1 covers the desktop's voice, embedded and attached **(my call)**.
- A Turn X-Ray row for holds. The trace records them, and a row can follow if the trace shows they matter **(my call)**.

## Anti-goals (a failure even if it works)

- A spoken "stop" that no longer stops. The window button, phone `/stop`, "hands off" and the fast stop list stay
  immediate in both modes, and during a hold a stop word always aborts.
- A hold that can hang a turn. Every wait is bounded and abortable.
- His words over her approval question approving it by accident.
- Her own words, a tool result, screen text or app text saved or presented as something he said (R19/R22).
- A held saved task that keeps running its deleting steps while he says "wait, not that folder".
- The window deciding a hold or release it cannot confirm in attached mode.
- Her answering "stop reading" aloud as if it were a request.

## Facts this design rests on (checked on next 66681653, 2026-12-13; builder check confirmed the rest)

Voice side (desktop main process, in both modes):
- **Barge-in.** `BargeInController.processFrame` (`core/voice/aec.ts`) fires after 120 ms of speech while she plays.
  `Listener.onFrame` (`listener.ts` ~1339) then calls `onBargeIn` and `onSpeechStart`, and both lead to
  `triggerSpeechInterruption` (`voiceControl.ts` ~1059). That function:
  - runs `speaker.interrupt()`;
  - stores `lastBargeInSnapshot`;
  - calls `deps.interruptBrain()`;
  - calls `stopSpeaking()`.

  It is gated: `nameRequired() && !conversationOpen() && !replyWasInitiated` returns early. Barge-in over a reply she
  initiated is allowed on purpose.
- **Speech output.**
  - `Speaker.stop()` (`speaker.ts` ~294) discards the queue, the splitter's half-sentence and the playback timeline.
  - `stopSpeaking()` sets `speakThisReply = false`, so later text deltas are never spoken.
  - The renderer's `stopPlayback` drops audio it was already sent.
  - **Nothing can resume today.**
  - Her text reaches the screen on a separate path (`brain:event`). For a short reply the text is complete long before
    the speech, so **most barge-ins land after the brain's turn has already ended**.
- **The listener.** The `!wasSpeech` exit (~1433) and the failed-text exit (~1486) call nothing. The only idle-like
  signal is `onState("listening")`, sent in the `finally` after speech-to-text (~1483), and it fires *before*
  `onUtterance`. The native-audio bypass returns inside that `try`, so it gets the same event, and the desktop never
  takes it (`onUtteranceAudio` returns `false`). A barge-in's recording is always announced, so after a barge-in a
  cough reaches speech-to-text and leaves by the failed-text exit. `MAX_UTTERANCE_MS` is 30 s and `END_SILENCE_MS` is
  700 ms.
- **The barge snapshot** is read and cleared only in `handleUtterance` (~1398). It ages out after `BARGE_IN_FRESH_MS`
  (60 s). 63c502's fix to main (`answeredWithoutBrain()`, #59, coming to next in sync 7) clears it on the four
  handled-here returns, and keeps it on the drops that answer nothing.
- **The fast stop list** is one whole-utterance regex (`fastVoiceCommands.ts` ~2314: stop, cancel, abort, halt,
  never mind…). Its `interruptTurn` (voiceControl.ts ~1296) skips `interruptBrain()` while an approval is pending or the
  screen is locked, with no reason recorded. Dry-run returns a preview and never calls it. The same code allows a
  fail-closed "hands off" while locked. No fast command knows "keep working", "carry on", "go on" or "stop reading".
- **Attached mode.**
  - The desktop listens, transcribes and speaks; only the brain runs in the daemon.
  - Barge-in → `chat.interrupt` RPC → daemon `Brain.interrupt()` (`companionHandlers.ts` ~446).
  - **Every `chat.send` waits for the turn started by the call before it**: `chatSendQueue.then(executeTurn)`
    (runtime.ts ~5160), and `executeTurn` awaits the ticket (~5137) and throws on `"dropped"`. So words sent by
    `chat.send` during a held `chat.send` turn never reach `brain.send()` until that turn ends.
  - A spoken `chat.send` first goes through the daemon's own fast commands (`handleFastVoiceUtterance`, ~4895).
  - Daemon → window: the `brain:event` broadcast, forwarded to the window and to `voice.onBrainEvent`.

Brain side:
- `Brain.interrupt()` (~1649): `dropWaiting(…)`, `denyAllPending()`, `abort?.abort()`. `Brain.hold()`/`release()`
  (~1635) already exist and mean the profile restore's wait, so **the new state is named `holdForWords`** (adbb97).
- **One answer can run as several `runTurn` segments.** Follow-through corrections, the 7b wrap-up, empty-reply
  retries and continuations are queued as `event: true, correction: true` messages (~3792-3949).
  - Each segment resets `tracedCalls`, `untracedRuns` and `replyText` (~2397, ~2430).
  - `turnAsk` is kept across them, and `turnAsk.done` is added to when a segment ends without throwing (~4374).
- **The 7b gate.** It sits at `agentTools.ts` ~739, a synchronous verdict inside the already-async `gate()`.
  - `askUserDecision` pauses the budget around its wait.
  - `TurnBudget` has a clock seam and no timer seam.
  - The wrapped handler at `brain.ts` ~3137 sees every tool call of a segment, including `workflow:`/`skill:`.
  - `dispatchCachedToolThroughGates` (~2778, called at ~2832 and ~2863) runs cached tools at a segment's start.
- **Workflows.** `WorkflowRunner.execute` checks `signal?.aborted` before each step (~3933). f7dfc8's PR into next
  (b3ff0511) makes the brain's three handlers pass the signal, and **lands before 8B-1**.
- **Turn state.**
  - `tracedCalls` and `untracedRuns` (+ `callsInOrder`, `doneLine`) hold the calls.
  - **Nothing tracks the call in flight.**
  - `replyText` is what she has shown in this segment.
- **Recorder skip list** (~2372): `event`, `correction`, `lookup`, `emptyRetry`, `omniAudio`, `queue:` task ids.
  `correction` means *her* own retry after an unbacked claim, not his correction (3a98d3).
- **Prompt.** Per-turn text goes into the user prompt at ~3449: `${mark}${text}${aside}${notes}${form}`. Old blocks
  are trimmed from history by their marks (`trimOldResults` mark list).
- **Approvals.**
  - A denied approval shows in the steps list as "Not answered" (`stepAnswer`, `conversation.ts`).
  - The model is told `DECLINED`: "The user said no to this…" (`agentTools.ts` ~133). That is wrong for a denial
    caused by talking over the question.
  - No voice path calls `answerPermission`.
- **Size limits** (tests/noUnreferencedModules and tests/p3ArchitectureBoundaries):
  - `daemon/runtime.ts` 5,497 of 5,500 lines;
  - every file in `daemon/handlers/` ≤ 1,750 (`companionHandlers.ts` is 779);
  - no value-import cycles across core/daemon/main.
- `resetPresenceTurn` is not on next yet (avatar part 1, 3cfb4f).

## Approaches considered

- **(A) Keep today's abort; make the next turn smarter.** Pass a typed record and a prompt rule; "keep working"
  restarts from the done list. Smallest change, no new concurrency. But a cough still kills the work, a long chain
  restarts, and a call cut mid-run may be half done.
- **(B) Speech stops at once; the work holds until his words are known.** No new tool call starts, a call already
  running finishes, and her text keeps arriving. His words then stop it, release it, or turn it into an edit turn
  with A's record. This matches the roadmap and makes a cough free. The costs:
  - a spoken "stop" now stops a running call only when the words are known (about 0.3-1 s), not at 120 ms;
  - it needs a hold state with limits;
  - attached mode needs it over the daemon link.
- **(C) Hold only read-only work; abort anything that changes things.** Dropped. It is more complex, and B already
  bounds the risk: a running call is not cut today either while she works silently, and high-impact actions still ask
  first.

**Chosen: B**, by all six sessions (G7).

## Design

Two owners, so neither side guesses at the other:
- **The voice side owns speech**: pause, resume, discard, the "Not read aloud" mark, and the two speech phrases.
  Speech behaves the same whether or not the brain held, because most barge-ins come after the turn has ended.
- **The brain owns the work**: hold, release, edit and abort.

The voice side sends the brain only what it knows:
- "barge-in", and it learns from the reply whether the brain held;
- the listener's state while a hold is open;
- "no words / not for her / answered here";
- his words.

### What "the turn" is (builder Q4)

A hold belongs to **one answer to his own message**, across all its `runTurn` segments, not to one segment
**(my call, builder Q4)**:
- If the model ends a segment while held and a correction, retry or continuation segment is queued, the hold carries
  into it. No tool call starts there either until it settles.
- It settles `turn-ended` when the answer's last segment ends, or when the next segment cannot start a tool call (the
  7b wrap-up).
- The record covers the whole answer (below), so it cannot leave out calls that really happened.

### The hold (`src/core/interruptionHold.ts`, new, pure)

A small state machine with an injected clock and timer seam, in the style of `turnBudget.ts` (`now?`, plus
`setTimer`/`clearTimer`). There are no real timers in its tests.

- **States:** `held` → settled with exactly one outcome. **The first settle wins**; later settles do nothing and
  return `false` (adbb97).
- **Outcomes:**
  - `released`, with `how`:
    - `words` — a work phrase, or the speech phrases while held;
    - `no-words`;
    - `not-for-her`;
    - `answered-here` — a fast command the desktop or daemon answered without the brain;
    - `limit`;
    - `cap`;
  - `edit`;
  - `aborted`;
  - `turn-ended`.
- **`wait(signal)`** resolves when the hold settles or the signal aborts, whichever is first. It is never a bare
  promise, and no listener is left behind after either (adbb97).
- **Listener states the voice side reports:**
  - `busy`: hearing, transcribing, or routing a recognised utterance;
  - `idle`;
  - `called`: a bare wake word, so he is about to speak.
- **Limits** (named constants, **(my call)** on the values):
  - **Fallback limit**, `HOLD_IDLE_LIMIT_MS = 3_000`.
    - It runs only while the last reported state is `idle`, and stops on `busy`.
    - It is a fallback for a lost signal, not the normal way a hold ends.
    - Counting from idle (adbb97) keeps speech-to-text time out of it, so it can be short. The 3 s covers routing
      after the listener goes idle: the deictic wait (up to 800 ms) and the daemon link.
  - **Called limit**, `HOLD_CALLED_LIMIT_MS = 10_000`. It replaces the fallback limit while the state is `called`, so a
    bare "Astra?" waits for his next words **(my call, builder Q6)**.
  - **Hard cap**, `HOLD_CAP_MS = 45_000` from the barge-in, whatever the listener reports.
    - It is `MAX_UTTERANCE_MS` (30 s) plus 15 s for speech-to-text.
    - Endless noise cannot hold forever, and a dropped daemon link still settles.
    - The 7a hearing timeline records `sttMs`, so a follow-up can tune it from real machines.
- `onSettled(listener)` is called once, with the outcome and the held time.

### The brain (`brain.ts`)

- **`holdForWords(): "held" | "interrupted" | "none"`** is called on a voice barge-in instead of `interrupt()`. Its
  result goes back to the voice side.
  - **`held`** — an answer to his own message is active (`event: false`, not `queue:`), and its current or next
    segment can still start a tool call.
  - **`interrupted`** — an event, initiated or `queue:` turn is active. It runs today's `interrupt()` **(my call,
    builder Q5)**.
  - **`none`** — there is nothing to hold:
    - no turn is active (the common case: she is reading out a finished reply);
    - or the answer's budget has stopped, or it is in its wrap-up (3a98d3).

    The turn finishes, its 7b offer is made as usual, and his words arrive as a normal message, so "carry on" over the
    offer line starts the job.

  A second barge-in while held makes no second hold and returns `held` (adbb97 (e)). When it holds, it:
  - **denies every pending approval at once**, with the reason "spoke over" (adbb97; see Approvals);
  - pauses the 7b budget (`TurnBudget.pause()`, resumed when the hold settles; adbb97);
  - emits `{ type: "hold", state: "held" }`;
  - **keeps his queued messages.** They are dropped only if the hold ends in an abort or an edit, as `interrupt()`
    does today **(my call)**.
- **No new tool call starts while held.** One `waitWhileHeld(signal)` is awaited at the point every tool call passes,
  before the 7b check and before the call runs. The wrapped handler at ~3137 is the candidate. The cached-dispatch
  paths at segment start (~2832, ~2863) must also wait, for a hold carried into a correction segment. The builder
  confirms coverage on every backend.
  - The wait includes `remember`, because a hold is a pause, not a decline **(my call)**.
  - A call already running finishes and its result is kept (adbb97 (b)).
  - Her text keeps streaming.
- **Workflows hold between steps** (f7dfc8). `ExecuteWorkflowOptions` gains `beforeStep?: (index: number) =>
  Promise<void>`, awaited just before the signal check (~3933). The brain passes `() => this.waitWhileHeld(signal)` in
  the three handlers and through `runSavedTask`. The step in flight finishes; no new step starts before the settle.
  7b's rule stays: the time budget never stops a workflow, only his voice holds one.
- **Settling by his words.** Any message he sends while held settles the hold, spoken or typed: `event: false`, not
  `queue:`. Its words are classified by `ownerWordsOf(text)`, so the barge prefix and `<pointed_element>` are ignored,
  against a whole-utterance pattern (3a98d3):
  - **Work phrases** → `released` / `words`. The message is consumed and not run: its ticket settles as finished,
    never `"dropped"`. The work goes on.
    - The phrases: "keep working", "keep going", "carry on", "go on", "continue" and "go ahead". Each may have
      "please", her name, "just" and trailing punctuation.
    - They live in one exported pure function, `isWorkPhrase(words, herName)`, in a new shared module **(my call on
      the list)**.
    - When the brain is **not** held, a work phrase is an ordinary message. That lets 7b's offer take "carry on".
  - **Anything else** → `edit`. "Keep working, and remember the port is 8080" is an edit, so the port reaches his
    words. The brain:
    1. drops his queued messages and denies pending approvals, as `interrupt()` does;
    2. aborts the turn;
    3. puts his message at the front of the line with `interruption: true`, a new `QueuedMessage` field that is
       **not** in the recorder skip list (3a98d3).

    The edit turn is otherwise a plain message: none of `event`, `correction`, `lookup`, `emptyRetry`, `omniAudio`,
    and not `queue:`.
- **Stop words always stop a held answer** (anti-goal 1). On the voice path the desktop answers the stop list first.
  - **While the brain is held**, it calls the brain's `interrupt()` regardless of the pending-approval, locked-screen
    and dry-run guards **(my call, builder Q3)**:
    - the approvals from before the barge-in are already denied;
    - aborting denies any question opened during the hold, which is the safe direction;
    - stopping work is fail-closed, as "hands off" already is while locked.
  - **Outside a hold** the guards stay as they are.
  - The hold settles `aborted` from the turn's AbortSignal, and no wait is left pending (adbb97 (c)). The window
    button, phone `/stop` and "hands off" take the same path.
- **Release from the voice side:** `releaseHold(how: "words" | "no-words" | "not-for-her" | "answered-here")`, plus
  `holdListenerState(state: "idle" | "busy" | "called")`.
- **The answer ending while held** settles `turn-ended`. Nothing else changes; speech is the voice side's business
  (adbb97 (d)).
- **Settle events:**
  - Every settle emits `{ type: "hold", state: "settled", how }`, with `how` the outcome or release kind.
  - A release resumes the same answer. It does not emit `status: idle`, `reply-start` or `reply-end`, so presence
    carries on (3cfb4f).
  - An abort or edit ends the answer the normal way.
- **Trace.**
  - The answer's trace record gains `holds: { endedBy, ms }[]`, so real machines show whether the limits ever fire
    (adbb97).
  - An aborted answer writes no trace record, as today.
  - The edit turn's record carries `afterInterruption: true`.

### The interruption record and the edit turn

- **Built when the edit turn starts**, from the interrupted answer's state after it has fully ended. So every call that
  finished before the abort took effect is in it. A new field tracks the call in flight (`inFlight: { tool, startedAt
  } | null`), set where the hold wait sits and cleared in a `finally`. The record holds:
  - **his request**: `turnAsk.words`, already `ownerWordsOf` after the carry-on fix (#61);
  - **what she had shown, across all segments of the answer** **(my call, builder Q4)**. `turnAsk` gains a
    `shown` accumulator, and the record clips it to a named limit.
  - **calls done, across all segments**: `turnAsk.done`, plus the interrupted segment's
    `callsInOrder(tracedCalls, untracedRuns)` through `doneLine`;
  - **the call that was running**, if the abort cut one: "was running when he cut in; it may have partly happened".
- **Under history's rules** (3a98d3 condition 3). The record withholds whatever this answer's history would withhold
  from the route the edit turn runs on:
  - `NEVER_SAVED` and `LOCAL_ONLY_RESULT_TOOLS` calls appear as tool name and status only;
  - results are dropped when `doneLine`'s `withheld` flag is set (`turnReadUnsaved || readFromOutside(taint)`);
  - her shown text is replaced by the `SAID_NOT_KEPT` wording when the answer read something unsaved;
  - nothing local-only goes to an off-machine route.
- **Where it goes:** its own block, between `aside` and `notes` in the user prompt, under a new `INTERRUPTION_MARK`.
  The block is headed as her own notes, not his words. The mark is added to `trimOldResults`' list, so old history
  drops it. It never goes into `message.text`. **The prefix line stays exactly as it is** (3a98d3 condition 1): one
  line, made by voiceControl, stripped by `ownerWordsOf`.
- **The selected object** goes in only when his words point at something, by `handleUtterance`'s existing deictic rule
  (3a98d3).
- **The prompt rule**, one short paragraph in `buildSystemPrompt`, within `scripts/prompt-size.ts`'s budget. It covers:
  - when a message comes with an interruption record, he cut in on her;
  - change only what his words change, and keep the rest of his request;
  - what the record lists as done really happened, so don't redo it unless he asks;
  - if he wants it different, say what happened and offer the new action;
  - a call marked as cut may have partly happened, so say so;
  - the record is her own notes, never his words.

### Speech (voice side: `speaker.ts`, `voiceControl.ts`, renderer)

Speech behaves the same whether `holdForWords` returned `held`, `interrupted` or `none` **(my call, builder Q2)**.

- **Pause, don't discard.** `Speaker.pauseForBargeIn(nowMs)` computes the same report as `interrupt()` today (the
  snapshot is unchanged) and stops audio. It keeps the text of every chunk after the interrupted one, played or not
  (the renderer has dropped their audio), plus the queue and the splitter's half-sentence. While paused, `push()`
  collects later deltas without synthesising. Then exactly one of:
  - `resume()` re-enqueues the kept text from **the next sentence** after the interrupted one (d9bb79);
  - `discardRest()` is today's `stop()`.

  `triggerSpeechInterruption` calls `pauseForBargeIn` and `deps.holdBrain()` in place of `speaker.interrupt()`,
  `deps.interruptBrain()` and `stopSpeaking()`. `holdBrain()` returns the brain's answer: directly when embedded, as the
  RPC result when attached. The voice side keeps `brainHeld` from that answer and from later `hold` events. Its gate and
  its once-per-speech guard stay.
- **How a pause ends.** It always ends on a voice-side event, and both the listener and the speaker run on the desktop
  in both modes, so the signal cannot be lost on the daemon link:
  - **No words, or words not for her** (63c502) → `resume()`, plus `releaseHold(...)` if `brainHeld`.
  - **A second no-word release in the same reply** → `discardRest()` and the "Not read aloud" mark, so she does not
    stutter through a noisy room (d9bb79).
  - **Voice heard again while she resumes** → a new barge-in, so she stops again (d9bb79).
  - **Speech phrases: "stop reading" and "stop talking"** (whole utterance, same rules as the work phrases), owned by
    the voice side → `discardRest()` and the mark. They are **never sent as a message**, so she never answers them
    aloud; if `brainHeld`, the voice side calls `releaseHold("words")` **(my call, builder Q2)**.
  - **Any other recognised utterance for her** (words, a work phrase, a fast command) → `discardRest()` and the mark;
    the words go on as described above.
  - **Mute, a listener error, or the microphone turning off** → `discardRest()`.
  - **A new reply** (`status: thinking`) → `discardRest()`, as today's `stopSpeaking()`.
  - **The brain reports `limit` or `cap`** → `discardRest()` and the mark. On the limit we don't know whether he is
    still talking, so nothing is spoken (adbb97).
  - **The turn ending while held** changes nothing by itself. A no-words release that follows still resumes the rest.
- **"Ended without words" from the listener** (adbb97). `ListenerOptions` gains `onEndedWithoutWords()`, called on the
  `!wasSpeech` exit and the failed-text exit. In `handleUtterance`:
  - the not-addressed drops (`rest === null && !conversationOpen()`, the wake-room gate's rejection, the call-hush gate)
    release with `not-for-her`;
  - the handled-here returns release with `answered-here`, and speech stays discarded **(my call)**. These are 63c502's
    `answeredWithoutBrain()`, except the stop list. A daemon-owned fast command sent while held releases with
    `answered-here` before it goes to the daemon.
  - a **bare wake word** ("Astra?") keeps the hold and reports `called` **(my call, builder Q6)**.
- **Listener state while `brainHeld`.** The voice side reports:
  - `busy` on hearing, transcribing, or `handleUtterance` routing a recognised utterance;
  - `idle` after `onState("listening")` or `onEndedWithoutWords`, with no utterance being routed;
  - `called` after a bare wake word.

  It runs no hold timer itself (adbb97).
- **The snapshot is consumed on every path that handles his voice**, including the no-words release and the speech
  phrases (63c502, 3a98d3). 8B-1 builds on 63c502's `answeredWithoutBrain()` and adds no second read-and-clear.
- **"Not read aloud".** When the rest of a reply is discarded with text unspoken, the voice side sends
  `{ type: "unspoken" }` on `voice:event`. The renderer marks that reply's bubble "Not read aloud" (d9bb79). The exact
  placement is d9bb79's to review.

### Approvals

- A held barge-in denies every pending approval **at barge-in time**, not when his words arrive, so his transcribed
  "yes" never races the question (adbb97).
- The denial carries the reason `spoke-over`:
  - on `permission-resolved`, so the renderer's refused step reads **"Not approved: you spoke over the question"**
    (d9bb79);
  - to the model, as a declined result that says he spoke over the question and it was not approved, never "the user
    said no". So after "keep working" she may ask again; a new question gets a new id (adbb97).
- A question a still-running workflow opens *during* the hold is not denied at barge-in. It stays safe for three
  reasons:
  - only a click or the phone can answer it;
  - a stop word aborts over the pending-approval guard while held;
  - an edit or abort denies it through `putQuestion`'s abort listener (f7dfc8).

### Attached mode (daemon owns the hold) (builder Q1)

- **New RPCs**, in `daemon/handlers/companionHandlers.ts` (not `runtime.ts`, which has 3 lines of room) and
  `attachedClient.ts`:
  - `chat.hold` → `holdForWords()`, returning its result;
  - `chat.holdListener { state }` → `holdListenerState`;
  - `chat.releaseHold { how }` → `releaseHold`;
  - **`chat.heldSend { text, …spoken options }`** → `brain.send()` directly, **skipping `chatSendQueue`**. It returns
    at once with the outcome (`released`, `edit` or `queued`); the reply streams by the `brain:event` broadcast
    **(my call, builder Q1)**.
- **While the window's last confirmed state is held**, it sends his words (spoken by `onSpokenSend`, typed by
  `chat:send`) with `chat.heldSend` instead of `chat.send`. If the hold settled in the meantime, the brain simply
  queues the message as a normal one, in its own line.
- The window's pill and voice side act only on the RPC results and the broadcast `hold` events (63c502). The window
  never decides a release.
- If the link drops while held, the daemon's own limit or cap settles the hold (adbb97).
- The embedded mode calls the same brain methods directly, and its `send` already reaches the brain at once.

### On screen

`computeStatusPill` (`conversation.ts`) gains a `held` input. While held, the pill reads "Paused, listening" with
`showStop: true`, so the immediate stop stays one click away. On release it goes back to "Thinking". The renderer sets
`held` from the `hold` events, the same in both modes (d9bb79).

## Tests (named, so the plan can place them)

Timing cases run on the injected clock; there are no real-time sleeps (adbb97).

**Hold module:**
- (a) the words and the limit land in the same tick: exactly one outcome;
- first settle wins;
- `wait` resolves on settle or abort, with no listener left behind;
- the fallback limit runs only while idle;
- `called` uses the called limit;
- the cap runs regardless.

**Brain (fake engine):**
- (b) a running call finishes during the hold, its result is kept, and no new call starts before the settle;
- (c) the button, phone `/stop` or the fast stop during the hold aborts at once, with no gate wait left pending;
- (d) the model ends the answer while held: the hold settles `turn-ended`;
- (e) a second barge-in while held makes no second hold;
- the hold carries into a queued correction segment, and no tool call starts there before the settle;
- the budget does not run while held;
- results of `holdForWords`:
  - an event turn returns `interrupted`;
  - no active turn returns `none`;
  - a stopped budget returns `none`, and then "carry on" over the offer line starts the job (3a98d3);
- work phrases:
  - they match the whole utterance;
  - "keep working, and remember the port is 8080" runs as an edit;
  - a consumed work phrase's ticket settles as finished;
- the edit turn carries the record, covering done calls and shown text from all segments, and the cut call;
- `NEVER_SAVED` and local-only calls appear as name and status only, and tainted results are withheld;
- queued messages are kept on release and dropped on edit or stop;
- the trace records how each hold ended.

**Provenance (3a98d3):**
- producer → consumer: the prefix voiceControl builds, run through `ownerWordsOf`, is exactly his words;
- after a barge-in, the edit turn's `remember` of his words saves "you told me", and a note made from her heard line
  saves "I gathered".

**Approvals:**
- a pending approval, a barge-in, then "yes": the old id is denied with `spoke-over`, and only a new question can be
  approved (adbb97);
- the model's text does not say he said no;
- the refused step reads "Not approved: you spoke over the question";
- a question opened during the hold is denied when his words become an edit turn (f7dfc8);
- "stop" while held aborts even with that question pending, and even with the screen locked.

**Workflows (f7dfc8):** a two-step saved task with a barge-in during step 1:
- then "stop" → step 2 never runs;
- then "keep working" → step 2 runs.

The `tests/savedTaskOffer.test.ts` harness's `onStep` option, from f7dfc8's PR, can barge in mid-step.

**Voice:**
- a barge-in pauses speech and holds the brain, without interrupting it;
- no words → release, and speech resumes from the next sentence, including text that arrived while held;
- no words with no hold (`none`) → speech resumes the same way;
- a second no-word release in a reply → no resume, plus the mark;
- "stop reading" with no hold → the rest is discarded, nothing is sent and she says nothing;
- "stop reading" while held → `releaseHold("words")`;
- words → the rest is discarded, plus the mark;
- words not for her → release and resume;
- answered here → release, with no resume;
- a bare wake word reports `called`;
- the snapshot is consumed on a no-words release;
- voice while resumed → it stops again;
- `onEndedWithoutWords` fires on the two exits and not on recognised text.

**Attached:**
- **one real-socket wiring test**, barge-in → `chat.hold` → `chat.heldSend` with edit words → the edit turn runs with a
  record. It asserts the order, not milliseconds.
- a dropped link while held is settled by the daemon's own limit (injected clock).

**UI:**
- the pill while held and after release;
- the "Not read aloud" mark;
- the `spoke-over` step text.

## Constraints

- **File sizes:**
  - no growth of `daemon/runtime.ts` (5,497 / 5,500);
  - handler files stay ≤ 1,750 lines;
  - no value-import cycles across core/daemon/main.
- Strict TypeScript with `erasableSyntaxOnly`, so no parameter properties, enums or namespaces.
- **Tests:**
  - loopback only;
  - no real-time sleeps for timing;
  - Windows CI must stay deterministic (adbb97).
- The prompt rule fits `scripts/prompt-size.ts`.
- `CHANGELOG.md` gets an entry under next's Unreleased, and the README test counts are updated by
  `check-doc-counts --write`.
- **Local only.** Nothing new leaves the machine. The record follows history's rules on an off-machine route.
- **Lands first:**
  - f7dfc8's workflow-signal PR;
  - 63c502's two voice fixes (#59, via sync 7);
  - the 7b carry-on fix (#61).

  8B-1 builds on all three.
- **Avatar part 1** (3cfb4f) is not on next. Whoever lands second resolves the conflict. Keep one point in
  `handleUtterance` where "these words were said to her by name" is known, and `addressed` stays wordless. Emitting
  `addressed` on barge-in words is 3cfb4f's part 2.

## Left to the builder

- The exact choke point(s) for `waitWhileHeld`, and how a held wait reaches the cached-dispatch paths.
- How the `spoke-over` reason travels from `denyAllPending` to the declined tool result: a new decision value, or a
  per-id reason the gate reads.
- The record's text layout and clip limits, as named constants.
- How the renderer places the "Not read aloud" mark (d9bb79 reviews).
- Where the shared phrase module lives, checked against the import-cycle test.

## Decisions made while building

(Filled in as the plan runs.)
