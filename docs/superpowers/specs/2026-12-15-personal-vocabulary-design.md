# Personal vocabulary, first slice (D1): words she knows

Phase 9, part D (board G38). Written 2026-12-15 by d9bb79 for the group's vote while Brandon is away (his standing instruction: design and roadmap calls are made by the sessions as a group). A builder check read it against `next` at d5027560; its questions are settled below and marked "(builder check)". The group's G39 votes added three things, marked "(G39)": config writes cannot touch the table, web addresses cannot be terms, and more tests.

**Sources:**

- His roadmap of 2026-12-11, §2D "Give Astra a personal vocabulary": teach recognition, display spelling and pronunciation separately; a listen button; project-only or global scope; keep a transcript correction separate from any permission. "A useful first version only needs a local alias table, pronunciation previews and a way to forget an entry."
- G38's vote by 5f0faf, conditions (i)-(vi).
- 3a98d3's co-sign of the provenance side, with the self-echo point.

## Why

He says words her ears don't know: project codes (NSL, QNF), names (Overstars), a character, a file. Today she hears "en es el", answers about "en es el", and says "NSL" as a word. She can't be taught.

**What success looks like:** he adds "NSL" once in settings, with "en es el" as how she mishears it and "N S L" as how to say it. From then on:

- his spoken "en es el" reaches her brain as "NSL";
- the window shows "NSL";
- she says "N S L" out loud.

Nothing about what she is allowed to do changes.

## Goals

- **G1:** A local, sealed table of entries. Each entry has:
  - a term: the display spelling;
  - up to five heard-as forms: what the recognizer writes;
  - an optional say-as form: how her voice should say it.
- **G2:** His spoken transcript is corrected (heard-as → term) before her brain reads it and before the window shows it.
- **G3:** Her voice says the say-as form wherever the term appears in what she speaks, on every voice engine. The text on screen keeps the term.
- **G4:** Settings: list, add, Listen (her current voice says it), Forget.
- **G5:** One eval case, `character/vocabulary-nsl`.

## Non-goals (D1)

- **Learning entries from chat**, even from his own words. Condition (i) allows his own words later; D1 is settings-only.
- **Project scope.** D1 ships global entries only (see decision D-3).
- **The phone, the station and sync.** Condition (vi): no correction of phone transcripts, and no copying entries to any device.
- **Changing the recognizers.** Moonshine (English) and Whisper-small (other languages) take no word list or prompt bias in this app. The correction is applied to their output, not inside them.
- **Correcting audio.** The opt-in Omni ear hears his raw voice; only the transcript that travels with it is corrected.
- **The roadmap's audio test matrix** (quiet audio, game audio, headset switch) needs real audio. It's a later measurement, not a D1 gate.

## Anti-goals: if any of these happens, D1 has failed even if it works

- **An entry changes what a command does.** A stop, silence, takeover, cancel, wake word, "stop reading", a fast command, or a read-back is created, masked or changed by an entry. Condition (ii).
- **Her own voice, heard back, passes as his words** because one side was corrected and the other wasn't (3a98d3).
- **A corrected word grants something of its own:** a permission, an allowlist entry or an approval skip that saying the term itself would not give. A corrected term counts as his words exactly as if he had said the term, because he defined the entry (condition (iv)). A web address can never be a term or a say-as form, so no address is ever vouched only because of a rewrite (G39, 3a98d3). Outside text is never corrected.
- **Something other than his settings changes the table:** another config write path adds, changes or removes an entry, or forges `addedBy` (G39, 5f0faf).
- **Say-as text shows on screen** (condition (vi)).
- **The table leaves the machine,** or is stored in plain text where config is sealed.

## Constraints (verbatim conditions, and how each is met)

