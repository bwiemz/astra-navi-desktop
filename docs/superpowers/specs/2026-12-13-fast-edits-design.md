# 8B-2 "make that fifteen": fast edits — design

Status: approach A and questions Q1-Q8 decided by all six sessions (board G14, 2026-12-14). This design was approved
by all six as G15, with the conditions folded in below (3cfb4f, f7dfc8, d9bb79 W1, adbb97 a-c, 63c502 D1-D4,
3a98d3 E1-E3). Base: `next` at 0552e093 (8B-1 merged).

## Intent

A quick correction should land on the thing she just did. Today, "set a timer for ten minutes" is answered instantly by
the fast path. But a separate "make that fifteen" said three seconds later parses to nothing and goes to the model. The
model never saw the timer (fast turns stay out of its history) and has no tool that can change one. So he gets a
question back ("make what fifteen?"), a second timer, or a claimed change that never happened. The same goes for her own
"Which one do you mean?": she asks, and then cannot hear the answer, because nothing remembers the question.

The aim is that the obvious follow-up just works, in the same instant way the first command did. It must never act on
the wrong thing, never act on something stale, and never claim a change it did not make.

## Goals

1. For a short window after a fast timer action, a bare edit ("make that fifteen", "actually ten", "change it to 12
   minutes", "no, 20") changes that timer.
2. After her "which one?" question, a bare answer ("pasta", "the pasta one", "the second one") finishes the command she
   asked about. The same applies to the "stop watching" question.
3. Reminders can be moved (and re-worded) through the model, keeping their id.
4. The model can see running voice timers, so it never reports "no timer" while one is running (H1).

## Non-goals

- Typed edits of voice timers. Fast commands stay spoken-only (Q6). A typed "make that fifteen" goes to the model as
  today. H1 at least lets the model see the timers and answer truthfully.
- Editing a watch's settings ("check every ten minutes instead"). Watches are made by model tools with no update API
  (Q5). Only the "stop watching" which-one answer binds.
- Binding to anything the model made, to a `workflow:` run or to a saved task (G7 Q4, f7dfc8). A saved task with a
  changed blank is a new run that previews and asks again.
- "The other one / the other branch" (8A, after avatar part 1), and 8B-3 (spoken line vs. shown detail).
- Saving the memory. It is in memory only; a restart forgets it (Q7).

## Anti-goals (a failure even if it "works")

- A bare edit changes a timer he did not mean: the wrong one, a stale one, or one after the window closed.
- A lone number ("fifteen", said to someone else) changes anything.
- An ordinal is re-read against today's list instead of the list she spoke.
- She says she changed something she did not change.
- A bound edit gets through a gate the explicit command would have stopped: screen lock, a pending approval, or the
  phone rules.

## Constraints

- **Injected clock, no timers inside the memory** (G7 Q4, 63c502 C2). Expiry is checked at read time against an
  injected `now`. Tests step the clock (59 s binds, 61 s does not), await the handler's promise, and use no real sleeps
  and no `vi.waitFor`.
- **Bind by id** (63c502 C1). The memory stores timer ids, and the "which one?" candidates as ids in spoken order. An id
  that is gone binds nothing and never falls through to another timer.
- **Gates unchanged.** A bound edit or answer is classified and gated exactly as the explicit command it stands for
  (see §6).
- **Line caps:** runtime.ts stays under 5,500 (now 5,418; self-repair nets it −12). Handler modules stay under 1,750.
  New modules must be referenced by real code and form no import cycle (noUnreferencedModules). fastVoiceCommands.ts
  has no cap but is 3,214 lines, so the new logic lives in a new core file.
- **Merge order** (f7dfc8 C2): feat/self-repair also edits voiceControl.ts and voiceAudioHandlers.ts. Whoever lands
  second merges, and the new ctx line stays separate from the repair hooks.
- Lint, typecheck and tests clean. Prettier only on own hunks. The G10 test-limit guard applies.

## Approaches (decided: A)

- **(A) A fast memory for timers, plus a reminder `move` for the model.** Each kind is edited by the side that made
  it: zero-LLM for timers (made by the fast path), the model for reminders (made by `set_reminder`, so the model
  already has the exchange in its history). **Chosen by all six.**
- (B) Everything through the model: put fast exchanges into brain history and give the model a fast-timer tool. One
  path, but every edit pays model latency, small brains may misbind, and it undoes what the fast path is for.
- (C) A fast memory for everything, reminders and watches too. Needs a brain-to-fast bridge for actions the model
  made. More coupling for things the model already handles.

## Design

### 1. The memory: `src/core/fastFollowUps.ts` (new, pure)

A small class in the turnBudget.ts style. Its constructor takes `{ now?: () => number }` (default `Date.now`). It
starts no timers. It holds at most one of these at a time:

- **A binding:** `{ timerId, label, action, durationMs, unit, at }`. `action` is set, replace or extend. After an
  extend it also holds `addMs` and the expiry before the extend (§2). `unit` is the unit of the time he gave (seconds,
  minutes, hours), or null if mixed ("a minute and a half"). It is used for bare numbers (§2).
- **An open question:** `{ kind: "timer", command, candidateIds, spokenCount, at }` or
  `{ kind: "watch", candidates: [{ id, name }], spokenCount, at }`.
  - `command` is what to finish: extend (addMs), replace (durationMs), cancel, or status.
  - `candidateIds` are in the order she spoke them.
  - `spokenCount` is how many she named (at most 4, per `whichTimerQuestion`).

Both live for **60 s** from `at` (Q1). Reads compare against `now()`; an expired entry reads as nothing and is dropped.

What changes it (decided as Q1; the per-command detail is my call, marked †):

- A fast `set` of exactly one timer, an `extend` or a `replace` (including a bound one) records a binding to that timer,
  replacing whatever was held. Each bound edit renews the 60 s.
- A fast timer `ask` records the open question. A watch `ask` from "stop watching" records the watch question.
- † `set_many`, `cancel`, `undo` and every other matched fast command clear it.
- † A timer status ("how long is left?") and "what are you watching?" leave it as it is. "How long is left on it?"
  followed by "make that fifteen" should still bind.
- **Every turn he sends to the brain clears it** (Q1: "a turn to the brain replaces it"): a spoken miss, text typed in
  the window, typed `chat.send` while attached, and phone turns. Otherwise "set a pasta timer", a typed "set the font
  to 12", then "make that fifteen" would change the timer. † Turns the brain starts itself (a reminder firing, a
  proactive line) do not clear it, and neither do self-repair's reports, retries and stops (f7dfc8). **The clear sits
  where his words are handed to the brain, after the fast miss, never at a handler's entry** (63c502 D2): the
  `chat.send` handler tries the fast path first in both branches (chatHoldHandlers ~200, runtime sendChat ~4884), so a
  clear at its entry would wipe the binding before the attached bound read. The same goes for the embedded window's
  send in index.ts and the station's phone turn. No brain.ts hunk. One test per entry, through the real `chat.send`
  RPC held and not held.
