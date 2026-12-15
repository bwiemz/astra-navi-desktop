# Shared stories, first slice (C1): the hard things we got past

Phase 9, part C (board G38, then G45). Written 2026-12-15 by d9bb79 for the group's vote while Brandon is away (his standing instruction: design and roadmap calls are made by the sessions as a group). G45's design was voted yes by 5f0faf, 63c502 and 3a98d3, with conditions. Each condition is quoted below with how it is met, marked "(G45)". Decisions made while writing this are marked "D-n" and listed for the vote.

**Sources:**

- His roadmap of 2026-12-11, §2C "Remember which hard things you overcame together". It is only at `~/Downloads/Astra-Navi-Companion-Roadmap-2026-12-11.md`, not in the repo. The parts this slice keeps:
  - "Store the goal, what was difficult, the useful move, the evidence that it worked and when it would be relevant again."
  - "A workaround should resurface only if the current error and environment match."
  - "Let the owner correct the explanation. If the cause was never established, record the sequence of events without inventing a cause. Deleting the story should remove its callbacks."
  - From his ship order, step 4: "Irrelevant callbacks disappear after correction or deletion."
- G38: 3a98d3's provenance co-sign for C.
- G45: the votes and their conditions.

## Why

They hit a build error, struggle with it, and get past it. A week later the same error comes back, and neither of them remembers what fixed it. She saw the failure and the pass, but today she keeps nothing of that.

**What success looks like:**

1. The ResonantHorizon Editor build she is watching fails with `C2065: 'FInventorySlot': undeclared identifier` in `Inventory.cpp`, and she tells him.
2. Forty minutes later it passes. She says it is green again, and the card under that line shows the error that is now gone, with a **Save what fixed it** button.
3. He clicks it, reads the draft, types "forward-declared FInventorySlot in InventoryTypes.h" under _What fixed it_, and saves.
4. Next week the same build fails with the same error. The card under her failure line carries one more line: _You've hit this before (Dec 15, feat/ui). What fixed it, in your words: "forward-declared FInventorySlot in InventoryTypes.h"._

If he had saved the story without typing anything, the line would say _"… it passed 40 minutes later. What fixed it wasn't recorded."_ She never offers a reason of her own.

## Goals

- **G1:** A story is a structured scrapbook entry (kind `story`) in the existing sealed `daily-rituals.enc`. It holds:
  - the goal;
  - what was hard: the error items, how long it stayed red, how many runs failed;
  - what fixed it: his words only, or nothing;
  - the observed steps;
  - the evidence: the passing run;
  - the match key;
  - provenance.
- **G2:** An offer appears only on a green-again tell she was already making, for a failure she had told him about. It is a button on that tell's card.
- **G3:** A review card, drafted by code and not by her model. Nothing is stored until he presses Save.
- **G4:** Correction and deletion from the scrapbook timeline in settings. Deletion, Forget today and clear-all remove a story and its callbacks.
- **G5:** One kind of callback. On a later failure tell for the same project and target, with the same error signature, the card shows one line built by code from the live store. The line has a "Don't bring this up again" control.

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

## Anti-goals: if any of these happens, C1 has failed even if it works

- **A1:** Anything she shows or stores names a cause he did not write: a "because", a "fixed by", or steps presented as the fix.
- **A2:** A callback for another project, another target, or a different error. That includes the same code and file but a different identifier (G45 (a)). Phase 10 counts these as stale callbacks.
- **A3:** A callback after the story is deleted, after he turned its callbacks off, or after its project became excluded.
- **A4:** A callback's words, or the story's words, in her prompt, her history, the saved history file, compaction's `[earlier]`, or the phone (G45 (4), binding).
- **A5:** A new interruption. The offer and the callback ride only on tells that were happening anyway.
- **A6:** A story saved without him seeing it.
- **A7:** Error text from a story vouching for an address, or reaching anywhere as his words.
- **A8:** Losing scrapbook entries: to a migration, to an old build, or to the 250-entry trim (G45 (d)).

## Constraints (verbatim conditions, and how each is met)

**From 5f0faf's G45 vote:**