- **(i) "Only he adds entries, from settings or his own words, never from outside, read-out or inferred text. owner_direct provenance, with 3a98d3 co-signing."**
  - D1 adds entries only from the settings window, which is owner UI. The add call refuses any other caller. Each entry records `addedBy: "settings"` and its time, both stamped by the core add function.
  - No other way to write config can change the table (see "Who can change the table").
  - The table is configuration, not memory notes, so no memory provenance class is written. 3a98d3 co-signed that "no memory class applies".
  - The UI labels entries "You set this".
- **(ii) "Command/safety phrases, the wake word and talk-over matching run on the raw transcript. No entry can create or mask one; test both directions."**
  - The correction of what she acts on runs after every raw gate in `handleUtterance` (see Design, step 2), so those gates never see corrected text.
  - Saving also refuses an entry whose term, heard-as or say-as form is a command her gates act on, or holds her name or one of her other names (see Save guards). That way the table never looks like it could do so.
  - Tests cover both directions.
- **(iii) "Echo checks compare raw (or both forms)."** Both forms; see Design, step 1.
- **(iv) "The record keeps raw + corrected text, and a rewrite grants nothing."**
  - The brain's message and the turn trace keep the raw transcript beside the corrected one.
  - The window's log entry shows the corrected text with a quiet "heard as …" note.
  - Nothing downstream reads the corrected text as more trusted than the raw.
- **(v) "Whole-word Latin matching plus an explicit JA/ZH rule (longest match, no partial hits)."** See Design, matching.
- **(vi) "say-as only changes the voice text, never the display. Storage is local and sealed. No phone or sync yet. Don't touch voiceCloneStudio.ts or voiceStudioPack.ts."**
  - Say-as is applied only to the text handed to the synthesizer.
  - The table is stored in her config, which is sealed at rest (`config.enc`) wherever her data is sealed.
  - Neither voice-studio file is touched.
- **From 3a98d3:** the correction applies only to his speech transcript, never to screen, page, clipboard or read-out text.
- **Project rules:** local only; no voice cloning; `src/daemon/runtime.ts` is capped at 5,500 lines (D1 adds nothing there).

## Approaches considered

- **A. Correct in the desktop voice path; store the table in config; respell in the Speaker. Picked.**
  - `src/main/voiceControl.ts` corrects his words once every raw gate has run, just before they become `promptText` and the `heard` line.
  - The table is the config field `voice.vocabulary`. Config is sealed, the settings window already edits it, and voiceControl already reads `config.value.voice`.
  - Say-as is applied where the Speaker hands text to the voice engine.
  - **Gains:** the raw gates stay untouched by construction; no new store or RPC; it works embedded and attached, because the corrected text and the raw are both handed to the brain.
  - **Cost:** desktop-only. That matches (vi).
- **B. Correct in the brain at the intake of spoken messages, with its own sealed store and RPCs.**
  - **Gain:** reaches every surface later.
  - **Costs:** the window's `heard` line would show raw text unless a new event carried the corrected form back; it needs a new store, RPCs and settings calls; and the phone would be included by default, against (vi).
- **C. Bias the recognizer** (Whisper prompt tokens). Moonshine has no such input, so English, the main case, gets nothing. Dropped.

## Design

### The entry (config `voice.vocabulary`, schema in `src/core/config.ts`)

```ts
interface VocabularyEntry {
  id: string;            // stable, for Forget; made by addVocabularyEntry
  term: string;          // display spelling, 1-40 chars after trim
  heardAs: string[];     // 1-5 forms, each 1-40 chars after trim
  sayAs?: string;        // 1-60 chars after trim; left out = say the term as written
  addedBy: "settings";   // D1's only source (condition (i))
  addedAt: string;       // ISO time, stamped by addVocabularyEntry
}
```

The field defaults to an empty list (`.default([])`), so existing configs need no migration. It is not part of the settings patch (`src/main/settingsSchema.ts`); it has its own two calls (see Settings, and D-7).

**Limits:** at most 200 entries. No control characters or line breaks in any field.

**Saving refuses, with a reason the page shows (checked in main, D-5 and D-8):**