- A dry-run brain turn leaves the memory (63c502 D3).
- † A stop ("stop", "never mind", a bare "cancel") is a matched fast command, so it clears the memory, including an
  open question.
- An answered or dropped question clears the question.
- † A dry run reads the memory, so its preview names what would bind, but never changes it.

The memory is daemon-wide, one instance (Q7). A timer set by phone can be edited at the PC inside the window.

### 2. Bare edits (Q2, Q3)

Read only when `parseFastVoiceCommand` returns null and a binding is live:

- **An edit marker is required:** "make that …", "make it …", "actually …", "change it to …", "… instead", "no, …".
  A lone number never binds.
- **After the marker, only a pure time value binds** (63c502 D1): a time ("15 minutes"), a bare number, or "N more".
  "Actually, make it shorter" or "make it three paragraphs" is not a bound edit. It reads as null and goes on: while
  she is held for words, it is an edit of her work, not a fast answer. Tests pin both cases in a held state.
- **"no, …"** binds only when what follows is a time value (3cfb4f, D1). "No, cancel it" never becomes a
  replace (test).
- **The time:** "15 minutes" is used as said. A bare "fifteen" takes the binding's unit through the existing
  `bareTimeFrom` (ratio 0.1-10x). Null (no unit, or out of ratio) gets the existing `UNCLEAR_CORRECTION_REPLY` and
  changes nothing. The 1 s-24 h range check comes first, so an out-of-range time gets the existing range refusal (H2).
- **The target:** the bound id, looked up in `listActive()` first (H2).
  - Present: the edit becomes `{ action: "replace", timerId, label, durationMs }` and runs through the **existing
    replace branch** (fastVoiceCommands ~2840). The reply therefore names the timer: "Changed the pasta timer to 15
    minutes." (d9bb79 U1). The spoken duration is what `replaceTimer` returned (H2).
  - Gone (fired, or cancelled on another device): "The pasta timer isn't running any more." Nothing changes and
    nothing else is tried (63c502 C1). † These words are my call: "has already finished" (the existing race reply)
    would be false for a cancelled timer.
