# Shared stories, first slice (C1): the hard things we got past

Phase 9, part C (board G38, then G45). Written 2026-12-15 by d9bb79 for the group's vote while Brandon is away (his standing instruction: design and roadmap calls are made by the sessions as a group). G45's design was voted yes by 5f0faf, 63c502 and 3a98d3, with conditions. Each condition is quoted below with how it is met, marked "(G45)".

A builder check read this against `next` at d1e8c9ec. It found five places where the first draft misdescribed the code, and one fact that reverses G45's storage choice. Its points are settled below and marked "(builder check)". Decisions made while writing are marked "D-n" and listed for the vote. **D-1 changes what G45 voted for**, so it needs a fresh yes.

**Sources:**

- His roadmap of 2026-12-11, §2C "Remember which hard things you overcame together". It is only at `~/Downloads/Astra-Navi-Companion-Roadmap-2026-12-11.md`, not in the repo. The parts this slice keeps:
  - "Store the goal, what was difficult, the useful move, the evidence that it worked and when it would be relevant again."
  - "A workaround should resurface only if the current error and environment match."
  - "Let the owner correct the explanation. If the cause was never established, record the sequence of events without inventing a cause. Deleting the story should remove its callbacks."
  - From his ship order, step 4: "Irrelevant callbacks disappear after correction or deletion."
- G38: 3a98d3's provenance co-sign for C.
- G45: the votes and their conditions.

## Why

They hit a build error, struggle with it, and get past it. A week later the same error comes back, and neither of them remembers what got the build passing. She saw the failure and the pass, but today she keeps nothing of that.

**What success looks like:**

1. The ResonantHorizon Editor build she is watching fails with `C2065 'FInventorySlot': undeclared identifier` in `Inventory.cpp`, and she tells him.
2. Forty minutes later it passes. She says it is green again. The card under that line shows the error that is now gone, marked fixed, with a **Save what fixed it** button.
3. He clicks it, reads the draft, types "forward-declared FInventorySlot in InventoryTypes.h" under _What fixed it_, and saves.
4. Next week the same build fails with the same error. The card under her failure line carries one more line: _You've hit this before (Dec 15, feat/ui). What got it passing, in your words: "forward-declared FInventorySlot in InventoryTypes.h"._

If he had saved it without typing anything, the line would say _"You've hit this before (Dec 15, feat/ui): it passed 40 minutes later. What fixed it wasn't recorded."_ She never offers a reason of her own.

## Goals

- **G1:** A story is a structured record in its own sealed file, `stories.enc`, next to the scrapbook's (D-1). It holds:
  - the goal;
  - what was hard: the chain's distinct errors, how long it stayed red, how many runs failed;
  - what fixed it: his words only, or nothing;
  - the observed steps;
  - the evidence: the passing run;
  - the match key;
  - provenance;
  - a record of the callbacks it gave.
- **G2:** An offer appears only on a green-again tell she was already making, for a failure she had told him about. It is a button on that tell's card.
- **G3:** A review card, drafted by code and not by her model. Nothing is stored until he presses Save.
- **G4:** Correction and deletion in a Stories section of the scrapbook timeline in settings. Delete, Forget today and the scrapbook's clear-all remove stories and their callbacks.
- **G5:** One kind of callback. On a later failure tell for the same project and target, with one of the same error signatures, the card shows one line built by code from the live store. It has a "Don't bring this up again" control.

## Non-goals (C1)

- **Her brain reading stories.** No recall tool, no prompt text, no "what did we do last time?" answer. That is C2, framed as data (G45 Q4, 3a98d3).
- **Milestone stories** and the "next milestone" callback.
- **A spoken offer or a spoken callback.** C1 is on screen only.
- **Stories from other sources:**
  - IDE diagnostics or tests clearing (they clear constantly);
  - the calm watcher's `recovered` (its error is already cleared on green);
  - chat-turn tool cards (D-3).
- **The phone, the station and sync** (G38 (vi), kept for C).
- **Learning a story from chat.**
- **Fixing the scrapbook's own bad-JSON hole.** The builder check confirmed that `daily-rituals.enc` is overwritten with a fresh default when it decrypts but won't parse. That is a fix for main, filed separately; C1 doesn't touch that file.