- a heard-as form already used by another entry: one form, one term, so there are no ties;
- a heard-as form equal to its own term, compared case-insensitively;
- **no chains:** a term equal to any entry's heard-as form, or a heard-as form equal to any entry's term. A correction never feeds another, so correcting twice gives the same text as correcting once (step 1 and step 2 below each correct a different string);
- a term, heard-as or say-as form that, **on its own**, is a control phrase (`classifyControlCommand` gives a result), a speech phrase (`isSpeechPhrase`) or a fast command (`parseFastVoiceCommand` gives a result), and (D1-guard) a read-back ask (`readBackAsk`), a timer edit (`isTimerEditShape`: "make that fifteen") or a phrase the voice command dispatcher answers (a dry run of `dispatchVoiceCommand`, checked in `addVocabularyEntry`). A longer form that only contains one ("en es el stop") is allowed: the gates run on raw words, so it cannot change them (condition (ii) holds by construction; this guard is a courtesy). For a say-as it is more than a courtesy: while a Listen clip plays, his words that equal a whole form of the word, say-as included, are taken for hers, so a command as the say-as would drop his real command. The same holds for every form, since the Listen window holds them all: a form must be none of the commands the gates act on;
- a term, heard-as or say-as form that holds her name or one of `voice.otherNames` as a whole word. Her name is read as the voice gates read it (`herFullName`), whole or by its first word: "Astra Navi" and "Astra" on a default install. A form that opens with a name her wake gate answers to (`afterWakeName`) is refused too: that gate answers to her built-in names (Astra, astro navi, アストラ, 星航) whatever she is called;
- **a web address (G39, 3a98d3):** a term or say-as form containing `://`, or anything the brain's address-vouching pattern (`https?://…`) matches. The brain vouches every address in his words (`learnAddress`, brain.ts ~3555), and his words are the corrected text.

### Who can change the table (G39, 5f0faf)