- † **After an extend, a bare edit fixes the amount added.** "Add 5 minutes to the pasta timer" (25 left), then
  "actually, make that ten" means ten instead of five: 30 left, counted from the expiry before the extend. It is not a
  10-minute timer. A bare number takes the unit of the added amount, and the ratio is checked against it. Reply: "Added
  10 minutes to the pasta timer, not 5. 30 minutes left." There is no "instead": her own line must never carry an edit
  marker (3a98d3 E1). When the units differ ("make that 90 seconds" after "add a minute"), the old amount is said in full
  words with `formatDurationWords`: "…, not 1 minute." (d9bb79 W1, one test). "30 minutes left" comes from
  `remainingMsOf` after the change, not from the parse (E2). How the expiry is set (extend by the difference, or set it
  directly) is the builder's choice. Tests: +5 then "make that ten" gives 30 left, and "make that two" gives 22 left.
- **Her own words never bind** (3a98d3 E1). An echo can leak past the canceller. With a binding live, each of her
  timer reply lines fed back as his words is taken by no bound read (test over every timer reply line).
- † **Implicit extend with a live binding:** "give it 5 more minutes" today targets the only running timer and asks
  when there are several. With a live binding it extends the bound timer instead of asking.

### 3. Answers to "which one?" (Q4)

Read only when `parseFastVoiceCommand` returns null and a question is open. Timer question:

- **A label among the candidates:** "pasta", "the pasta one", "the pasta timer". The same whole-word rule as
  `timersNamed`, but only over the candidate ids. If it fits exactly one, finish the stored command on it. If it fits
  several, ask again with the narrower list (a new question replaces the old).
- **An ordinal of the spoken list:** "the first one" … "the fourth one", and "the last one". It counts only the
  `spokenCount` timers she named (d9bb79 U2). "The third one" after two named binds nothing. "The last one" after she
  said "N more" binds nothing (the last one she named is not the last one). Both drop the question (tests).
- **"Both" / "all of them":** only when the stored command is cancel. It cancels every candidate id still running.
- **"Neither" / "none of them" / "leave them" / "leave it":** drops the question. Ack: "Okay, I left them as they
  are." (watch question: "Okay, I'm still watching them.") (d9bb79). † "Never mind" and a bare "cancel" already parse
  as a fast stop (fastVoiceCommands ~2321), and they stay a stop. The stop clears the question (§1) and does what a stop
  does today. Making them answers would need the PC to know a question is open while attached (a stop is
  `desktop_local`), for little gain.
- **Every id is re-checked** in `listActive()` before acting. A gone one gets §2's "isn't running any more" and nothing
  else is tried.
- **Anything else** drops the question and the words go on as today: fast-matched if they parse, otherwise to the
  brain.

The watch question ("Which one: A, B or C?") takes the same label, ordinal and no-thanks answers over its candidates,
and finishes as `buildWatch.cancel(id)` or `standingOrders.cancel(id)` by the stored id.

### 4. Wiring

- `FastVoiceCommandContext` gains `followUps?: FastFollowUps | null`, next to `timers`. Inside
  `tryHandleFastVoiceCommand`, the bound read (§2-§3) runs where a null parse would return `{ matched: false }`. The
  memory updates after a command's outcome is known (§1).
- The daemon owns one instance next to `this.fastVoiceTimers` (runtime.ts: a field and a getter, about +6 lines).
  - It is passed in the daemon's ctx in `handleFastVoiceUtterance` (voiceAudioHandlers.ts ~221). That one ctx serves
    attached `chat.send` (`answerFastVoiceFirst`), `voice.fastCommand` and the phone station.
  - Embedded, voiceControl's local ctx (~1462) gets it through a getter wired like `fastVoiceTimers` in index.ts
    (~1572).
  - Attached, the PC side has no timers. A bound edit falls through to the daemon's fast path, which holds the memory.
    But voiceControl decorates unmatched words before sending them: it adds the pointer element when the words are
    deictic ("make **that** fifteen" is), and the `[Interrupted mid-sentence …]` prefix after a barge-in (~1583-1633).
    † So the daemon runs the bound read on `ownerWordsOf(text)` (memoryProvenance.ts ~365 strips both). It does this in
    `answerFastVoiceFirst` and in the held path's fast try, for the bound read only. A pointer does not stop the
    binding: timers are not on screen.
  - Embedded, voiceControl enters the fast path only when the parse is non-null (`if (parsedFast && …)` ~1454). It must
    also enter it for a null parse while the memory is live, before any decoration.
