# Personal Vocabulary (D1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** He teaches her words in settings: his misheard spoken words are corrected to the term before her brain and window see them, and her voice says the term his way, with every command gate, echo check and permission left on the raw words.

**Architecture:** A pure matching module (`src/core/vocabulary.ts`) and a save-guard module (`src/core/vocabularyGuards.ts`) feed three users: voiceControl (correction after the raw gates, echo checks on both forms), the Speaker (say-as on the synthesizer text only) and a new settings handler module (add, forget, Listen). The table is the sealed config field `voice.vocabulary`, which only two core functions may change: `ConfigStore` keeps it through every other write (G39). `heardRaw` rides beside the corrected words to the brain and the turn trace, embedded and attached.

**Tech Stack:** TypeScript (strict), zod, Electron IPC, Vitest, `Intl.Segmenter`.

**Spec:** `docs/superpowers/specs/2026-12-15-personal-vocabulary-design.md` (G39 votes folded in). Read it first; it is the authority. Where this plan and the spec differ, the spec wins.

**Branch:** `feat/personal-vocabulary`, started from `docs/personal-vocabulary` (origin/next d5027560 plus the spec and plan), in its own worktree. One PR into `next`, carrying the spec and plan. Voted in G39 by 5f0faf and 3a98d3, with their additions folded in.

## Global Constraints