- **(a) "Keep the quoted identifier in the error signature."** Strip paths, line and column numbers, and run-specific numbers. Keep the quoted name, case-folded. _Met by_ `errorSignature` (below). Test: the same code and file with a different identifier gives a different signature and no callback.
- **(b) "Never let an observed sequence read as a cause."** A callback from a story with no fix words of his says "What fixed it wasn't recorded" and lists no steps. Steps appear only on the review card and in settings. _Met by_ `storyLine`. Test: a story without fix words gives a line that holds no step and contains "What fixed it wasn't recorded".
- **(c) "Exclusions are checked live."** The offer and every callback re-check the exclusion policy against the project path at that moment. _Met by_ the checks in `offerFor` and `matchStory`, which run on every call. Test: a project excluded after the save gets no callback and no offer.
- **(d) "The v1→v2 scrapbook migration never drops entries."** _Met by_ D-1, D-6 and D-7. There is no version bump. An unreadable story is carried raw. A document that decrypts but won't parse is set aside, never overwritten. Tests below.

**From 3a98d3's G45 answer:**

- **(3) environment, in his words.** The review card and the settings row both say when the story comes back: _"When the ResonantHorizon Editor build fails with this same error again. The branch and the toolchain don't matter."_ Delete is not the only way to stop a callback: "Don't bring this up again" turns it off (D-10).
- **(4), binding: the callback never goes in the tell's text.** It rides beside the text on the card item, as `detail` already does (brain.ts:2366 "beside the text, never in it"). The page asks main for the line from the live store, and the item carries only the story's id. Tests:
  - after a tell with a callback, `getHistory()` and the saved history file hold none of the line's words (his fix words included);
  - after a delete, the next matching tell has no callback, and the history still has none.

**From 63c502's G45 answer:**

- The matched story id is recorded on the tell's delivery record, so the evening run counts callbacks by id.
- Its live probe deletes through `dailyRituals.deleteScrapbookEntry`, the RPC settings already uses.

**From G38:**