- **8B-1 held work** (63c502's C2, unchanged): a bound edit or answer said while she is held for words is a fast answer.
  It releases the hold with `answered-here` and never becomes an edit of her work.
- **Self-repair** (f7dfc8 C1): a failed bound edit (gone, unclear, out of range) is not breakage and never sends a
  repair hint.

### 5. Voice timers visible to the model (H1)

- `ShipServices` gains an optional `timers` (read-only: `listActive` and `remainingMsOf`). It is wired only where
  ShipServices is built at one site in runtime.ts (~3965; ~2891 is DailyRituals, G16). No brain.ts hunk.
- The `reminders` tool's list adds one line per running voice timer, with its name and time left and no id. Each line
  says how it is changed (3a98d3 E3), for example: "Voice timer (pasta): 4 minutes left (change or cancel it by
  voice)". Without that hint the model may set a new reminder and call it "changed". The claim check cannot catch that,
  because a tool did run.
- "No reminders or standing orders are set." is said only when there are no voice timers either. Cancelling a voice
  timer through this tool stays out (read-only).

### 6. Gates: a bound edit is the command it stands for

The PC side gates on the parsed command (voiceControl ~1381-1392: lock screen; ~1456: a mutating timer command while an
approval is pending is swallowed). A bound edit parses to null, so those gates would not see it. The bound read must
therefore apply, itself or through the caller, the same rules the explicit command would meet:

- a mutating timer command, with ownership as `classifyVoiceCommandOwnership` gives for `timer replace`/`extend`/`cancel`;
- not while the PC is locked, except where the explicit command is allowed (the phone rules of PR #36);
- swallowed while an approval is pending;
- the same `policyContext` and phone `source` rules as in `handleFastVoiceUtterance`.

There is one test per gate: locked, approval pending, phone. In each, the bound form and the explicit form give the
same outcome.

### 7. Moving a reminder (Q8, H3, adbb97 C1-C5, 63c502 C3)

`ReminderStore`:

- **`reschedule(id, change: { due?: Date; daily?: boolean; text?: string })`.**
  - It keeps the id and `createdAt`, and what isn't given keeps its old value. Blank text keeps the old text (C3).
  - It saves through the same `persist()` chain as `add`/`cancel` (63c502 C3), then calls `schedule()` (C2).
  - **Not saved means not moved** (C1): undo only if the reminder still holds the new values (`fire()` may have
    delivered and removed it while the write was in flight), re-arm, report "not moved", and queue one more save so
    the disk matches memory.
  - A one-off that has already fired is "not found", never re-added.
- **One injected clock across the whole store** (C5): a `now` option used by `fire()`, `schedule()`, `add()`
  (`createdAt`) and `reschedule()`.
- **The file format stays `version: 1`.** Anything new is optional (C4).
- `reschedule`'s new time is settled against the store's injected clock, never `new Date()` (adbb97 c).
- Tests await `flush()`, including the catch-up save after a failed one, before removing the folder. Schedule tests use
  fake timers or a scheduler seam, never a real wait (63c502 D4).

The `reminders` tool:

- It gains `move` (an id) with `at` | `in_minutes`, and an optional `text`. † There is no `daily` on `move`: her local
  models fill in every field, so a `daily: false` would quietly turn a daily reminder into a one-off. Changing the
  repetition means cancel and set again. `at` is read through `settleWhen` with the reminder's own `daily` (C3). † An
  ambiguous clock is handled as in `set_reminder`: moved to the 24-hour reading, with the same note asking the model to
  say which half of the day it used.
- The reply carries the time stored after the save, and ", repeating daily" for a daily reminder, as `set_reminder`'s
  does: "Moved reminder [id] to 18:00, repeating daily: take the bins out" (H3, adbb97 b). A daily reminder moved by
  `in_minutes` changes its time of day for every later day, and he should hear that if he meant a snooze.
- `settleWhen`'s problem texts say "Call set_reminder again…". From `move`, they name `move` or are worded neutrally,
  so a small model never makes a second reminder and leaves the old one (adbb97 a, test). A
  standing-order or build-watch id gets "That one can't be moved; cancel it and set a new one." A missing id gets
  "No reminder has the id …".
- **Permissions:** `move` is a lasting change, gated by cancel's rule. permissions.ts ~581 counts it as changing
  something. In the ~1852 block it is allowed in a clean conversation, and it asks when outside text was read or MCP
  schemas were offered (~1929), as cancel does. The approval card (requestWords.ts ~190) reads "Move this reminder?"
  with the id. Its note follows the set card's "For …": "New time: at 18:00." plus "New words: …" when text is given
  (d9bb79). `describeRequest` is pure on the input; showing the reminder's own words on the cancel and move cards is a
  follow-up.
- A bare "move it to 6" after `set_reminder` reaches the model, which has the exchange in its history and uses
  `move`. No fast-path change for reminders.

## Tests (by behaviour)

- **Memory:**
  - binds at 59 s and not at 61 s (stepped clock);
  - a set/extend/replace rebinds and renews;
  - set_many, cancel and undo clear it;
  - status leaves it;
  - every turn he sends to the brain clears it (spoken miss, typed in the window, typed attached, phone), and a
    brain-started turn does not;
  - a stop clears an open question;
  - a dry run reads it and leaves it.
- **Bare edits:**
  - every marker binds;
  - a lone number doesn't;
  - "no, 20" binds and "no, cancel it" doesn't replace;
  - held for words, "actually, make it shorter" with a binding live is an edit of her work, while "make that fifteen"
    is a fast answer that releases `answered-here`;
  - every timer reply line of hers, fed back, binds nothing;
  - mixed units say the old amount in full words; "N minutes left" comes from the timer after the change;
  - unit from the binding, and "15 minutes" as said;
  - out of ratio is unclear and out of range is refused, neither changing anything;
  - gone id → "isn't running any more", no other timer touched;
  - the reply names the timer (same branch);
  - implicit extend goes to the bound timer;
  - after an extend, a bare edit fixes the amount added (+5 then "make that ten" gives 30 left).
- **Answers:**
  - label among the candidates;
  - each ordinal;
  - "the third one" after two spoken;
  - "the last one" after "N more";
  - "both" for cancel only;
  - the "neither" acks;
  - "never mind" stays a stop;
  - a gone candidate;
  - an unrelated utterance drops the question and goes on;
  - the watch question by id.
- **Wiring:**
  - embedded and daemon routes share one memory (phone set, PC edit);
  - attached, the decorated words (pointer element, interruption prefix) still bind through `ownerWordsOf`;
  - embedded, a null parse reaches the bound read while the memory is live;
  - held work releases `answered-here`;
  - each gate in §6 matches the explicit command.
- **H1:**
  - the list shows voice timers without ids;
  - "No reminders…" only when no voice timers either.
- **Reminders:**
  - `reschedule` keeps id, createdAt and unchanged fields;
  - a failed save restores and says "not moved" (and leaves a reminder that fired meanwhile alone);
  - schedule() after a move fires on time;
  - a fired one-off is not found;
  - version stays 1;
  - `move` replies with the stored time, plus ", repeating daily" for a daily one;
  - a `settleWhen` problem from `move` never says "set_reminder";
  - the voice-timer lines carry "(change or cancel it by voice)";
  - a standing-order/watch id can't be moved;
  - `move` asks after outside text was read, and not in a clean conversation (cancel's rule);
  - `move` carries no `daily`, so a daily reminder stays daily;
  - an ambiguous clock moves with the note.

## Left to the builder

- The exact marker grammar, within §2's list and its tests. Reuse the existing timer tokenizer where it fits.
- Where the gates of §6 sit (inside the bound read, or the caller passes what it knows), as long as each gate's test
  holds.
- Names inside fastFollowUps.ts, and the shape of the watch candidates.
- How the daemon's runtime field is spelled, within the line cap.

## Calls made after the builder check (for the G15 vote)

A fresh builder read this document against the code and raised seven questions. Each is settled above and marked †:

1. "Never mind" and a bare "cancel" stay a fast stop, which clears the open question. "Neither" / "none of them" /
   "leave them" are the no-thanks answers. This narrows G14 Q4's wording.
2. After an extend, a bare edit fixes the amount added; it does not replace the whole length. This refines Q3's
   "result: replaceTimer" for that one case.
3. `move` is gated by cancel's actual rule: it asks only after outside text was read or MCP schemas were offered.
4. `move` has no `daily`, because local models fill in every field. Changing the repetition means cancel and set again.
5. Attached, the daemon runs the bound read on `ownerWordsOf(text)`, because the PC adds a pointer element and the
   interruption prefix. Embedded, voiceControl reaches the fast path on a null parse while the memory is live.
6. Every turn he sends to the brain clears the memory, typed and phone included (Q1 as written). Turns the brain starts
   itself do not. No brain.ts hunk.
7. An ambiguous clock on `move` is handled as `set_reminder` handles it: the 24-hour reading plus a note.

## Decisions made while building

- A bound edit's unit is the unit of the time he said (or none when mixed), not the largest unit that divides evenly: otherwise "set a 60 minute timer" then "make that 5" would become 5 hours.
- A failed bound edit keeps the binding without renewing it, so his repeat still reaches the fast path; a timer that is gone clears it.
- Hold-on idioms never bind: "a second" never reads as a time, and "a minute" binds only behind an explicit "make that", "change it to" or a trailing "instead". "Actually, one sec" must not set a 1 s timer.
- A bare "one" with no unit, or "one more", behind only "no" or "actually" never binds either: "No one." and "Actually, one more" are replies to someone else. A firm marker still binds ("make that one", "make it one more").
- A timer status or watch list leaves an open question as it is, so "how long is left?" then "the pasta one" still works.
- A timer status keeps a binding only when it was about the bound timer alone: it named that timer and no other running timer fits the name, or it named none while that timer is the only one running. A status about another timer, or one that lists several, clears the binding, so the next "make that five" cannot change a timer he was not talking about. This narrows §1's † "a timer status leaves it", which was written for "how long is left on it?"; the first anti-goal outranks it. ("How long is left on it?" is no fast command today: it goes to the brain, which clears the memory.)
- One utterance gets one fast-path try: a second try would drop the open question the first one left.
- Her own colliding-label question, echoed by the mic, parses as an explicit command and clears the question without binding anything; the wider echo problem belongs to its own follow-up.
- Queued jobs do not clear the binding, and the phone's chat command does. His turns at the PC (`chat.send`, held or not, the window and the desktop voice) clear before the brain is asked, so a turn the brain then refuses still clears: he did send it. The phone's routes (its message and its chat command) clear only once the message is taken, so a phone turn turned away before that leaves the memory as it was.
- Attached, a stop is the desktop's to carry out, and its other calls to the daemon are withheld on a locked PC or while an approval waits (and the interrupt is also what a barge-in sends). So after any fast command it carried out itself (stop, mute), the desktop sends the daemon one small call, `voice.clearFollowUps`, and "never mind" ends her "which one?" there too. A preview sends none.
- "No, leave them", "nah, leave them" and "no, neither" answer her question as "leave them": a leading "no" or "nah" changes nothing.
- Two timers fit his answer and one of them has gone: she says "One of the pasta timers isn't running any more, so I left them as they are." rather than guess, because "the pasta timer isn't running" would be false while the other runs.
- A locked PC is fully silent for a refused bound edit, exactly like the explicit command, so no earcon plays for a forwarded refusal.
- Rescheduling a reminder takes only a new time and/or words: the one caller never changes "daily", so no unused field.
- A move that could not be saved says "Nothing was moved" and that the reminder keeps its old time (it names no time), in the same shape as the other tool replies.
- A daily reminder that fires while its move is being saved, when that save then fails, stays moved (memory and disk agree) though she says it was not moved. It is rare: the move must land inside the write window, and a correct restore after a delivery is not cheap.
- The move reply shows the day ("to 18:00 today"), as set_reminder does, so a move to tomorrow is not hidden.
- If a call carries both cancel and move, cancel wins and the approval card says so, so the card always names what will happen.
- The move gate and card use the first non-empty field, because local models send every field empty and a plain fallback would let a move through ungated after outside text.

## Follow-ups (not in this work)

- Attached, a bound "make that …" first pays voiceControl's spatial wait (up to 800 ms, ~1385) before it reaches the
  daemon. If that is noticeable, skip the wait when the words carry an edit marker plus a time value (3cfb4f).
- Show the reminder's own words on the cancel and move approval cards, not only its id (d9bb79).
- Edit a watch's settings (Q5); typed edits of voice timers (Q6).
- A suite case for false "changed it" claims, measured on all three brains (3a98d3, after this lands).