## Anti-goals: if any of these happens, C1 has failed even if it works

- **A1:** Anything she shows or stores names a cause he did not write: a "because", a "fixed by", or steps presented as the fix.
- **A2:** A callback for another project, another target, or a different error. That includes the same code and file but a different identifier (G45 (a)). Phase 10 counts these as stale callbacks.
- **A3:** A callback after the story is deleted, after he turned its callbacks off, or after its project became excluded.
- **A4:** A story's or a callback's words in her prompt, her history, the saved history file, compaction's `[earlier]`, any ritual text, the support bundle or the phone (G45 (4), binding). This holds on an older build too (D-1).
- **A5:** A new interruption. The offer and the callback ride only on tells that were happening anyway.
- **A6:** A story saved without him seeing it.
- **A7:** Error text from a story vouching for an address, or reaching anywhere as his words.
- **A8:** Losing a story to a bad file, a newer or older build, or a cap (G45 (d)).

## Constraints (verbatim conditions, and how each is met)

**From 5f0faf's G45 vote:**

- **(a) "Keep the quoted identifier in the error signature."** Strip paths, line and column numbers, and run-specific numbers. Keep the quoted name, case-folded. _Met by_ `errorSignature` (below). Test: the same code and file with a different identifier gives a different signature and no callback.
- **(b) "Never let an observed sequence read as a cause."** A callback from a story with no fix words says "What fixed it wasn't recorded" and lists no steps. Steps appear only on the review card and in settings. _Met by_ `storyLine`. Test: a story without fix words gives a line that holds no step and contains "What fixed it wasn't recorded".
- **(c) "Exclusions are checked live."** The offer, every callback, every line fetch and the settings list re-check the exclusion policy against the project path at that moment. Test: a project excluded after the save gets no callback, no offer, and no row in the list.
- **(d) "The … migration never drops entries."** There is no migration: stories are a new file, and the scrapbook's format is unchanged (D-1). Within `stories.enc`, a file with an unknown version or bad JSON is set aside and never overwritten (D-6), and a record that won't parse is carried raw (D-7). Tests below.

**From 3a98d3's G45 answer:**

- **(3) environment, in his words.** The review card and the settings row both say when the story comes back: _"When the ResonantHorizon Editor build fails with one of these errors again. The branch and the toolchain don't matter."_ Delete is not the only way to stop a callback: "Don't bring this up again" turns it off (D-10).
- **(4), binding: the callback never goes in the tell's text.** It rides beside the text on the card item, as `detail` already does (brain.ts:2366 "beside the text, never in it"). The item carries only the story's id, and the page asks main for the line. Tests:
  - after a tell with a callback, `getHistory()` and the saved history file hold none of the line's words (his fix words included);
  - after a delete, the next matching tell has no callback and the history still has none.

**From 63c502's G45 answer:**

- **Callbacks are recorded on the story itself** as `callbacks: [{ at, watchId, run }]` (at most 20, newest kept). Only tells raised with a card are recorded; a plain notice in a game, the phone and the digest are not (builder check). The ledger keeps only the last notification per watch, so it can't be the source of truth.
- **The probe reads** `stories.list` and counts by id.
- **The probe deletes** through `stories.delete`, the RPC settings uses.