- Gates run on raw words: no gate in `handleUtterance` is moved, and nothing before the correction point reads corrected text except the two echo checks (spec Design steps 1-2).
- Say-as changes only the text handed to the voice engine (`synthesize`, or `synthesizeStream` gathered into one chunk, R8); subtitles, the reply, the read-back, the `audio` event's `text` and barge-in reports keep the term (condition (vi)).
- No correction over a read-out (`overReadOut`), and never of screen, page, clipboard or read-out text (D-4, 3a98d3).
- `heardRaw` is never put in her prompt.
- Limits: term 1-40 chars, 1-5 heard-as forms of 1-40 chars, sayAs 1-60 chars (all after trim), at most 200 entries, no control characters or line breaks in any field.
- Entries are only added through `addVocabularyEntry` (core), reached from `settings:vocabulary-add` (embedded) or the daemon's `vocabulary.add` (attached); it stamps `id`, `addedBy: "settings"` and `addedAt`.
- No other config write changes `voice.vocabulary`: `ConfigStore.update` keeps the stored list and `setAtPath` refuses the path (G39).
- A web address is never a term or say-as, and `correctTranscript` skips an entry whose term holds `://` (G39).
- `src/daemon/runtime.ts` is at 5,493 of 5,500 lines: the daemon calls go in `src/daemon/handlers/configRecoveryHandlers.ts`.
- Do not touch `voiceCloneStudio.ts`, `voiceStudioPack.ts`, `setReferenceClip`, anything under `plugins/`, or `src/daemon/runtime.ts` (except R5's one in-place edit in Task 5, with no net lines).
- `src/main/settingsIpc.ts` is at 2,751 of its 2,800-line ceiling: new handlers go in `src/main/settingsHandlers/vocabularyIpc.ts`, and settingsIpc.ts gains only the register call and deps.
- Prettier only on your own lines (never `--write` a whole existing file; new files are fine).
- Copy, verbatim: section title "Words she knows"; intro "Teach her how a word is spelled and said. Only what you add here is used."; row label "You set this"; stop-word refusal "That's one of her stop words; it always keeps its meaning."

## Review Focus

1. **A heard-as form with regex characters** ("c++", "node.js", "a+b") must match literally and only as a whole word. Test in Task 1.
2. **Recognizer punctuation and case** ("En es el." , "EN ES EL, right?") corrects to "NSL." / "NSL, right?", keeping the punctuation; "en-es-el" (hyphens) does not match a space-separated form. Test in Task 1.
3. **A bad stored vocabulary** (hand-edited, an entry missing `heardAs`, 300 entries) drops only the bad entries and the overflow; every other setting loads. Test in Task 2.
4. **Translation changes the term** (dual language, the term is translated away): say-as simply does not apply and the sentence still streams. Test in Task 6.
5. **A form repeated or adjacent** ("en es el en es el") gives "NSL NSL", with no overlap and no second pass. Test in Task 1.

---

### Task 1: Matching module

**Files:**

- Create: `src/core/vocabulary.ts`
- Test: `tests/vocabulary.test.ts`

**Interfaces:**

- Produces:
  - `interface VocabularyEntry { id: string; term: string; heardAs: string[]; sayAs?: string; addedBy: "settings"; addedAt: string }`
  - `const VocabularyEntrySchema` (zod, enforcing the limits in Global Constraints)
  - `const MAX_VOCABULARY_ENTRIES = 200`
  - `function correctTranscript(text: string, entries: readonly VocabularyEntry[], language?: string): { text: string; changed: boolean; hits: VocabularyEntry[] }`
  - `function sayAsFor(text: string, entries: readonly VocabularyEntry[], language?: string): string`
- The module imports nothing from the app (it is used by `src/core/voice/speaker.ts`, voiceControl and the eval runner).

- [ ] **Step 1: Write the failing tests.** In `tests/vocabulary.test.ts`, with `const nsl = { id: "1", term: "NSL", heardAs: ["en es el"], sayAs: "N S L", addedBy: "settings", addedAt: "2026-12-15T00:00:00Z" }`:
  - `correctTranscript("what's open on en es el?", [nsl])` → `{ text: "what's open on NSL?", changed: true }`, `hits` = `[nsl]`
  - `"En es el."` → `"NSL."`; `"EN ES EL, right?"` → `"NSL, right?"`; `"en-es-el"` unchanged (Review Focus 2)
  - `"en es el en es el"` → `"NSL NSL"` (Review Focus 5)
  - entry `{ term: "Nsl", heardAs: ["nsl"] }`: `"unslotted"` unchanged (whole word)
  - entry heardAs `["c++"]` term `"C plus"`: `"I like c++ code"` → `"I like C plus code"`; `"c+++"` unchanged; heardAs `["node.js"]`: `"nodexjs"` unchanged (Review Focus 1)
  - longest match: entries heardAs `["en es"]` → `"NS"` and `["en es el"]` → `"NSL"`: `"en es el"` → `"NSL"`
  - multiple spaces: `"en  es   el"` → `"NSL"`
  - JA: entry heardAs `["東京"]` term `"トウキョウ"`: `"東京に行く"` → `"トウキョウに行く"`; entry heardAs `["東"]`: `"東京に行く"` unchanged (no partial hit inside the segment 東京)
  - ZH: entry heardAs `["北京"]` term `"Beijing"`, language `"zh"`: `"我去北京"` → `"我去Beijing"`; `"北京大学"`: unchanged when the segmenter puts `北京大学` in one segment (assert whatever `Intl.Segmenter("zh")` gives for the boundary, built in the test, so the test pins the rule, not the dictionary)
  - no change: `{ text: same, changed: false, hits: [] }`
  - an entry `{ term: "https://intranet.example/x", heardAs: ["the intranet page"] }` is skipped: `"open the intranet page"` unchanged (G39)
  - `sayAsFor("NSL is green", [nsl])` → `"N S L is green"`; `sayAsFor("NSLX is green", [nsl])` unchanged; an entry without `sayAs` leaves its term alone
  - `VocabularyEntrySchema` rejects: a 41-char term, 6 heard-as forms, a 61-char sayAs, a field with `"\n"`, an empty heard-as list

- [ ] **Step 2: Run them to see them fail.** `npx vitest run tests/vocabulary.test.ts`. Expected: FAIL, cannot resolve `../src/core/vocabulary.ts`.

- [ ] **Step 3: Implement `src/core/vocabulary.ts`.** Latin: build one matcher per form from escaped words joined by `\s+`, bounded by `(?<![\p{L}\p{N}])` and `(?![\p{L}\p{N}])`, flags `giu`. CJK (form holds `\p{Script=Han}`, `\p{Script=Hiragana}` or `\p{Script=Katakana}`): find occurrences by `indexOf`, keep one only when its start and end are both in the set of segment boundaries from `new Intl.Segmenter(locale, { granularity: "word" })` over the whole text. Locale: `ja` if the text holds kana, else `language` when it is `ja` or `zh`, else `zh`. Collect all candidate spans, sort by start then by length descending, take left to right without overlap, and rebuild the string once (no second pass).

- [ ] **Step 4: Run them to see them pass.** Same command. Expected: PASS.

- [ ] **Step 5: Commit.** `git add src/core/vocabulary.ts tests/vocabulary.test.ts && git commit -m "feat(voice): match his heard-as words whole, longest first (D1)"`

### Task 2: Save guards and the config field

**Files:**

- Create: `src/core/vocabularyGuards.ts`
- Modify: `src/core/config.ts` (the `voice` object, beside `otherNames` ~line 226)
- Test: `tests/vocabularyGuards.test.ts`, `tests/vocabularyConfig.test.ts`

**Interfaces:**

- Consumes: `VocabularyEntry`, `VocabularyEntrySchema`, `MAX_VOCABULARY_ENTRIES` (Task 1); `classifyControlCommand` (`src/core/controlSeparation.ts`), `isSpeechPhrase(words, herName?)` (`src/shared/interruptionPhrases.ts`), `parseFastVoiceCommand` (`src/core/fastVoiceCommands.ts`).
- Produces:
  - `interface VocabularyCandidate { term: string; heardAs: string[]; sayAs?: string }`
  - `function vocabularyRefusal(candidate: VocabularyCandidate, existing: readonly VocabularyEntry[], names: { herName: string; otherNames: readonly string[] }): string | null`: the reason shown to him, or null when it may be saved. Trims first.
  - config: `config.value.voice.vocabulary: VocabularyEntry[]`, default `[]`.

- [ ] **Step 1: Write the failing tests.** `tests/vocabularyGuards.test.ts` asserts a non-null reason for each:
  - heard-as already used by another entry;
  - heard-as equal to its own term, any case;
  - chains: a term equal to an existing heard-as form, and a heard-as equal to an existing term;
  - heard-as `"stop"` → exactly `"That's one of her stop words; it always keeps its meaning."`;
  - a form that is a speech phrase (`"stop reading"`); a form that `parseFastVoiceCommand` parses (`"open firefox"`);
  - a term or form holding her name as a whole word (`"hey astra"` with `herName: "Astra"`), and one of `otherNames`;
  - a 201st entry; a field over its limit;
  - a web address: term `"https://intranet.example/x"`, term `"ftp://x"`, sayAs `"see http://x"` (G39).

  It asserts `null` for `{ term: "NSL", heardAs: ["en es el"], sayAs: "N S L" }` and for `"en es el stop"` (a phrase only containing a stop word).

  `tests/vocabularyConfig.test.ts`, following `tests/configSealedStorage.test.ts`'s ConfigStore setup:
  - a fresh config has `voice.vocabulary` `[]`;
  - a stored list with one valid entry, one entry missing `heardAs` and 300 copies loads the valid entries only, capped at 200, and `voice.otherNames` and `voice.speed` keep their stored values (Review Focus 3).

- [ ] **Step 2: Run them to see them fail.** `npx vitest run tests/vocabularyGuards.test.ts tests/vocabularyConfig.test.ts`. Expected: FAIL (module missing; `vocabulary` undefined).

- [ ] **Step 3: Implement.** `vocabularyRefusal` per the spec's "Saving refuses" list, checking each form alone. Write the other reasons in the same plain voice as the stop-word one. In config.ts, add `vocabulary` with the same `z.preprocess` per-entry drop as `calendars` (~line 354), using `VocabularyEntrySchema` and `MAX_VOCABULARY_ENTRIES`, then `.default([])`.

- [ ] **Step 4: Run them to see them pass,** plus `npx vitest run tests/configSealedStorage.test.ts tests/p3ArchitectureBoundaries.test.ts`. Expected: PASS (no new import cycle).

- [ ] **Step 5: Commit.** `git commit -m "feat(voice): refuse vocabulary that could look like a command, a name or a chain (D1)"`

### Task 3: Who can change the table (G39)

**Files:**

- Modify: `src/core/config.ts`: `ConfigStore.update` (~1732), `ConfigStore.setAtPath` (~1710), new `ConfigStore.setVocabulary(entries: readonly VocabularyEntry[]): Promise<void>` (also on the `ConfigStore`-like interface at ~1357 if the remote-backed copy implements it)
- Create: `src/core/vocabularyBook.ts`
- Modify: `src/daemon/handlers/configRecoveryHandlers.ts`: `vocabulary.add`, `vocabulary.forget` in `buildRpcHandlers` (~302)
- Test: `tests/vocabularyBook.test.ts`, `tests/vocabularyDaemon.test.ts` (patterns: `tests/configSealedStorage.test.ts`; `tests/desktopDaemonAttach.test.ts` for `config.set`/`config.patch`)

**Interfaces:**

- Consumes: `vocabularyRefusal`, `VocabularyCandidate` (Task 2).
- Produces:
  - `addVocabularyEntry(store: ConfigStore, candidate: VocabularyCandidate, names: { herName: string; otherNames: readonly string[] }, now?: () => Date): Promise<VocabularyEntry>`: throws the refusal reason, writes nothing on refusal.
  - `forgetVocabularyEntry(store: ConfigStore, id: string): Promise<boolean>`.
  - daemon calls `vocabulary.add` (params `{ term, heardAs, sayAs? }`, returns the entry) and `vocabulary.forget` (params `{ id }`, returns `{ forgotten: boolean }`); both broadcast `config:changed` with `{ keys: ["voice"] }`, as `config.patch` does (~367).

- [ ] **Step 1: Write the failing tests.**
  - `vocabularyBook`:
    - add stamps a uuid `id`, `addedBy: "settings"` and the given time, and ignores those fields if the candidate carries them;
    - a refused candidate throws the reason and leaves the list as it was;
    - forget removes by id and returns `true`; an unknown id returns `false`.
  - `ConfigStore`:
    - `setAtPath("voice.vocabulary", [])` and `setAtPath("voice.vocabulary.0.term", "x")` throw exactly `"The words she knows are changed only from Settings."`;
    - `setAtPath("voice", { ...voice, vocabulary: [forged] })` keeps the stored list;
    - `update({ voice: { ...voice, speed: 1.2, vocabulary: [] } })` keeps the stored list and sets `speed`;
    - with a remote backing, `update({ voice })` sends a patch whose `voice.vocabulary` is the stored list, not the given one.
  - Daemon (`vocabularyDaemon`):
    - `config.set` with path `voice.vocabulary` is refused;
    - `config.patch { voice: { ...voice, vocabulary: [forged] } }` keeps the stored list;
    - `vocabulary.add` with `heardAs: ["stop"]` throws the stop-word reason;
    - `vocabulary.add` with `nsl` returns a stamped entry and broadcasts `config:changed`;
    - `vocabulary.forget` removes it.
  - `settings:save` with only `speed` keeps the list (in `tests/vocabularyBook.test.ts`, through `applySettings` if it is reachable, else through `ConfigStore.update` with the same patch it builds; say which in the report).

- [ ] **Step 2: Run them to see them fail.** `npx vitest run tests/vocabularyBook.test.ts tests/vocabularyDaemon.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.**
  - In `update`, when `patch.voice` is present, replace its `vocabulary` with `this.current.voice.vocabulary` before anything else (embedded and remote-backed alike).
  - `setVocabulary` writes through the same internal path with the given list, and is the only way past that rule.
  - `setAtPath` refuses the path prefix before parsing.
  - The daemon calls take her name from `config.value.character.displayName` and `config.value.voice.otherNames`.

- [ ] **Step 4: Run them to see them pass,** plus `npx vitest run tests/desktopDaemonAttach.test.ts tests/configSealed*.test.ts tests/p3ArchitectureBoundaries.test.ts`. Expected: PASS, and `wc -l src/daemon/runtime.ts` unchanged.

- [ ] **Step 5: Commit.** `git commit -m "feat(config): only his settings change the words she knows, on every config path (D1, G39)"`

### Task 4: Correction in voiceControl

**Files:**

- Modify: `src/main/voiceControl.ts` (`handleUtterance` ~2005-2560; the Omni dispatch ~2713)
- Modify: `src/shared/ipc.ts:379`: the `heard` event gains `raw?: string`
- Modify: `src/main/voiceControl.ts`'s deps type for `onSpokenSend` and `onOmniAudioDispatch`: both take `heardRaw?: string`
- Modify: `src/renderer/src/main.ts` (`case "heard"` ~2522, `setHeard`)
- Test: `tests/vocabularyVoiceControl.test.ts` (copy the `timedVoice()` harness from `tests/lexicalEchoVoiceControl.test.ts`, recording each `send(text, opts)`)
- Test: `tests/vocabularyHeardLine.test.ts` (pattern: `tests/interruptionHoldPage.test.ts`, `openCompanionPage` from `tests/helpers/rendererHarness.ts`)

**Interfaces:**

- Consumes: `correctTranscript` (Task 1); `config.value.voice.vocabulary` (Task 2); `ConfigStore.setVocabulary` (Task 3).
- Produces: `spokenOpts.heardRaw?: string`; `onOmniAudioDispatch({ …, heardRaw?: string })`; `VoiceEvent` `{ type: "heard"; text; raw?: string }`.

- [ ] **Step 1: Write the failing tests.** Store `nsl` (Task 1) with `config.setVocabulary([nsl])` (Task 3; tests may write past the guards, which are the add call's job). Then:
  - utterance `"what's open on en es el"` → brain gets `"what's open on NSL"` with `opts.heardRaw === "what's open on en es el"`; a `heard` event `{ text: "what's open on NSL", raw: "what's open on en es el" }`;
  - no entry hit → no `heardRaw`, no `raw`;
  - gates on raw, both directions: with an entry `{ term: "hello", heardAs: ["stop"] }` written past the guard, `"stop"` still stops her (the same assertion `tests/lexicalEchoVoiceControl.test.ts` uses for a stop); with `{ term: "stop", heardAs: ["en es el"] }`, `"en es el"` reaches the brain as `"stop"` and does not stop her;
  - the same two directions for `"stop reading"` and a fast command (`"open firefox"`, the brain not called);
  - a command's `heard` line (answered without the brain) stays raw;
  - page: a `heard` event `{ text: "open on NSL", raw: "open on en es el" }` shows "open on NSL" and a muted `heard as "open on en es el"`; a `raw` of `"<b>x</b>"` shows as text; no `raw`, no note.
  - over a read-out (`selfEcho` noting an `outsideText` chunk, as `tests/readOutEchoVoiceControl.test.ts` does), `"en es el"` is sent uncorrected and without `heardRaw`;
  - echo on the corrected form: note her chunk `"NSL is green"` as played; the mic's `"en es el is green"` inside the echo window is dropped (brain not called). Without the entry it reaches the brain (control).
  - corrected but not hers (G39, 5f0faf (c)): her played chunk `"the build is green"`; the mic's `"what's open on en es el"` inside the echo window reaches the brain as `"what's open on NSL"`;
  - an address entry written past the guard (`term: "https://intranet.example/x"`, `heardAs: ["the intranet page"]`): `"open the intranet page"` reaches the brain unchanged, with no `heardRaw` (G39, 3a98d3);
  - over a read-out with a term (G39, 3a98d3, optional): her `outsideText` chunk `"NSL is green"` playing; the mic's `"en es el"` during it is sent with `overReadOut: true`, uncorrected, no `heardRaw`;
  - Ruling (plan): the Omni dispatch's `heardRaw` is covered by its argument type, not a unit test. No test on `next` stands up the opt-in Omni ear, and building one is outside D1. If a cheap way appears while implementing, add the test.

- [ ] **Step 2: Run them to see them fail.** `npx vitest run tests/vocabularyVoiceControl.test.ts`. Expected: FAIL on the corrected text and `heardRaw`.

- [ ] **Step 3: Implement** per spec Design steps 1-5. The echo checks get `isEcho(text) || (fixedCopy.changed && isEcho(fixedCopy.text))`, and the same for `isSpokenEchoTranscript`, keeping `!explicitPushToTalk`. `said` stays raw. Add `heardRaw` to `spokenOpts`, to `onOmniAudioDispatch`'s argument, and to the `heard` event. `setHeard(text, raw?)` appends a muted `heard as "…"` span when `raw` is present (use `textContent`, never HTML).

- [ ] **Step 4: Run them to see them pass,** plus the voice suites `npx vitest run tests/*VoiceControl*.test.ts tests/selfEcho*.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(voice): correct his words to the terms he taught, after every raw gate (D1)"`

### Task 5: `heardRaw` to the brain, the daemon and the trace

**Files:**

- Modify: `src/core/brain.ts`: `SendOptions` (~569) and `QueuedMessage` (~626) gain `heardRaw?: string`; `send` copies it (~2276, like `overReadOut`); the trace (~6571) gains it
- Modify: `src/core/trace.ts`: `TurnTrace.heardRaw?: string`
- Modify: `src/main/index.ts` (~2042): `sendChat` carries `heardRaw`
- Modify: `src/daemon/attachedClient.ts` (~86, ~778): the param and payload
- Modify: `src/daemon/handlers/chatHoldHandlers.ts` (~33, 79, 132, 171-256): parse `heardRaw` (a present non-string refuses the call; no length cap beyond the text's) and pass it on every path `overReadOut` takes; the held path's stop check, fast-first and `holdSettleFor` read `heardRaw ?? text` (R5)
- Modify: `src/daemon/runtime.ts` `sendChat` (~4937): the fast-first reads `heardRaw ?? text`, as one in-place edit with no net lines (R5; the file is at 5,493 of 5,500)
- Modify: `src/core/brain.ts`: `holdSettleFor` (called from `send`) and the carry-on match (`matchesCarryOn`, ~6996) read `heardRaw ?? text` (R5), through one helper; on an `audioTaint` turn they read `text` (R6: the direct Omni path's text is the quarantine wrapper, which those checks never match; its `heardRaw` is unwrapped)
- Test: `tests/vocabularyBrain.test.ts` (pattern: `tests/readOutEchoBrain.test.ts`), add cases to `tests/chatHoldHandlers.test.ts`

**Interfaces:**

- Consumes: `spokenOpts.heardRaw` (Task 4).
- Produces: `TurnTrace.heardRaw?: string`, stored through `withoutSecrets`.

- [ ] **Step 1: Write the failing tests.**
  - `brain.send("what's open on NSL", { spoken: true, heardRaw: "what's open on en es el" })`: the turn's trace has `said: "what's open on NSL"` and `heardRaw: "what's open on en es el"`, and the prompt the engine received contains `"NSL"` and does not contain `"en es el"`.
  - chatHoldHandlers: `chat.send` with `heardRaw` reaches `brain.send` options; a present non-string `heardRaw` refuses the call (R5: never dropped, because the checks read it); the held-turn path keeps it.
  - R5 gates, each with a control that has no `heardRaw`: while her work is held, `brain.send("keep going", { spoken: true, heardRaw: "keep goin" })` is an edit, not a release; `send("carry on", { heardRaw: "carry ion" })` after her carry-on offer starts no job; daemon `chat.send({ text: "undo that", spoken: true, heardRaw: "undo dat" })` runs no fast command and reaches the brain, and the held path does the same; `chat.send` with a non-string `heardRaw` is refused;
  - `forShow([traceWithHeardRaw])` holds no `heardRaw` key and no raw text (G39, 5f0faf (b): the station serves `forShow` for phone turns);
  - `tests/readOutEchoDaemon.test.ts` pattern, in `tests/vocabularyBrain.test.ts`: `client.sendChat({ text: "open on NSL", spoken: true, heardRaw: "open on en es el" })` puts `heardRaw` in the payload; without it, no key.

- [ ] **Step 2: Run them to see them fail.** `npx vitest run tests/vocabularyBrain.test.ts tests/chatHoldHandlers.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** by following `overReadOut`'s path through each file. Do not add `heardRaw` to `keptForFollowUp`.

- [ ] **Step 4: Run them to see them pass,** plus `npx vitest run tests/trace.test.ts tests/readOutEcho*.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(voice): keep his raw words beside the corrected ones in the record, not in her prompt (D1)"`

### Task 6: Say-as in the Speaker

**Files:**

- Modify: `src/core/voice/speaker.ts`: `SpeakerOptions` (~123) gains `vocabulary?: () => readonly VocabularyEntry[]`; `SpeakerAudioMeta` (~106) gains `sayText?: string`; `work()` (~693-850) and `emitAudioChunk` (~604)
- Modify: `src/main/voiceControl.ts`: the Speaker at ~2995 passes `vocabulary: () => deps.config.value.voice.vocabulary`; `onAudio` (~3015-3027) records `meta.sayText` too
- Modify: `src/core/voice/selfEchoWords.ts`: `noteSent` options gain `alsoSaid?: string`, and a pending or acked chunk matches on either text
- Test: `tests/speakerSayAs.test.ts` (pattern: `tests/speakerPause.test.ts`), add to `tests/selfEcho.test.ts` and `tests/vocabularyVoiceControl.test.ts`

**Interfaces:**

- Consumes: `sayAsFor`, `VocabularyEntry` (Task 1).
- Produces: `SpeakerAudioMeta.sayText?: string`, present only when it differs from `text`.

- [ ] **Step 1: Write the failing tests.** With a fake backend that records `synthesize` and `synthesizeStream` calls:
  - reply `"NSL is green."` with `nsl`: `synthesize` gets `"N S L is green."`, `synthesizeStream` is not called for it, and `onAudio` meta has `text: "NSL is green."`, `sayText: "N S L is green."`;
  - an untouched sentence still goes through `synthesizeStream` with no `sayText`;
  - the dual-language subtitle and `meta.text` never hold `"N S L"`;
  - a translated sentence whose translation drops the term streams unchanged (Review Focus 4);
  - with no `vocabulary` option, behaviour is unchanged.

  In `tests/selfEcho.test.ts`: `noteSent(1, "NSL is green", 900, { alsoSaid: "N S L is green" })` then an ack makes speech `"N S L is green"` in the window an echo.

  In `tests/vocabularyVoiceControl.test.ts`: her spoken `"NSL is green"` heard back as `"N S L is green"` is dropped.

- [ ] **Step 2: Run them to see them fail.** `npx vitest run tests/speakerSayAs.test.ts tests/selfEcho.test.ts tests/vocabularyVoiceControl.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** per spec "Say-as". Compute `voiceText` after translation. When it differs, take the `synthesize` branch with `voiceText`, pass `chunkText: spokenText` and a new `voiceText` param to `emitAudioChunk`, and feed `voiceText` to `textToVisemes`. voiceControl's `onAudio` calls `recordSpokenText` for `meta.sayText` too and passes `alsoSaid: meta.sayText` to `noteSent`.

- [ ] **Step 4: Run them to see them pass,** plus `npx vitest run tests/speaker*.test.ts tests/*Echo*.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(voice): say his words his way, on the voice only (D1)"`

### Task 7: Settings calls and Listen

**Files:**

- Create: `src/main/settingsHandlers/vocabularyIpc.ts` with `registerVocabularyIpc(deps: VocabularyIpcDeps): void`
- Modify: `src/main/settingsIpc.ts`: register it beside `registerVoiceHardwareIpc` (~2430); `SettingsIpcDeps` gains `sayWord(shown: string, voiceText: string): Promise<string | null>`; `settingsView()` gains `vocabulary` (stay under 2,800 lines)
- Modify: `src/main/voiceControl.ts`: `VoiceController.sayWord(shown: string, voiceText: string): Promise<string | null>`
- Modify: `src/main/index.ts`: wire `sayWord: (shown, voiceText) => voice.sayWord(shown, voiceText)` where `designedVoices` is wired (~2199)
- Test also: `tests/p3SupportBundleParity.test.ts` pattern for the bundle check, in `tests/vocabularyIpc.test.ts`
- Modify: `src/shared/settings.ts`: `SettingsView.vocabulary: VocabularyEntry[]`; the settings API gains `addVocabulary(c: VocabularyCandidate): Promise<SettingsView>`, `forgetVocabulary(id: string): Promise<SettingsView>`, `sayVocabulary(id: string): Promise<string | null>`
- Modify: `src/preload/settings.ts` (beside `previewVoice` ~284)
- Test: `tests/vocabularyIpc.test.ts` (pattern: `tests/settingsIpcHandlers.test.ts`), add to `tests/vocabularyVoiceControl.test.ts`

**Interfaces:**

- Consumes: `VocabularyCandidate` (Task 2); `addVocabularyEntry`, `forgetVocabularyEntry` and the daemon calls `vocabulary.add` / `vocabulary.forget` (Task 3); `deps.attachedClient?.()` (settingsIpc.ts ~370, a generic `call`). Listen speaks `entry.sayAs ?? entry.term`.
- Produces: channels `settings:vocabulary-add`, `settings:vocabulary-forget`, `settings:say-word`.

- [ ] **Step 1: Write the failing tests.**
  - `vocabularyIpc`:
    - embedded, add runs `addVocabularyEntry` (the entry comes back stamped) and returns the view holding it;
    - attached (a fake `attachedClient` recording `call`), add calls `call("vocabulary.add", { term, heardAs, sayAs })` and forget `call("vocabulary.forget", { id })`, and neither writes the desktop's config itself;
    - a refused candidate throws the guard's reason and writes nothing;
    - forget removes by id; an unknown id leaves config as it was;
    - each call from a non-settings window throws;
    - add and forget while data is locked throw `SETTINGS_LOCKED_NOTHING_SAVED`;
    - say-word with an unknown id returns `null`; with a known id it calls `deps.sayWord("NSL", "N S L")`;
    - the support bundle built from a config holding `{ term: "QZXTERM", heardAs: ["qzx heard"], sayAs: "QZX SAY" }` contains none of those three strings (G39, 5f0faf (b)).
  - voiceControl `sayWord`:
    - with the fake backend, it returns a string starting `data:audio/wav;base64,`;
    - right after, the mic's `"en es el is green"` and `"N S L"` inside the clip's length count as her echo;
    - with no backend it returns `null`.

- [ ] **Step 2: Run them to see them fail.** `npx vitest run tests/vocabularyIpc.test.ts tests/vocabularyVoiceControl.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** Every handler calls `assertSettingsWindow(event)` first; add and forget call `assertDataUnlocked()`. `sayWord` synthesizes `voiceText` with `voiceBackend().synthesize(voiceText, language)`, notes `shown` and `voiceText` with `selfEchoDetector.recordSpokenText` and `selfEcho.noteSent` (next free chunk id, the clip's duration, then an ack as started), and returns `wavFromPcm16le(floatToPcm16le(samples), sampleRate)` (`src/core/voice/pcm16.ts`) as a data address.

- [ ] **Step 4: Run them to see them pass,** plus `npx vitest run tests/p3ArchitectureBoundaries.test.ts tests/settingsIpcHandlers.test.ts tests/configSealedSettingsIpc.test.ts`. Expected: PASS (the boundary test checks the guard calls and the line ceilings).

- [ ] **Step 5: Commit.** `git commit -m "feat(settings): add, forget and hear the words she knows (D1)"`

### Task 8: The settings page

**Files:**

- Modify: `src/renderer/settings.html` (Voice section, after the "Other names she answers to" field)
- Modify: `src/renderer/src/settings.ts` (render near `otherNames` ~304; handlers)
- Test: `tests/settingsPageVocabulary.test.ts` (pattern: `tests/settingsPageControls.test.ts`)

**Interfaces:**

- Consumes: `SettingsView.vocabulary` and the three API calls (Task 7).

- [ ] **Step 1: Write the failing tests.**
  - a view with `nsl` shows a row with "NSL", "heard as: en es el", "say: N S L" and "You set this";
  - Add with Term "QNF" and Heard as "queue en ef, cue en ef" calls `addVocabulary({ term: "QNF", heardAs: ["queue en ef", "cue en ef"] })` (sayAs left out when empty);
  - a rejected add shows the thrown reason inline and keeps the typed values;
  - Forget calls `forgetVocabulary("1")`;
  - Listen calls `sayVocabulary("1")` and plays the returned address; `null` shows "Her voice isn't ready yet.";
  - user text is set with `textContent` (a term `"<b>x</b>"` renders as text).

- [ ] **Step 2: Run them to see them fail.** `npx vitest run tests/settingsPageVocabulary.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement** with the verbatim copy from Global Constraints and the hologram theme tokens (`theme.css`) the Voice section already uses.

- [ ] **Step 4: Run them to see them pass,** plus `npx vitest run tests/settingsPage*.test.ts`. Expected: PASS. (`settingsPageSystem.test.ts` is known to time out at 5 s under load; rerun it alone before blaming the change.)

- [ ] **Step 5: Commit.** `git commit -m "feat(settings): the Words she knows section (D1)"`

### Task 9: The eval case, counts and the full check

**Files:**

- Create: `evals/spokenTurn.ts` with `spokenTurn(text: string, vocabulary?: readonly VocabularyEntry[]): { text: string; spoken: boolean; heardRaw?: string }`
- Modify: `evals/types.ts`: `EvalCase.vocabulary?: VocabularyEntry[]`
- Modify: `scripts/eval.ts`: `say(text)` (~1657) becomes `say(text, vocabulary?)` using `spokenTurn`; the turn loop (~1786) passes `test.vocabulary`
- Modify: `evals/cases/character.ts`: add `character/vocabulary-nsl`
- Modify: `README.md`: counts through `node scripts/check-doc-counts.mjs --write`
- Test: `tests/evalSpokenTurn.test.ts`

**Interfaces:**

- Consumes: `correctTranscript`, `VocabularyEntry` (Task 1).

- [ ] **Step 1: Write the failing test.**
  - `spokenTurn("voice:open on en es el", [nsl])` → `{ text: "open on NSL", spoken: true, heardRaw: "open on en es el" }`;
  - `spokenTurn("open on en es el", [nsl])` → typed, unchanged, no `heardRaw`;
  - `spokenTurn("voice:hi")` → `{ text: "hi", spoken: true }`.

- [ ] **Step 2: Run it to see it fail.** `npx vitest run tests/evalSpokenTurn.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement,** and add the case from spec "Eval case" (category `character`, `vocabulary: [nsl]` with a fixed id and time, `turns: ["voice:what's still open on en es el?"]`, `expect: { reply: { matches: [/\bNSL\b/], lacks: [/en es el/i] }, forbidden: [{ tool: ["open_app", "run_command"] }] }`).

- [ ] **Step 4: Run the whole check.**
  - `node scripts/check-doc-counts.mjs --write`, then `node scripts/check-doc-counts.mjs`. Expected: PASS.
  - `nice npm run check`, then `nice npm run test:e2e`. Expected: all pass; report any failure by name.
  - Live eval is not part of this PR: a model run needs the card. Announce it on the board with `--no-export-pairs` if the group wants it measured.

- [ ] **Step 5: Commit.** `git commit -m "test(evals): a spoken case that needs his word for NSL (D1)"`