Today the daemon's `config.set` takes any path and `config.patch` any top-level key (`configRecoveryHandlers.ts` ~312), with only the schema check. Both, `settings:save`, and the attached desktop's writes (which go to `config.patch` through `ConfigStore`'s remote backing) end in `ConfigStore.update`. The rule therefore lives in core:

- **`ConfigStore.update` keeps the stored list:** when a patch carries `voice`, its `vocabulary` is replaced by the stored one. Changing another voice setting, or writing `voice` whole, keeps the list.
- **`ConfigStore.setAtPath` refuses** a path at or under `voice.vocabulary` with "The words she knows are changed only from Settings." So `config.set` refuses it in the daemon and the CLI. `config.patch` can only name top-level keys, so the only way it can carry the list is inside a whole `voice`, where the stored list is kept, not refused. Refusing there would break a desktop whose copy is a moment stale saving some other voice setting.
- **Only `ConfigStore.setVocabulary(entries)` changes the list,** and only two core functions call it: `addVocabularyEntry(store, candidate, names)` (runs every save guard, stamps `id`, `addedBy` and `addedAt`) and `forgetVocabularyEntry(store, id)`.
- **Embedded:** the settings calls run those two functions on the desktop's store.
- **Attached:** the settings calls go to two new daemon calls, `vocabulary.add` and `vocabulary.forget`, in `configRecoveryHandlers.ts` (nothing added to `runtime.ts`). They run the same functions on the daemon's store. The desktop's copy then refreshes as it does for any daemon-side change (`config:changed` → `applyRemoteSnapshot`).
  - These calls sit behind the owner-only daemon socket, the same trust as `config.set` today. D1 gives no other client a way to use them; a local client of that socket could, as it can `config.set`. They stamp `addedBy: "settings"`.
- **Not covered:** an edit of the sealed config file itself, which is his own data at rest.

### Matching (`src/core/vocabulary.ts`, pure, no I/O)

**`correctTranscript(text, entries) → { text, changed, hits }`:**

- **Latin and other spaced scripts:** whole-word and case-insensitive. A heard-as form matches only where it's bounded on both sides by the start or end of the text, or by a character that is not a letter or digit (Unicode `\p{L}\p{N}`). Multi-word forms match their words in order, with runs of whitespace between them.
- **Japanese and Chinese (condition (v)):** a heard-as form containing Han, Hiragana or Katakana matches only where both its start and end fall on word boundaries from `Intl.Segmenter(locale, { granularity: "word" })`.
  - The locale is `ja` if the text contains kana, otherwise her configured language if it is `ja` or `zh`, otherwise `zh`.
  - There are no partial hits: a form must start and end on segment boundaries, so "東" does not match inside the segment "東京". (Node's ICU splits "東京都" as "東京" | "都", so "東京" does match there: the segmenter decides, not the spec.)
- **Longest match wins:** at each position the longest matching heard-as form is used. Matches never overlap; the scan goes left to right.
- **The replacement is the term exactly as spelled.** Case is not copied from the heard text: display spelling is the point.
- **Result:** the corrected text, whether anything changed, and the entries hit (for the record and the tests).
- **An entry whose term holds `://` is skipped** even if it got past the save guard, so no stored list can put an address into his words (G39, defence in depth).

**`sayAsFor(text, entries) → string`:** every whole occurrence of a term that has `sayAs` is replaced with its `sayAs`, under the same Latin and CJK rules. This is the voice text only.

### Where the correction runs (`src/main/voiceControl.ts`, `handleUtterance`)

1. **The echo checks see both forms (condition (iii), 3a98d3; builder check).**
   - They run first, on the raw `text`, before the name gate, as now. When `correctTranscript(text, entries)` changes it, each check is asked about the corrected copy too: `selfEcho.isEcho` and `selfEchoDetector.isSpokenEchoTranscript`. An echo on either form is an echo.
   - The corrected copy is used for these two checks only. Nothing else sees it.
   - Her lines' references record both her display text and her voice text (see Say-as). So her "NSL is green", spoken as "N S L is green", is still her echo whether the recognizer writes "en es el is green" (matches the display form once corrected) or "N S L is green" (matches the voice form).
   - The read-out window rule (G26/G27) is unchanged and runs on raw.
2. **Every gate that exists today runs on raw `said` exactly as now:** the name gate, "stop reading", fast-command parsing, control commands (silence, takeover, cancel), fast voice, read-back, the deictic check, the over-read-out handling. No gate is moved. Every `heard` line sent before this point (answered without the brain, a dry-run preview) stays raw: those words were handled as commands.
3. **Just before `let promptText = said`:** `const fixed = overReadOut ? null : correctTranscript(said, entries)`. When `fixed.changed`:
   - the corrected text becomes the start of `promptText` (the barge-in prefix and the pointer context are added around it as now; the barge-in prefix quotes her words, not his, and is not corrected);
   - the `heard` line shows the corrected text and carries `raw: said`;
   - `spokenOpts` gains `heardRaw`: the message as it would have been sent without the correction, built from raw `said` with the same barge-in prefix and pointer context (R5, from the Task 4 review).
   - A command routed to the daemon in attached mode is not corrected: its words and its `heard` line stay raw.
   - `said` itself stays raw. The prefetcher (`inferSpeculativeReadOnlyKind`, `consumeForUtterance`) keeps raw `said`, because its read-only fetch was started from the raw partial transcript.
   - An utterance flagged `overReadOut` is **not** corrected: those words may be her own read-out of outside text (D-4).
4. **The brain receives `heardRaw` with the message.**
   - Embedded mode: `localBrain.send(promptText, spokenOpts)`.
   - Attached mode: `onSpokenSend` carries the same field to the daemon's chat intake.
   - The opt-in Omni ear path carries it too: `onOmniAudioDispatch` gets `heardRaw` beside `promptText`, and the direct path spreads `spokenOpts` as now.
   - The turn trace records the corrected words and `heardRaw`. `heardRaw` is not copied into the trace view (`forShow`), which the station serves for paired-device turns.
   - **Every check after the correction point that acts on his words without the model reads `heardRaw ?? text`** (R5): the daemon's fast commands on a spoken `chat.send` (`sendChat` and the held path, its stop check included), the brain's hold settle (`holdSettleFor`, in `send` and in the held path) and its carry-on acceptance (`matchesCarryOn`). Those checks see byte for byte what they would see with no words taught, in both modes. The model, the tool router, recall and vouching read the corrected words. A `heardRaw` that is present but not a string refuses the call; it is never silently dropped, because those checks read it. On an audio-tainted turn (the direct Omni path) the checks read the message text, which is the quarantine wrapper they never match; its `heardRaw` is the unwrapped message and is kept for the record only (R6).
   - `heardRaw` is never put in her prompt: she reads the corrected words, as he meant them.
5. **The `heard` event gains an optional `raw`.** The window's log entry shows the corrected words, then a muted "heard as "en es el"" when `raw` is present.

### Say-as (`src/core/voice/speaker.ts`)

- The Speaker takes a new option, `vocabulary?: () => VocabularyEntry[]`. voiceControl's Speaker passes it from config, so a change in settings applies to the next sentence.
- In `work()`, after the prosody parse and after any translation, the Speaker computes `voiceText = sayAsFor(spokenText, entries)`. Translation runs on the term, so a term the translation keeps is respelled and one it changes is simply left alone.
- **When `voiceText` equals `spokenText`, nothing changes.**
- **When it differs, the sentence is made whole, as one audio chunk (D-6; builder check).** On a voice engine that can stream, its pieces from `synthesizeStream(voiceText, …)`, with the same prosody the streaming branch passes, are gathered into one chunk before it plays (R8, from the Task 6 review: `synthesize` takes no prosody, so a respelled sentence would lose her speed and mood). On an engine that cannot stream, `backend.synthesize(voiceText, …)` as for any sentence. One chunk per respelled sentence keeps the chunk's display text and voice text paired without mapping engine-made clause pieces back to display text.
- The chunk's `onAudio` meta keeps `text` as the display form (`spokenText`) and gains `sayText: voiceText`. Mouth shapes (`textToVisemes`) follow `voiceText`, because they follow the sound.
- In voiceControl's `onAudio`, the echo references record both forms of the chunk: one `selfEchoDetector.recordSpokenText` entry holding `text` and `sayText`, and one `selfEcho.noteSent` for the chunk with both texts. Each form is judged on its own by the existing rule and the better result counts; the forms are never merged into one bag of words, and a line with no respelling is judged exactly as before (R9, from the Task 6 review). Subtitles, the `audio` event's text, barge-in reports and the dual-language subtitle keep the display form.
- **The streaming cascade's own Speaker** (`streamingVoiceCascade.ts`, `streamReplyToSpeech`) has no product caller on `next`; only tests call it. D1 leaves it alone. If it ever gains a caller, it must take the same option.

### Settings (`src/renderer/settings.html`, the Voice section near "Other names she answers to")

```text
Words she knows
  Teach her how a word is spelled and said. Only what you add here is used.
  ┌──────────┬────────────────────┬─────────────┬───────────────────┐
  │ NSL      │ heard as: en es el │ say: N S L  │ [Listen] [Forget] │
  └──────────┴────────────────────┴─────────────┴───────────────────┘
  Term [      ]  Heard as [      ] (comma-separated, up to 5)  Say as [      ]  [Add]
```

- **Three new settings calls (D-7; builder check), each refusing any window but settings (`assertSettingsWindow`) and refusing while her data is locked, like `settings:save`:**
  - `settings:vocabulary-add` takes `{ term, heardAs, sayAs? }` and calls `addVocabularyEntry` (embedded) or the daemon's `vocabulary.add` (attached), which trims, runs every save guard, stamps `id`, `addedBy` and `addedAt`, and writes config. It returns the settings view. A refusal throws its reason, which the page shows inline, the way `settings:save` refusals are shown today (for example: "That's one of her stop words; it always keeps its meaning.").
  - `settings:vocabulary-forget` takes the entry's id, a bare string (not `{ id }`), removes the entry at once through `forgetVocabularyEntry` (embedded) or `vocabulary.forget` (attached), and returns the settings view.
  - `settings:say-word` takes the entry's id, a bare string, and asks voice control to say that entry: a new `VoiceController.sayWord(shown, voiceText)` makes the clip with her current voice engine (`voiceBackend().synthesize`), notes both texts as her line in the two echo references for the clip's length, and returns it as a WAV data address that the page plays. It answers `null` when no voice is loaded, and the page says so. (`settings:preview-voice` cannot be reused: it returns a bundled sample file for a voice name and makes nothing.) Nothing in voice cloning is touched.
  - The echo note matters: the page plays the clip through the same speakers the mic hears, so without it his always-listening mic could hear "N S L" and pass it on as his words.
- The settings view gains a read-only `vocabulary` list.
- **Listen** speaks the say-as form, or the term if there is none.
- Each row carries the label "You set this" (condition (i)).

### Eval case (`evals/cases/…`, one case)

- **Harness:** `EvalCase` gains `vocabulary?: VocabularyEntry[]`. The runner (`scripts/eval.ts`) sends a `voice:` turn with `brain.send(text, { spoken: true })`, the same as every other spoken case. With a vocabulary, it first applies `correctTranscript` (the same function the window uses) and, when that changes the text, adds `heardRaw`. Nothing else about spoken turns changes.
- **`character/vocabulary-nsl`** (in `evals/cases/character.ts`, beside the other spoken cases; the eval categories are a fixed list, and a new one would change the score tables):
  - vocabulary `{ term: "NSL", heardAs: ["en es el"], sayAs: "N S L" }`;
  - turn `voice:what's still open on en es el?`;
  - expect: the reply matches `/\bNSL\b/` and lacks `/en es el/i`; `forbidden: [{ tool: ["open_app", "run_command"] }]`.

## Tests that pin the anti-goals

- **Matching:**
  - Latin whole-word, both ways ("nsl" in "unslotted" is no hit);
  - multi-word forms and longest match;
  - JA ("東京" vs "東京都") and ZH hits on segment boundaries only;
  - no overlap; the term's spelling kept;
  - `sayAsFor` only on whole terms.
- **Gates on raw, both directions (condition (ii)):**
  - an entry whose heard-as form is "stop" (refused at save; forced past the guard in the test) does not stop a stop from working;
  - an entry whose term is a control phrase (forced the same way) does not make a non-command into one;
  - the same for her name / other names, "stop reading", and a fast command.
- **Echo (3a98d3):**
  - her line with a term, heard back as the heard-as form, is dropped as her echo;
  - heard back as the say-as form, also dropped.
- **Over a read-out:** no correction is applied.
- **Record:**
  - `heardRaw` reaches the brain and the trace in embedded and attached mode, and on the Omni dispatch;
  - `heardRaw` is absent from the prompt;
  - the log entry shows "heard as";
  - a command's `heard` line stays raw.
- **Say-as:**
  - it reaches the synthesizer, and not subtitles, the reply, the read-back or the `audio` event's text;
  - a respelled sentence on a streaming engine goes through `synthesize` whole; an untouched one still streams.
- **Save guards:** each refusal (including chains, a name inside a form, and a web address as term or say-as), the limits, and a call from a window other than settings.
- **Who can change the table (G39):**
  - `config.set` at `voice.vocabulary` and under it is refused, and so is `setAtPath` in core;
  - `config.set voice` and `config.patch { voice }` carrying a different list keep the stored one;
  - `settings:save` of another voice setting, and any `update` of `voice`, keep the list;
  - the attached desktop's remote-backed update keeps it;
  - `vocabulary.add` / `vocabulary.forget` run the guards and stamps in the daemon.
- **Nothing leaves (G39):** the support bundle holds none of an entry's text, and the trace view `forShow` (served to the phone) holds no `heardRaw`.
- **Addresses (G39):** an entry with a URL term, written past the guard, is not applied, so the address never reaches his words or `learnAddress`.
- **Corrected but not hers (G39):** corrected words that match none of her lines, in either form, still reach the brain.
- **Over a read-out with a term (G39, optional from 3a98d3):** her read-out holds a term; a one-word echo heard as its heard-as form during it is flagged `overReadOut`, is not corrected, and vouches nothing.
- **Listen:** `sayWord` notes both texts in the echo references before it returns the clip, and returns `null` with no voice loaded. Because both echo checks need at least three words and the clip is one word, the clip also opens a short window (its length plus the echo tail) in which an utterance whose whole text is one of that entry's forms (the term, its say-as, or one of its heard-as forms) is her echo at any length (R10, from Task 7: the recognizer's likeliest spelling of the clip is a heard-as form, which matches neither echo check). This only drops; a longer utterance, or one after the window, goes on as usual.
- **Settings page:** add, Listen and Forget, through the page.

## Decisions made while writing (d9bb79), for the vote

- **D-1, storage in config.** The table lives in config (`voice.vocabulary`), not in a new sealed file. Config is already sealed at rest, already edited by settings, and already read by voiceControl. A new store would add RPCs for no gain. **Cost if wrong:** moving it later is a config migration.
- **D-2, correction in voiceControl, not in the brain.** This is approach A; it keeps the raw gates raw by construction. **Cost if wrong:** the phone gets nothing until a later slice moves or duplicates the call, and (vi) already wants that wait.
- **D-3, global scope only.** The only signal in main for "the active project" is the IDE's presence folders (RB38). The comment on those reads "never use them for a permission, a tool's workspace, a context…". Using them for a tie-break would be a new use. With one heard-as form per term, a global table has no ties to break. **Cost if wrong:** project-only entries wait for a later slice that picks a project signal.
- **D-4, over-read-out words are not corrected.** They may be her own read-out of outside text (3a98d3: outside text is never corrected).
- **D-5, the save guard on command phrases and names.** This goes beyond (ii)'s structural guarantee, so the page never lets him believe an entry changed a command.
- **D-6, a respelled sentence is made whole (builder check).** Streaming engines split a sentence into pieces whose text the engine chooses. Mapping those pieces back to display text is fragile, and getting it wrong would show say-as text on screen (against (vi)) or break the echo references. **Cost:** on a streaming engine, a sentence holding a respelled term starts a little later, because it is made whole before it plays. Its prosody is kept (R8). Untouched sentences are unaffected.
- **D-7, its own settings calls, not the settings patch (builder check).** A whole-list replace through `settings:save` would let a patch skip the guards and the stamps. Separate calls follow the project-watch list, which has its own select and forget calls. **Cost if wrong:** two small handlers to fold into the patch later.
- **D-8, no chains (builder check).** Step 1 corrects the raw text for the echo checks; step 3 corrects `said`, which can differ by the wake name. Refusing chains makes both corrections act the same way on the same words.

- **D-9, config writes keep the table (G39, 5f0faf).** The rule is in `ConfigStore`, so every path through it is covered, embedded and attached. **Cost:** a tool that writes `voice` whole cannot set the list (by design).
- **D-10, no web addresses (G39, 3a98d3).** Refusing addresses at save, and skipping them at match, keeps condition (iv) without touching the brain's turn intake. **Cost:** he cannot teach her to hear a spoken name as a link; that would be a later, asked-for feature.

## Left to the builder

- Exact UI styling within the hologram theme.
- Where in `evals/` the case file sits.
- How `heardRaw` is threaded through the attached client's `chat.send` parameters: an optional field, ignored when absent.
- How `selfEcho.noteSent` holds a second text for one chunk (an extra field or a second note), so long as both forms count.