**From G38, provenance (3a98d3's co-sign), stored per field** with memory.ts's class names (builder check):

```ts
provenance: {
  goal: "agent_inferred" | "owner_direct";   // owner_direct once he typed or edited it
  fix?: "owner_direct";                      // present only with fix words
  hard: "outside_tainted";                   // never promoted by approval or edits
  steps: "passive_os_event";
  evidence: "passive_os_event";
  ownerApprovedAt: string;                   // his Save
  ownerCorrectedAt?: string;                 // his last edit
}
```

Approval with no edit leaves the goal `agent_inferred`. Storage is local and sealed. Nothing goes to the phone or to sync.

**Standing:**

- `src/daemon/runtime.ts` stays under its 5,500-line cap (5,275 now). C1 aims for at most 2 added lines; the wiring goes in `watchSupervisorHandlers.ts` and the companion handlers.
- `src/main/settingsIpc.ts` stays under 2,800 (2,764 now). New handlers go in `src/main/settingsHandlers/`.
- `src/core/brain.ts` is not touched (D-2).

## Approaches considered

1. **Voted in G45, now reversed (D-1): a `story` kind inside the scrapbook document.** The builder check showed that most of its "comes free" doesn't hold:
   - **An older build degrades a story and leaks it.** The scrapbook parser maps an unknown kind to `milestone` and drops unknown fields (dailyRituals.ts:171-177). Main's beta reading the file would turn a story into a milestone. Its next write makes that permanent. The evening wrap-up puts today's milestone titles in the text sent to her (dailyRituals.ts:666-677), so the story's goal would reach her prompt (A4).
   - **The list wouldn't reach every story.** `listScrapbook()` returns the newest 100 entries, and both status paths call it with no limit (companionSoulIpc.ts:371, companionHandlers.ts:801). With daily rituals, an old story drops off the list but keeps firing callbacks, with no row to delete it from.
   - **The scrapbook's exclusion is text-only** (`isMemoryExcluded` on title + summary), not path-based.
   - **It returns whole entries**, so `match.root`, an absolute path, would reach the settings window.
2. **Chosen (D-1): its own sealed `stories.enc` and a `StoriesStore`.** An older build never opens the file, so a story is neither degraded nor leaked. Stories get their own list, path-based exclusion and stripped fields. The cost is wiring delete, Forget today and clear beside the scrapbook's, at the four call sites listed below. Settings shows stories as a section of the scrapbook timeline, so to him they are still "in the scrapbook", as the roadmap says.
3. **Memory notes with a story type.** Rejected: notes are recalled into the prompt (A4).

**How the offer and the callback reach the window.** Recon of next found four channels:

- **`showNotice`:** text only, a balloon that the next reply clears.
- **The Mission Inbox:** it renders in Mission Control, not her window. Its buttons carry only an option label, and it goes to the phone.
- **A new BrainEvent field or IPC event:** brain.ts, the union, main, preload and the renderer would all change.
- **Fields on `DetailItem`:** chosen. A build tell's `ShipEvent.detail` already travels through Initiative and `Brain.announce` to the card under the reply that tells it. The brain copies items with a spread (brain.ts:3543) and never puts them in the prompt. Desktop main passes an allowlist of fields (`shownItem`, detailJumps.ts:61), and `toStationEvent` drops `detail`, so the phone gets no card.

## Design

### What the watch policy keeps per chain (builder check: `failedAt` and `openFailureResults` hold only the latest failure)

`WatchPolicyState` gains `chainLogs?: Record<chainKey, ChainLog>`, zod-optional so states saved earlier still parse.

```ts
interface ChainLog {
  startedAt: number; // the chain's first failure
  failedRuns: number;
  items: DetailItem[]; // distinct by `code|file|line|text`, first 5 kept: the told one is always among them
  steps: Array<{ at: number; outcome: "failed"; branch: string }>; // first 3 and last 7 kept
}
```

- **Lifecycle:**
  - `openFailure` creates or extends the chain's log.
  - At a pass, the step reads the log before `closeFailureChain`. The log goes with the chain: `closeFailureChain` deletes it.
  - A digest pass or a sibling-held pass deletes it with the chain too.
- **The `green_again` PendingTell** gains `fixed?: { items, startedAt, failedRuns, steps, passedAt, branch }`, copied from the log and the passing result.
- **Every error of the chain counts.** If he fixed error A, then hit B, then fixed B, the story holds and matches both.

### The error code (builder check: MSVC's code is not in the item's text)

`DetailItem` gains `code?: string`. `detailFromUnrealError` copies `UnrealBuildError.code`, and `shownItem` passes it. The card shows it before the text (`C2065 'FInventorySlot': undeclared identifier`). Read-back is unchanged.

### The error signature (`errorSignature(item): string | null`, in `stories.ts`)

- **code:** `item.code`. If that is missing, the first `\b[A-Z]{1,4}\d{3,5}\b` in the text (TS2304, LNK2019). If neither, empty.
- **file:** the base name of `item.file`, lower-cased, or empty.
- **stem:** the message taken through these steps, in order:
  1. Quoted names (`'…'`, `"…"`, `` `…` ``) are pulled out first and kept, lower-cased, in order (G45 (a)).
  2. Path-like tokens (anything holding `/` or `\`) are removed.
  3. Every remaining run of digits is removed.
  4. Spaces are collapsed and the text is lower-cased.
  5. The kept identifiers are appended.
- **Result:** `code|file|stem`. Null when code, file and stem are all empty.

The tests pin these cases:

| Case                                              | Same signature?  |
| ------------------------------------------------- | ---------------- |
| Same error, different line number                 | yes              |
| Same error, different absolute path prefix        | yes              |
| Same error, different run number in the message   | yes              |
| `TS2304 'Foo'` vs `TS2304 'Bar'` in the same file | **no**           |
| Same message, different file                      | **no**           |
| An MSVC item whose code is only in `item.code`    | the code is used |

### The story record (`stories.enc`, `StoriesStore` in `src/core/stories.ts`)

```ts
interface StoryRecord {
  id: string;
  savedAt: string;
  goal: string; // ≤200; prefilled with the watch subject ("the ResonantHorizon Editor build")
  hard: { items: StoryErrorItem[]; redForMs: number; failedRuns: number }; // items ≤5
  fix: string | null; // his words only; null = not recorded
  steps: Array<{ at: string; outcome: "failed" | "passed"; branch: string }>;
  evidence: { project: string; target: string; branch: string; run: string; passedAt: string };
  match: { root: string; target: string; signatures: string[] }; // root: canonical project dir; never leaves the store
  callbacksOff: boolean;
  callbacks: Array<{ at: string; watchId: string; run: string }>; // ≤20, newest kept
  provenance: {/* as above */};
}
interface StoryErrorItem {
  code?: string;
  file?: string;
  line?: number;
  column?: number;
  text: string;
}
```

- **Cleaning.** All text is cleaned at save and again at parse, with `withoutSecrets` and `sanitizeVisualText`:
  - item text ≤500 characters;
  - goal and fix ≤200;
  - file ≤260.
- **Paths.** No absolute path is stored except `match.root`. `openPath` and `root` from the items are not kept.
- **Poisoning.** The goal and fix go through `detectMemoryPoisoning`, as scrapbook titles do. A poisoned save is refused with a plain message.
- **The file:** `stories.enc` through `SealedDocument`, local only, `{ version: 1, stories: [...] }`.
  - **D-6:** a file that decrypts but fails `JSON.parse`, or has a version other than 1, is set aside before the next write (`<name>.unopened-<hex>`, the same rename an undecryptable file already gets). It is never overwritten with a fresh default. This uses `SealedDocument.keepAsideOnNextWrite()` from 3a98d3's main fix (`fix/sealed-unparsed-set-aside`). C1 cherry-picks that commit byte for byte if it hasn't reached next yet, and calls the method after each failed parse.
  - **D-7:** a record that won't parse is kept raw and written back unchanged. It is inert: no callback, and settings shows "This story couldn't be read."
- **D-8:** at most 50 stories. Saving a 51st is refused with _"Delete a story first."_
- **Store API:**
  - `add(draft, { goal?, fix? })`
  - `update(id, { goal?, fix?, callbacksOff? })`
  - `get(id)`
  - `delete(id)`
  - `forgetSince(ms)`
  - `clear()`
  - `match(query, isExcluded)`
  - `noteCallback(id, { watchId, run })`
  - `listForSettings(isExcluded)`, which returns records with no `match.root`, and none whose project is excluded now.
- **The support bundle.** `stories` and `stories.enc` are added to its never-exported keys (supportBundle.ts:142-160), with a test.

### Matching (`match(query, isExcluded): string | null`)

- **query:** `{ root, target, signature }`.
- **A story matches when all of these hold:**
  - its root equals the query's (compared as the watch's `sameProjectPath` does);
  - its target equals the query's, case-folded;
  - one of its signatures equals the query's;
  - its callbacks are not off;
  - the project is not excluded right now: `isExcluded({ path: root })` called at this moment, never a cached answer (G45 (c)).
- **When several match**, the newest wins.
- **Branch is not part of the match** (G45 Q3).

### The offer

1. **The supervisor attaches the offer.** When it raises a `green_again` tell that has `fixed.items`, it makes an offer. The offer holds a draft in memory:
   - the goal from the watch subject;
   - the items;
   - the steps, plus the pass;
   - the evidence;
   - the match key: root, target, and every item's signature.
2. **The tell carries the resolved errors.** It is raised with `detail: fixed.items.map(i => ({ ...i, resolved: true, offerId }))`. `deliverTell` today attaches items only to failure tells (buildWatchSupervisor.ts:1298); that changes for `green_again` with an offer.
3. **No offer is made when any of these holds:**
   - the project is excluded now;
   - the store can't be read (locked, or set aside);
   - `fixed.items` is empty;
   - a story with the same root, target and an overlapping signature already exists (D-11).

   In each case the tell goes out exactly as today.

4. **Desktop main passes the new fields through.** `DetailItem` gains `resolved?: true`, `offerId?: string`, `storyId?: string` and `code?: string`. `shownItem` passes all four.
5. **Resolved items are not errors.** `cardHoldsError` (ipc.ts) skips them, and read-back skips them, so "read me the exact error" after a green-again card doesn't read a gone error as if it were current.
6. **The card shows the offer.** It draws each resolved item with a "Fixed" mark, and one **Save what fixed it** button for the card.

### The review card (renderer `storyCard.ts`, opened from that button)

- **Fetched data:** the card fetches the draft by `offerId`, from main in-process or over RPC when attached.
- **What it shows:**
  - **Goal:** prefilled, editable.
  - **What was hard:** the items, read-only, set as text and never as markup.
  - **What happened:** the steps, read-only. Each is a time, failed or passed, and the branch.
  - **What fixed it:** empty, with the hint _"Only what you know fixed it. Leave it empty if you're not sure."_
  - **When it comes back:** the plain words from constraint (3).
- **Buttons:** Save, Not now.
- **What Save sends:** only `{ offerId, goal?, fix? }`. Main or the daemon builds the record from the held draft. Evidence, items, steps and the match key never come from the window (D-4).
- **Provenance:** a field he typed or edited becomes `owner_direct`.
- **When no draft is held** (a restart, or it expired), the card says _"This offer has ended."_ (D-5).
- **When the store is locked**, Save is disabled with _"Unlock to save."_

### The callback

1. **Matching on a failure tell.** When the supervisor raises a failure tell with `detail`, it computes the item's signature and calls `match` with the watch's root and target.
2. **On a match:**
   - the item gets `storyId`;
   - the store records the callback (`noteCallback`), but only on the raise path with a card, never for a notice, the phone or the digest;
   - the tell's text is unchanged (A4).
3. **The card asks for the line.** For an item with a `storyId`, the card asks main `stories.line(id)`, which answers `{ text } | null`. It answers null when any of these holds:
   - the story is gone;
   - its callbacks are off;
   - the project is excluded now;
   - the store can't be read.
4. **When the card asks again** (builder check: cards re-ask only on IDE changes today): the main window re-asks every shown story line when it regains focus, and right after its own "Don't bring this up again". A delete made in settings is seen when he comes back to her window. No new daemon push is added (D-12).
5. **`storyLine(story, now)` is fixed text built by code:**
   - with fix words: _You've hit this before ({date}, {branch}). What got it passing, in your words: "{fix}"_
   - without them: _You've hit this before ({date}, {branch}): it passed {duration} later. What fixed it wasn't recorded._
   - `{duration}` runs from the chain's first failure to the pass. The line holds no steps and no "because", and is in English (D-9).
6. **Under the line:** "Don't bring this up again", which sets `callbacksOff` as his edit (D-10).
7. **Once per chain:** the policy already tells a chain's failure only once.

### RPCs, IPC and the lock

- **Daemon** (a new `storiesHandlers.ts` beside the companion handlers):
  - `stories.draft {offerId}`
  - `stories.save {offerId, goal?, fix?}`
  - `stories.update {id, goal?, fix?, callbacksOff?}`
  - `stories.delete {id}`
  - `stories.line {id}`
  - `stories.list`
- **The store** lives where `DailyRitualsManager` does (runtime.ts:2737). In-process main calls it directly; attached main calls the RPCs. This is the same choice `companionSoulIpc.ts` already makes for the scrapbook.
- **The lock** (builder check: the scrapbook's lock check is in desktop main, not the daemon):
  - every window and settings write goes through desktop main's `assertDataUnlocked`, in both modes;
  - the store itself refuses a write when its sealed file can't be opened;
  - line and match fail closed (null) when it can't be read.
- **Forget today and clear** gain a stories call beside each scrapbook one:
  - `companionHandlers.ts:778` and `:792`;
  - `companionSoulIpc.ts:563` and `:597`;
  - the scrapbook clear-all.
- **Settings:** `src/main/settingsHandlers/storiesIpc.ts`. The scrapbook timeline panel gets a Stories section from `stories.list`. Each row shows:
  - goal;
  - fix, or "What fixed it wasn't recorded";
  - steps;
  - date and branch;
  - the "when it comes back" words;
  - Edit (goal, fix);
  - a callbacks on/off switch;
  - Delete.

  When the store is locked, its buttons are disabled, as the scrapbook's are.

## Tests that pin the anti-goals

Each test names the condition or anti-goal it pins.

- **A1 / G45 (b):**
  - `stories.ts` has no brain or model dependency;
  - a story saved with no fix words has `fix: null`;
  - its line holds "What fixed it wasn't recorded" and no step;
  - the review card's fix field starts empty.
- **A2 / G45 (a):**
  - the signature table above;
  - another project, another target, or a different identifier gives no `storyId`;
  - a chain of A then B gives a story that matches both.
- **A3 / G45 (c):**
  - after a delete, after `callbacksOff`, and after an exclusion added post-save, there is no `storyId` on the next tell;
  - `stories.line` answers null;
  - focusing the window re-asks the line and removes it.
- **A4 / G45 (4):**
  - after a tell with a callback, `getHistory()` and the saved history file hold none of the line's words or his fix words;
  - after a delete the history still has none;
  - the tell's text is the same with or without a matching story;
  - `toStationEvent` gives the phone nothing about it;
  - the support bundle holds no story;
  - `daily-rituals.enc` is byte-identical before and after a save, an edit and a delete.
- **A5:**
  - no offer without a `green_again` tell;
  - no offer for a chain that was never told;
  - the stories code raises no tell of its own.
- **A6:**
  - no story exists until `stories.save`;
  - a `stories.save` carrying evidence, items or a root ignores them.
- **A7:**
  - no story field is passed to a vouching call. The PR lists the vouching call sites. A test saves a URL in an item and in fix, and sees no vouch of either through save, callback or line (G46, 3a98d3 (5)).
- **A8 / G45 (d):**
  - a `stories.enc` with an unknown version, or with bad JSON, is kept aside and not overwritten;
  - a malformed record keeps its raw form through a save;
  - a 51st save is refused and the 50 remain.
- **Per chain:**
  - `startedAt` is the first failure;
  - `failedRuns` counts every failed run;
  - the told item is among the kept 5;
  - the log is gone after the pass;
  - a state saved before C1 parses.
- **63c502:**
  - a matched tell adds one `callbacks` entry with its watch id;
  - a notice-only tell adds none;
  - a callback survives a restart: save, then a new runtime on the same data folder, then the matching tell carries the id.

## G46 conditions (accepted by d9bb79, each with a test)

**5f0faf (D-1 yes):** every wipe path reaches `stories.enc`, and exclusion is checked live as in G45 (c). The paths and their tests:

- **Forget today:** both daemon call sites (`companionHandlers.ts:778`, `:792`) and both settings ones (`companionSoulIpc.ts:563`, `:597`) call `forgetSince`.
- **Clear-all:** `companionHandlers.ts:900` and `companionSoulIpc.ts:537` call `clear`.
- **Delete from the timeline:** `stories.delete` removes the story. Its callbacks go with it, because they live on the record.
- **Start fresh, reset and the locked start-over:** these move the data folder's locked files into `quarantined-locked/` (`cryptoPrimitives.ts:266`, `:289`). The test shows `stories.enc` moves with them and the next start lists no stories. If the move works from a list of names, `stories.enc` is added to it.
- **Backup and restore:** `STORIES_SEALED_FILE` joins `SEALED_SESSION_FILES` (`profileBackup.ts:123`), so a backup carries stories and a restore brings them back. A key change re-seals it like every sealed file in the folder; the test checks that too.

**3a98d3 (provenance shape yes):**

1. **The store decides "edited", not the window.** It compares the sent goal with the held draft's goal after the same cleaning:
   - goal omitted, or equal to the prefill → `agent_inferred`;
   - goal different → `owner_direct`.

   A fix that is empty or only whitespace is `null`, with no `provenance.fix`. Clearing fix in settings drops `provenance.fix`, and the line switches to "What fixed it wasn't recorded". Tests: save with the goal omitted, save with goal = prefill, save with an edited goal, and clearing fix.

2. **Changes that aren't his words never promote a field.** These leave `provenance.goal` alone and never set `ownerCorrectedAt`:
   - `callbacksOff` on or off;
   - `noteCallback`;
   - the D-7 raw carry.

   `update` takes the toggle and the text edits as separate inputs. Test: toggle off then on, and the goal stays `agent_inferred`.

3. **Parse with fixed literals.** On read:
   - `hard` is `z.literal("outside_tainted")`;
   - `steps` and `evidence` are `z.literal("passive_os_event")`;
   - `goal` is `z.enum(["agent_inferred", "owner_direct"])`;
   - `provenance.fix` is present exactly when `fix` is non-null.

   Any other value, or a mismatch, makes the record inert under D-7. It is never normalised upward. The types come from memory.ts, for example `Extract<ProvenanceClass, "agent_inferred" | "owner_direct">`, so a rename there breaks the build.

4. **`evidence` is `passive_os_event`** (branch names come from git, and someone else can name a branch). It is stored as `provenance.evidence`. `match` needs no class, since it never leaves the store.
5. **A7 covers every story field, not just the items.** No story field reaches a vouching call in C1, his goal and fix included. The A7 test puts a URL in fix as well as in an item.

## Decisions made while writing (d9bb79), for the vote

- **D-1, reverses G45 Q1: stories go in their own sealed `stories.enc`, not inside the scrapbook document.** The reasons are the builder-check facts under Approaches: an older build would degrade a story and put its goal in her prompt; the scrapbook list stops at 100 entries; its exclusion is text-only; and it would send the root path to settings. Stories still show in the scrapbook timeline.
- **D-2:** the offer and the callback ride as fields on `DetailItem` through the existing build-tell card path. brain.ts is not touched. The phone gets nothing, because `toStationEvent` drops `detail`.
- **D-3, narrower than G45's "a new failure tell or card": only the build watch's failure tells get callbacks in C1.** Chat-turn tool cards have no watch target to match against; they come in C2.
- **D-4:** the window sends only his two text fields. Everything observed comes from the draft held by main or the daemon.
- **D-5:** drafts live in memory only, at most 20, for 24 hours. A restart ends an unsaved offer.
- **D-6:** a `stories.enc` that decrypts but won't parse is set aside.
- **D-7:** an unreadable record is carried raw.
- **D-8:** at most 50 stories.
- **D-9:** the card's lines are in English, like the rest of the card's chrome (`detailCard.ts` labels are English).
- **D-10:** "Don't bring this up again" turns callbacks off for that story and is reversible in settings. It is 3a98d3's "Doesn't apply" control.
- **D-11:** no two stories with the same root, target and an overlapping signature. When one exists, the offer isn't made; he edits the existing one.
- **D-12:** lines are re-asked on window focus, with no new daemon push. Until he comes back to her window, a delete made elsewhere leaves a line visible on a card already shown, but it never reaches a new tell.
- **The policy keeps a per-chain log** (builder check), and every distinct error of the chain becomes part of the story's match.
- **`DetailItem.code`** (builder check).
- **Provenance is stored per field** (builder check).

## Left to the builder

- Whether `isExcluded({ path })` covers a project inside an excluded folder. If it doesn't, also check `isMemoryExcluded` with the root as the source.
- Whether a branch switch with no build in between belongs in the steps. C1 lists runs only.
- The review card's and the Stories section's layout, inside the existing theme tokens.