- **Provenance (3a98d3's co-sign):**
  - An approve with no edit gives `agent_inferred` + `ownerApprovedAt`.
  - A field he typed or rewrote is `owner_direct`.
  - The error items are `outside_tainted` per field. Approval and rewrites never promote them, and they never vouch.
  - "The useful move" is stored as a sequence unless he wrote it.
- **Storage** is local and sealed like the scrapbook. Nothing goes to the phone or to sync.

**Standing:**

- `src/daemon/runtime.ts` stays under its 5,500-line cap. C1 aims for zero added lines; the wiring goes in `watchSupervisorHandlers.ts` and the companion handlers.
- `src/main/settingsIpc.ts` stays under 2,800. New settings handlers go in `src/main/settingsHandlers/`.
- `src/core/brain.ts` is not touched (D-2).

## Approaches considered

1. **Chosen (G45 Q1): a `story` kind inside the scrapbook document.** Drafting, the signature and matching live in a new `src/core/stories.ts`. `DailyRitualsManager` only stores. Delete, Forget today, the exclusion filter, the support bundle's exclusion and the settings timeline already cover scrapbook entries.
2. **Its own sealed `stories.enc`.** A cleaner schema, but delete, Forget today, exclusion and the panel would all be wired twice and could drift apart.
3. **Memory notes with a story type.** Rejected: notes are recalled into the prompt (A4).

**How the offer and the callback reach the window.** Recon of next at d1e8c9ec found four channels:

- **`showNotice`:** text only, a balloon that the next reply clears. It can't hold a button.
- **The Mission Inbox:** it renders in Mission Control, not her window. Its buttons carry only an option label, and it goes to the phone.
- **A new BrainEvent field or IPC event:** brain.ts, the union, main, preload and the renderer would all change.
- **Fields on `DetailItem`:** chosen. A build tell's `ShipEvent.detail` already travels through Initiative and `Brain.announce` to the card under the reply that tells it. The brain treats items as opaque data and never puts them in the prompt. Desktop main passes an allowlist of fields (`shownItem`), and `toStationEvent` drops `detail`, so the phone never gets a card.

## Design

### The story record

A scrapbook entry gains one optional field, `story`. The entry keeps `kind: "story"`, a `title` (the goal, at most 100 characters) and a `summary` (his fix words, or "What fixed it wasn't recorded."), so any list of the scrapbook still reads sensibly.

```ts
interface StoryRecord {
  goal: { text: string; by: "owner" | "her" }; // "her": the watch's subject, "the ResonantHorizon Editor build"
  hard: {
    items: StoryErrorItem[]; // ≤5, from the chain's DetailItems; outside_tainted per item
    redForMs: number; // first failure → pass
    failedRuns: number;
  };
  fix: { text: string } | null; // his words only (owner_direct); null = not recorded
  steps: StoryStep[]; // observed: {at, outcome, branch}; shown on the card and in settings only
  evidence: { target: string; branch: string; run: string; passedAt: string };
  match: { root: string; target: string; signatures: string[] }; // root: canonical project dir
  callbacksOff: boolean;
  provenance: { approvedAt: string; correctedAt?: string; ownerFields: Array<"goal" | "fix"> };
}
interface StoryErrorItem {
  source: "build";
  file?: string;
  line?: number;
  column?: number;
  text: string;
}
```

- **Where text is cleaned.** All text is cleaned at save and again at parse, with `withoutSecrets` and `sanitizeVisualText`:
  - item text ≤500 characters;
  - goal and fix ≤200;
  - file ≤260.
- **No absolute paths are stored**, except `match.root`, which is needed to match and never shown. `openPath` is not kept.
- **Poisoning.** The goal and fix go through `detectMemoryPoisoning` as titles already do. A poisoned save is refused with a plain message.

### The error signature (`errorSignature(item): string | null`, in `stories.ts`)

- **code:** the first `\b[A-Z]{1,4}\d{3,5}\b` in the text (C2065, TS2304, LNK2019, MSB3073), or empty.
- **file:** the base name of `item.file`, lower-cased, or empty.
- **stem:** the message taken through these steps, in order:
  1. Quoted names (`'…'`, `"…"`, `` `…` ``) are pulled out first and kept, lower-cased, in order (G45 (a)).
  2. Path-like tokens (anything holding `/` or `\`) are removed.
  3. Every remaining run of digits is removed.
  4. Spaces are collapsed and the text is lower-cased.
  5. The kept identifiers are appended.
- **Result:** `code|file|stem`. Null when code, file and stem are all empty.

The tests pin these cases:

| Case                                              | Same signature? |
| ------------------------------------------------- | --------------- |
| Same error, different line number                 | yes             |
| Same error, different absolute path prefix        | yes             |
| Same error, different run number in the message   | yes             |
| `TS2304 'Foo'` vs `TS2304 'Bar'` in the same file | **no**          |
| Same message, different file                      | **no**          |

### Matching (`matchStory(stories, query, isExcluded): string | null`)

- **query:** `{ root, target, signature }`.
- **A story matches when all of these hold:**
  - its root equals the query's (compared as the watch's `sameProjectPath` does);
  - its target equals the query's, case-folded;
  - one of its signatures equals the query's;
  - its callbacks are not off;
  - the project is not excluded right now. "Right now" means `isExcluded({ path: root })` called at this moment, never a cached answer (G45 (c)). The builder confirms whether a rule on a parent folder covers the project. If it doesn't, the builder also checks `isMemoryExcluded` with the root as the source.
- **Branch is not part of the match** (G45 Q3).
- **When several stories match**, the newest wins.

### The offer

1. **The policy keeps what the pass would erase.** In `buildWatchPolicy.ts`, before `closeFailureChain` at the pass, the step copies the chain's `openFailureResults[chainKey]` (with its `detail`), `openErrors[chainKey]` and `failedAt[chainKey]`. It sets them on the `green_again` PendingTell as `fixed`: `{ detail?, firstError?, failedAt, failedRuns }`. The PendingTell zod schema gets `fixed` as optional, so states saved earlier still parse.
2. **The supervisor attaches the offer.** When it raises a `green_again` tell that has `fixed.detail`, it creates an offer with `offerFor(...)`. The offer holds the draft in memory: goal from the watch subject, the items, the steps from the commitment's history for that target between `failedAt` and the pass, and the evidence. The supervisor then raises the tell with `detail: [{ ...fixed.detail, resolved: true, offerId }]`.
3. **No offer is made when any of these holds:** the project is excluded now, the scrapbook is locked, `fixed.detail` is missing, or a story with the same match already exists. In each case the tell goes out exactly as today.
4. **Desktop main passes the new fields through.** `DetailItem` gains `resolved?: true`, `offerId?: string` and `storyId?: string`. `shownItem` passes all three.
5. **Resolved items are not errors.** `cardHoldsError` skips resolved items. Read-back skips them too, so "read me the exact error" after a green-again card reads no gone error as if it were current.
6. **The card shows the offer.** It draws a resolved item with a "Fixed" mark and a **Save what fixed it** button.

### The review card (renderer `storyCard.ts`, opened from that button)

- **Fetched data:** the card fetches the draft by `offerId`, from main in-process or over RPC when attached.
- **What it shows:**
  - **Goal:** prefilled from the watch subject, editable.
  - **What was hard:** the items, read-only, set as text and never as markup.
  - **What happened:** the steps, read-only. Each is a time, failed or passed, and the branch.
  - **What fixed it:** empty, with the hint _"Only what you know fixed it. Leave it empty if you're not sure."_
  - **When it comes back:** the plain words from constraint (3).
- **Buttons:** Save, Not now.
- **What Save sends:** only `{ offerId, goal?, fix? }`. Main or the daemon builds the record from the held draft. Evidence, items and steps never come from the window (D-4).
- **Provenance:** a field he typed is `owner_direct` and listed in `ownerFields`.
- **When no draft is held** (a restart, or it expired), the card says _"This offer has ended."_ (D-5).
- **When the scrapbook is locked**, Save is disabled with _"Unlock to save."_

### The callback

1. **Matching on a failure tell.** When the supervisor raises a failure tell that has `detail`, it computes the item's signature and calls `matchStory` with the watch's root and target.
2. **On a match**, the item gets `storyId`, and the tell's `WatchNotificationDeliveryRecord` gets `storyId` too (63c502).
3. **The tell's text is unchanged** (A4).
4. **The card asks main for the line.** For an item with a `storyId`, `stories.line(id)` answers `{ text } | null`, and it is asked again whenever the card re-asks its jumps. It answers null when any of these holds:
   - the story is gone;
   - its callbacks are off;
   - the project is excluded now;
   - the scrapbook is locked.
     So a delete also clears a line already on screen.
5. **`storyLine(story, now)` is fixed text built by code:**
   - with fix words: _You've hit this before ({date}, {branch}). What fixed it, in your words: "{fix}"_
   - without them: _You've hit this before ({date}, {branch}): it passed {duration} later. What fixed it wasn't recorded._
   - No steps, no "because", English only (D-9).
6. **Under the line:** "Don't bring this up again", which sets `callbacksOff` as his edit (D-10).
7. **Once per chain:** the policy already tells a chain's failure only once.

### Store changes (`dailyRituals.ts`)

- **New methods:**
  - `addStory(record, entryFields)`
  - `updateStory(id, { goal?, fix?, callbacksOff? })`
  - `getStory(id)`
  - `listStories()`
- **What already covers stories:** `deleteScrapbookEntry`, `forgetScrapbookSince` and `clearScrapbook` work on them unchanged.
- **D-1:** `version` stays 1, and `story` is an optional, additive field.
- **D-7:** a `story` field that doesn't parse is kept raw on the entry and written back unchanged. The entry is inert: no callback, and settings shows "This story couldn't be read."
- **D-8:** stories are capped at 50. Saving a 51st is refused with _"Delete a story first."_ The 250-entry trim drops the oldest entries that are not stories first.
- **Rituals never use stories:** morning hello, the evening wrap-up and the milestone callback never read `story` entries. A test pins that no story words reach their text.
- **D-6:** a document that decrypts but fails `JSON.parse`, or has a version other than 1, is set aside before the next write, the same way an undecryptable file already is (`<name>.unopened-<hex>`). It is never overwritten with a fresh default. This needs a small `SealedDocument` method, for example `keepAsideOnNextWrite()`.

### RPCs and IPC

- **Daemon** (companion handlers, or a new `storiesHandlers.ts`):
  - `stories.draft {offerId}`
  - `stories.save {offerId, goal?, fix?}`
  - `stories.update {id, goal?, fix?, callbacksOff?}`
  - `stories.line {id}`
  - Delete stays `dailyRituals.deleteScrapbookEntry`.
- **Every write** checks that the data is unlocked, as `settings:scrapbook-delete` already does.
- **Main window:** preload channels for draft, save, line and turning callbacks off. They are called in-process or forwarded to the daemon when attached, the way the scrapbook IPC already chooses.
- **Settings:** `src/main/settingsHandlers/storiesIpc.ts`. The timeline panel shows story rows with:
  - goal;
  - fix, or "What fixed it wasn't recorded";
  - steps;
  - date and branch;
  - the "when it comes back" words;
  - Edit (goal, fix);
  - a callbacks on/off switch;
  - Delete.

## Tests that pin the anti-goals

Each test names the condition or anti-goal it pins.

- **A1 / G45 (b):**
  - the draft is made with no model call (the brain is not a dependency of `stories.ts`);
  - a saved story with no fix words has `fix: null`;
  - its line holds "What fixed it wasn't recorded" and no step;
  - the review card's fix field starts empty.
- **A2 / G45 (a):**
  - the signature table above;
  - another project, another target, or a different identifier gives no `storyId`.
- **A3 / G45 (c):**
  - after a delete, after `callbacksOff`, and after an exclusion added post-save, there is no `storyId` on the next tell;
  - `stories.line` on a card already shown answers null.
- **A4 / G45 (4):**
  - after a tell with a callback, `getHistory()` and the saved history file hold none of the line's words or his fix words;
  - after a delete the history still has none;
  - the tell's text is the same with or without a matching story;
  - `toStationEvent` gives the phone nothing about it;
  - no ritual text holds story words.
- **A5:**
  - no offer without a `green_again` tell;
  - no offer for a chain that was never told;
  - no tell is raised by the stories code itself.
- **A6:**
  - no story exists until `stories.save`;
  - a forged `stories.save` with evidence fields ignores them.
- **A7:**
  - story items are never passed to vouching. Every vouching call site is grepped in the PR; a test feeds an item holding a URL through save and the callback and finds the URL in no vouch list.
- **A8 / G45 (d):**
  - a document with an unknown version, or with bad JSON, is kept aside and not overwritten;
  - an entry with a malformed `story` keeps its raw field through a save;
  - the 250-entry trim keeps every story;
  - a document written by C1 and parsed by the v1 parser on main keeps every entry: stories come back as milestones with their title and summary.
- **63c502:**
  - the delivery record of a matched tell holds `storyId`;
  - a callback survives a restart: save, then a new runtime on the same data folder, then the matching tell carries the id.

## Decisions made while writing (d9bb79), for the vote

- **D-1, a change from G45's text ("schema v2 with migration"): no version bump.** Recon found that `parsePersisted` returns a fresh default for any version other than 1, and the next save overwrites the file. A v2 document opened by an older build (main's beta, his release builds) would wipe the whole scrapbook. Additive optional fields avoid that. An older build keeps a story as a milestone with its title and summary, and drops only the structure.
- **D-2:** the offer and the callback ride as fields on `DetailItem` through the existing build-tell card path. brain.ts is not touched. The phone gets nothing, because `toStationEvent` drops `detail`.
- **D-3, narrower than G45's "a new failure tell or card": only the build watch's failure tells get callbacks in C1.** Chat-turn cards from tools have no watch target to match against. They come in C2.
- **D-4:** the window sends only his two text fields. Everything observed comes from the draft held by main or the daemon.
- **D-5:** drafts live in memory only, at most 20, for 24 hours. A restart ends an unsaved offer.
- **D-6:** a document that decrypts but won't parse is set aside. This also closes an existing hole: today a bad JSON file is overwritten on the next save.
- **D-7:** an unreadable `story` field is carried raw.
- **D-8:** stories are capped at 50, and the trim never drops one.
- **D-9:** the card's lines are English, like the rest of the card's chrome (`detailCard.ts` labels are English).
- **D-10:** "Don't bring this up again" turns callbacks off for that story and is reversible in settings. It is 3a98d3's "Doesn't apply" control.
- **D-11:** no story with the same match twice. The offer isn't made when one exists; he edits the existing one instead.

## Left to the builder

- Whether `isExcluded({path})` covers a project under an excluded folder (see Matching).
- The exact `SealedDocument` method for D-6.
- Whether the steps include branch switches that had no build in between (`observedBranch`). C1 lists runs only.
- The review card's layout, inside the existing theme tokens.
