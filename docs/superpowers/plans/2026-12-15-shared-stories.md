# Shared Stories (C1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After a watched build passes again, she can save a short story of what was hard and what fixed it, in his words only. When the same error comes back on the same project and target, the failure card shows one line about it. The line is built by code from the live store and never enters her prompt.

**Architecture:**

- **Storage:** a new sealed `stories.enc` behind a `StoriesStore`.
- **Watch policy:** keeps a per-chain log, so a pass can make an offer.
- **Transport:** the offer and the callback travel as fields on `DetailItem`, through the existing build-tell card path, so brain.ts is not touched.
- **Window and settings:** the window asks main for each line, and settings lists stories in the scrapbook timeline.

**Tech Stack:** TypeScript (strict), Node 24, Electron, zod, vitest (happy-dom for renderer tests).

**Spec:** `docs/superpowers/specs/2026-12-15-shared-stories-design.md` (G45, G46). Read its "Constraints" and "G46 conditions" sections first. They are binding.

## Global Constraints

- **Base and target:**
  - Branch `feat/shared-stories` from `origin/next`. One PR into `next`.
  - Before calling work done: `npm run check` green and e2e green, then a code review.
- **Hot files:**
  - `src/core/brain.ts` is **not modified**.
  - `src/daemon/runtime.ts` gets ≤12 added lines (cap 5,500; 5,275 now).
  - `src/main/settingsIpc.ts` stays ≤2,800 (2,764 now). New handlers go in `src/main/settingsHandlers/`.
- **Prettier:** only on new files and on lines you wrote. Never `--write` a whole existing file.
- **Copy, exactly:**
  - Line with fix: `You've hit this before ({date}, {branch}). What got it passing, in your words: "{fix}"`
  - Line without fix: `You've hit this before ({date}, {branch}): it passed {duration} later. What fixed it wasn't recorded.`
  - When-words: `When the {project} {target} build fails with one of these errors again. The branch and the toolchain don't matter.`
  - Fix hint: `Only what you know fixed it. Leave it empty if you're not sure.`
  - Offer button: `Save what fixed it`. Callback control: `Don't bring this up again`.
  - Card states: `This offer has ended.` / `Unlock to save.` / `Delete a story first.` / `This story couldn't be read.`
- **Limits:**
  - items ≤5 per story, item text ≤500 characters, file ≤260;
  - goal and fix ≤200;
  - stories ≤50;
  - callbacks ≤20 per story (newest kept);
  - drafts ≤20, kept 24 h, in memory only;
  - chain log: items ≤5 distinct, steps = first 3 + last 7.
- **Provenance names** come from `src/core/memory.ts` `ProvenanceClass`:
  - goal: `agent_inferred | owner_direct`;
  - fix: `owner_direct`;
  - hard: `outside_tainted`;
  - steps and evidence: `passive_os_event`.
- **The window sends only his text.** It never sends a cause, a step, an item, a root or evidence. `stories.save` takes `{offerId, goal?, fix?}` only.
- **Every live run** sets `ASTRA_NAVI_NO_OS_KEYRING=1`. Never touch his keyring, never use his real desktop in tests, and never edit `plugins/`.

## Review Focus

1. **A watch that fails A, then B, then passes:** the story must hold and match both errors. The told one (A) must survive the 5-item cap even when B repeats. Owned by Task 3: `keeps the told item when later failures fill the log`.
2. **A Save that echoes the prefilled goal unchanged:** the goal must stay `agent_inferred`. Owned by Task 2: `goal equal to the prefill stays agent_inferred`.
3. **Exclusion added after the save, while a card is already on screen:** focusing the window must clear the line, and the next tell must carry no `storyId`. Owned by Task 4 (no storyId) and Task 7: `focus re-asks and removes an excluded story's line`.
4. **The daemon restarts between the failure and the pass:** the offer must still be made from the persisted chain log, and an older saved state with no `chainLogs` must parse. Owned by Task 3: `a state saved without chainLogs parses` and `chain log survives a policy state round-trip`.
5. **An item without an error code, holding only a quoted name (a test failure, a linker message):** the signature must still be non-null and identifier-specific. Owned by Task 1: `signature without code keeps quoted identifiers`.

---

### Task 1: Card item fields, error code, signature and line text

**Files:**

- Modify:
  - `src/shared/ipc.ts`: `DetailItem` ~257, `cardHoldsError` ~277
  - `src/core/detailItems.ts:52-63`: `detailFromUnrealError`
  - `src/main/detailJumps.ts:61-68`: `shownItem`
- Create: `src/core/stories.ts`
- Test:
  - `tests/stories.test.ts` (new)
  - `tests/detailItems.test.ts`, `tests/detailJumps.test.ts` (add cases)

**Interfaces:**

- Produces:
  - `DetailItem` gains `code?: string; resolved?: true; offerId?: string; storyId?: string`.
  - `cardHoldsError` skips items with `resolved === true`.
  - `shownItem` passes `code`, `resolved`, `offerId` and `storyId`.
  - In `src/core/stories.ts`:
    - `export function errorSignature(item: Pick<DetailItem, "code" | "file" | "text">): string | null`
    - `export function storyLine(story: StoryLineInput, now: Date): string`, where `StoryLineInput = { savedAt: string; fix: string | null; evidence: { branch: string }; hard: { redForMs: number } }`
    - `export function whenWords(project: string, target: string): string`
    - `export function formatDuration(ms: number): string` gives "40 minutes", "2 hours", "1 day"; under a minute is "a minute".

- [ ] **Step 1: Write the failing tests.** In `tests/stories.test.ts`, the signature table from the spec:
  - `same error at another line has the same signature`
  - `same error under another absolute path has the same signature`
  - `run numbers in the message don't change the signature`
  - `TS2304 'Foo' and 'Bar' in the same file differ` (G45 (a))
  - `same message in another file differs`
  - `uses item.code when the text has none`: `{code:"C2065", file:"Inventory.cpp", text:"'FInventorySlot': undeclared identifier"}` gives a signature starting `"C2065|inventory.cpp|"`.
  - `signature without code keeps quoted identifiers`
  - `all-empty item gives null`

  Line tests:
  - `line with fix words quotes them`: exactly `You've hit this before (Dec 15, feat/ui). What got it passing, in your words: "forward-declared X"`.
  - `line without fix says it wasn't recorded and lists no steps`: contains `What fixed it wasn't recorded.` and `it passed 40 minutes later`, and contains none of the words `because`, `fixed by` or `switched`.

  In `tests/detailItems.test.ts`: `detailFromUnrealError copies the error code`. In `tests/detailJumps.test.ts`: `shownItem passes code, resolved, offerId and storyId, and still drops openPath and root`. In a new `cardHoldsError` case in `tests/detailItems.test.ts`: `a card of resolved items holds no error`.

- [ ] **Step 2: Run and see them fail.** `npx vitest run tests/stories.test.ts tests/detailItems.test.ts tests/detailJumps.test.ts`. Expected: FAIL (module not found / missing fields).

- [ ] **Step 3: Implement.** The signature algorithm is exactly the spec's "The error signature" steps 1-5, joined as `code|file|stem`. Dates use `en-US` `{month:"short", day:"numeric"}`. `formatDuration` rounds to whole minutes, hours or days.

- [ ] **Step 4: Run and see them pass.** Same command → PASS. Then `npx tsc --noEmit -p .` → 0 errors.

- [ ] **Step 5: Commit.** `feat(stories): card items carry code and story fields; the error signature and the fixed line text`.

### Task 2: StoriesStore (sealed `stories.enc`)

**Files:**

- Create: `src/core/storiesStore.ts`
- Modify:
  - `src/core/sealedFile.ts`: **no body of our own.** `SealedDocument.keepAsideOnNextWrite(): void` comes from 3a98d3's commit on `fix/sealed-unparsed-set-aside` (into main). If it isn't in `origin/next` yet, cherry-pick that commit byte for byte; the controller gives you its SHA. Call it after **each** failed parse (unknown version or bad JSON), because a read that decrypts clears the flag. It is a no-op when no sealed copy exists.
  - `src/core/profileBackup.ts:123`: add `STORIES_SEALED_FILE` to `SEALED_SESSION_FILES`.
  - `src/core/supportBundle.ts:142-160`: add `"stories"` to the never-exported keys.
- Test:
  - `tests/storiesStore.test.ts` (new)
  - `tests/sealedFile.test.ts`, `tests/supportBundle.test.ts`, the profile backup test (add cases)

**Interfaces:**

- Consumes: `errorSignature`, `storyLine` (Task 1).
- Produces:
  - `export const STORIES_SEALED_FILE = "stories.enc"`
  - `export interface StoryDraft { goal: string; items: StoryErrorItem[]; redForMs: number; failedRuns: number; steps: StoryStep[]; evidence: StoryEvidence; match: { root: string; target: string; signatures: string[] } }`
  - `export interface StoryRecord`: the spec's record, plus `provenance: StoryProvenance`
  - `export type StoryView`: `StoryRecord` without `match`, plus `when: string` and `line: string`
  - `export class StoriesStore`:
    - `constructor(plainFile: string, opts: { encryptedStore?: EncryptedStore | null; exclusionPolicy?: ExclusionPolicy | null; now?: () => Date })`
    - `load(): Promise<void>`
    - `canRead(): boolean`
    - `add(draft: StoryDraft, his: { goal?: string; fix?: string }): Promise<{ ok: true; id: string } | { ok: false; reason: string }>`
    - `editText(id, his: { goal?: string; fix?: string }): Promise<boolean>`
    - `setCallbacksOff(id, off: boolean): Promise<boolean>`
    - `get(id): StoryRecord | null`
    - `delete(id): Promise<boolean>`
    - `forgetSince(ms: number): Promise<number>`
    - `clear(): Promise<void>`
    - `match(q: { root: string; target: string; signature: string }): string | null`
    - `hasOverlap(m: StoryDraft["match"]): boolean`
    - `noteCallback(id, c: { watchId: string; run: string }): Promise<void>`
    - `line(id): string | null`
    - `listForSettings(): StoryView[]`
    - `flush(): Promise<void>`

- [ ] **Step 1: Write the failing tests** in `tests/storiesStore.test.ts`, with a real `EncryptedStore` in a temp dir as `tests/sealedFile.test.ts` does.
  - `nothing is stored until add` (A6)
  - `goal omitted stays agent_inferred`
  - `goal equal to the prefill stays agent_inferred` (G46 3a98d3 (1))
  - `an edited goal is owner_direct and sets ownerCorrectedAt only on editText`
  - `whitespace fix is null with no provenance.fix`
  - `clearing fix drops provenance.fix and the line says it wasn't recorded`
  - `callbacks off then on leaves goal agent_inferred and no ownerCorrectedAt` (G46 (2))
  - `noteCallback keeps the newest 20 and never touches provenance`
  - `match needs root, target and a signature; branch doesn't count`
  - `match skips callbacksOff and excluded projects, checked at each call`: an exclusion added after `add` makes `match` and `line` null (G45 (c)).
  - `listForSettings has no root and hides excluded projects`
  - `a 51st add is refused with "Delete a story first." and 50 remain` (D-8)
  - `poisoned goal or fix is refused`
  - `unknown version is set aside, never overwritten`: write `{version:2}` sealed, load, add, then the dir holds `stories.enc.unopened-*` with the old bytes (D-6).
  - `bad JSON is set aside, never overwritten` (D-6)
  - `a record with a wrong provenance literal is carried raw and inert`: no match, no line, `listForSettings` shows `This story couldn't be read.`, and the raw survives `add` of another story (D-7, G46 (3)).
  - `forgetSince and clear remove stories with their callbacks`
  - `canRead is false and every write refuses while the sealed file can't be opened`

  In `tests/supportBundle.test.ts`: `stories are never in a support bundle`. In the profile backup test: `a backup carries stories.enc and a restore brings it back`.

- [ ] **Step 2: Run and see them fail.** `npx vitest run tests/storiesStore.test.ts` → FAIL.

- [ ] **Step 3: Implement.**
  - Parsing is a zod schema with the literals from the spec's G46 (3).
  - Text is cleaned with `withoutSecrets` + `sanitizeVisualText` at add, edit and parse, as `dailyRituals.ts` does.
  - Exclusion is `exclusionPolicy?.isExcluded({ path: root })` at each `match`, `line` and `listForSettings` call. If it doesn't cover a child of an excluded folder, also check `isMemoryExcluded({ sourceUri: root })`, and add a test for the child case.
  - `add` compares the cleaned `his.goal` with the cleaned `draft.goal` (3a98d3 (1)).
  - The text edits and the toggle are separate methods (3a98d3 (2)).

- [ ] **Step 4: Run and see them pass**, plus `npx vitest run tests/sealedFile.test.ts tests/supportBundle.test.ts` and the backup test → PASS. `npx tsc --noEmit -p .` → 0.

- [ ] **Step 5: Commit.** `feat(stories): a sealed store for stories, his words kept apart from what she saw`.

### Task 3: The watch policy keeps a per-chain log

**Files:**

- Modify: `src/core/buildWatchPolicy.ts`
  - `WatchPolicyState` ~77: `chainLogs?`
  - zod ~223: `chainLogs`, `PendingTell.fixed`
  - `openFailure` 560
  - the pass branch 395-470
  - `closeFailureChain` 580
- Test: `tests/buildWatchPolicy.test.ts` (add cases)

**Interfaces:**

- Produces:
  - `export interface ChainLog { startedAt: number; failedRuns: number; items: DetailItem[]; steps: Array<{ at: number; outcome: "failed"; branch: string }> }`
  - `PendingTell.fixed?: { items: DetailItem[]; startedAt: number; failedRuns: number; steps: ChainLog["steps"]; passedAt: number; branch: string; target: string }`, set only on `green_again`.

- [ ] **Step 1: Write the failing tests.**
  - `chain log starts at the first failure and counts every failed run`
  - `keeps the told item when later failures fill the log`: A is told, then B through G fail. `fixed.items` holds A, and has length ≤5.
  - `items are distinct by code|file|line|text`
  - `steps keep the first 3 and the last 7`
  - `green_again carries fixed copied before the chain closes`
  - `the log is gone after the pass, also for a digest pass and a sibling-held pass`
  - `a state saved without chainLogs parses`
  - `chain log survives a policy state round-trip`
  - `no fixed on a pass for a chain never told`

- [ ] **Step 2: Run and see them fail.** `npx vitest run tests/buildWatchPolicy.test.ts` → the new cases FAIL.

- [ ] **Step 3: Implement.**
  - `openFailure` creates or extends `chainLogs[chainKey]` from `result.detail`. The told item is kept first: when the log is full, the newest non-told item is dropped instead.
  - The pass branch reads the log before `closeFailureChain`.
  - `closeFailureChain` deletes the log, and deletes the map when it is empty.
  - Every zod field is optional.

- [ ] **Step 4: Run and see them pass.** Run the same file → PASS.

- [ ] **Step 5: Commit.** `feat(build-watch): keep each failure chain's errors and runs until it passes`.

### Task 4: The supervisor makes offers and marks callbacks

**Files:**

- Create: `src/core/storyOffers.ts`
- Modify:
  - `src/core/buildWatchSupervisor.ts`: deps ~80 `stories?`; `deliverTell` raise ~1287-1300
  - `src/core/commitments.ts`: `WatchNotificationDeliveryRecord.storyId?`, schema optional
  - `src/daemon/handlers/watchSupervisorHandlers.ts`: pass `stories`
  - `src/daemon/runtime.ts`: construct `StoriesStore` beside `DailyRitualsManager` (~2737), `getStories()`, pass to the handlers; ≤12 lines
- Test:
  - `tests/storyOffers.test.ts` (new)
  - `tests/buildWatchSupervisor.test.ts` (add cases)

**Interfaces:**

- Consumes:
  - `StoriesStore` (Task 2)
  - `PendingTell.fixed` (Task 3)
  - `errorSignature` (Task 1)
- Produces:
  - `export class StoryOffers`:
    - `constructor(opts?: { now?: () => number; max?: number; ttlMs?: number })`
    - `create(draft: StoryDraft): string` (the offerId)
    - `get(offerId): StoryDraft | null`
    - `take(offerId): StoryDraft | null`
  - `BuildWatchSupervisorDeps.stories?: { store: () => StoriesStore | null; offers: StoryOffers }`

- [ ] **Step 1: Write the failing tests.**

  In `tests/storyOffers.test.ts`:
  - `drafts expire after 24 hours`
  - `keeps at most 20, oldest dropped`
  - `take removes it`

  In `tests/buildWatchSupervisor.test.ts`, with the existing fake `raise`:
  - `green_again for a told chain raises resolved items with one offerId`
  - `no offer when excluded, store unreadable, no items, or an overlapping story exists; the tell is unchanged`
  - `a failure matching a story carries storyId on its item and the delivery record`
  - `the tell's text is identical with and without a matching story` (A4)
  - `a notice-only tell in a game records no callback; a raised card records one with its watch id` (63c502)
  - `another project, another target, or another identifier gives no storyId` (A2)
  - `after delete, callbacksOff, or a new exclusion, the next tell has no storyId` (A3)
  - `the stories code raises no tell of its own` (A5)

- [ ] **Step 2: Run and see them fail.** `npx vitest run tests/storyOffers.test.ts tests/buildWatchSupervisor.test.ts` → the new cases FAIL.

- [ ] **Step 3: Implement.**
  - **The draft:**
    - goal = `the ${c.subject.projectName} ${fixed.target} build`;
    - root = `c.subject.projectDir`;
    - steps = `fixed.steps` plus a `passed` step;
    - evidence = `{project: projectName, target, branch, run: lineage.run, passedAt}`.
  - **The store is read through `deps.stories?.store()` at each tell**, never cached.
  - **runtime.ts:** one field, construction plus `load()` after `dailyRituals.load()`, the getter, and the dep in the watch handler wiring. Count the lines.

- [ ] **Step 4: Run and see them pass**, plus `npx vitest run tests/buildWatchDaemon.test.ts` → PASS. Check that `wc -l src/daemon/runtime.ts` is ≤5,287.

- [ ] **Step 5: Commit.** `feat(build-watch): offer to save a story when a told failure passes; mark matching failures`.

### Task 5: Daemon RPCs and every wipe path

**Files:**

- Create: `src/daemon/handlers/storiesHandlers.ts`
- Modify:
  - `src/daemon/handlers/companionHandlers.ts`: 778 and 792 (forget today), 900 (clear)
  - the daemon handler registry, where `companionHandlers` is registered
- Test: `tests/storiesDaemon.test.ts` (new)

**Interfaces:**

- Consumes: `StoriesStore`, `StoryOffers`.
- Produces these RPCs:
  - `stories.draft {offerId} → { draft: StoryDraftView } | { ended: true }`. `StoryDraftView` is the draft without `match.root`, plus `when`.
  - `stories.save {offerId, goal?, fix?} → { ok: true, id } | { ok: false, reason }`. Any other param is ignored.
  - `stories.update {id, goal?, fix?} → { ok }`
  - `stories.callbacks {id, off: boolean} → { ok }`
  - `stories.delete {id} → { deleted }`
  - `stories.line {id} → { text: string } | null`
  - `stories.list → { stories: StoryView[]; readable: boolean }`

- [ ] **Step 1: Write the failing tests**, driving the handlers as the existing companion handler tests do.
  - `save ignores items, steps, evidence and root sent by the caller` (A6, D-4)
  - `save after the draft expired answers ended`
  - `forget today and clear-all reach stories, at both call sites each`
  - `delete removes the story and its callbacks`
  - `a story saved, then a new runtime on the same data dir, still matches` (63c502 restart)
  - `Start fresh moves stories.enc with the locked data and the next start lists none`: drive the existing start-fresh path, as its own test does. If the move is name-listed, add the name.

- [ ] **Step 2: Run and see them fail.** `npx vitest run tests/storiesDaemon.test.ts` → FAIL.

- [ ] **Step 3: Implement.** Params are parsed with the shared defensive style of `companionHandlers.ts`, so a non-string id is `""` and refused.

- [ ] **Step 4: Run and see them pass.** Run the same file → PASS.

- [ ] **Step 5: Commit.** `feat(stories): daemon calls, and every wipe reaches stories`.

### Task 6: Desktop main and preload

**Files:**

- Create:
  - `src/main/storiesIpc.ts`: main-window channels
  - `src/main/settingsHandlers/storiesIpc.ts`: settings channels
- Modify:
  - `src/main/index.ts`: register next to `registerIdeBridgeIpc` (~4416), and pass `stories: () => daemon?.getStories() ?? null` (as at 2649)
  - `src/main/settingsIpc.ts`: register, ≤6 lines
  - `src/main/settingsHandlers/companionSoulIpc.ts`: 537, 563, 597
  - `src/preload/index.ts`, `src/preload/settings.ts`
  - `src/shared/ipc.ts`: `AichanBridge`
  - `src/shared/settings.ts`
- Test: `tests/storiesIpc.test.ts` (new)

**Interfaces:**

- Produces:
  - `AichanBridge`:
    - `storyDraft(offerId: string): Promise<StoryDraftView | { ended: true }>`
    - `storySave(offerId: string, his: { goal?: string; fix?: string }): Promise<{ ok: true } | { ok: false; reason: string }>`
    - `storyLine(id: string): Promise<{ text: string } | null>`
    - `storyCallbacksOff(id: string): Promise<{ ok: boolean }>`
  - Settings bridge:
    - `listStories(): Promise<{ stories: StoryView[]; readable: boolean }>`
    - `editStory(id, his)`
    - `setStoryCallbacks(id, on: boolean)`
    - `deleteStory(id)`
  - Each one runs in-process when `stories()` is non-null; otherwise it goes to `attachedClient().call("stories.*")`. That is the same choice `companionSoulIpc.ts:513-527` makes.

- [ ] **Step 1: Write the failing tests.**
  - `every write asserts data unlocked`
  - `save sends only offerId, goal and fix to the daemon when attached`
  - `forget today and clear in settings reach stories in-process and attached`
  - `line answers null when the store can't be read`

- [ ] **Step 2: Run and see them fail.** `npx vitest run tests/storiesIpc.test.ts` → FAIL.

- [ ] **Step 3: Implement.** Main-window handlers check that the sender is her main window, the way the IDE bridge's `ide-bridge:can-open` handler does.

- [ ] **Step 4: Run and see them pass.** Run the same file plus `tests/settingsPageScrapbook*.test.ts` if present → PASS. Check that `wc -l src/main/settingsIpc.ts` is ≤2,800.

- [ ] **Step 5: Commit.** `feat(stories): window and settings calls, in-process and attached`.

### Task 7: The card and the review card

**Files:**

- Modify:
  - `src/renderer/src/detailCard.ts`
  - `src/renderer/src/main.ts`: the deps passed to `detailCard`, and a `focus` listener calling `refreshStoryLines(document)`
  - `src/renderer/src/style.css`: theme tokens only
- Create: `src/renderer/src/storyCard.ts`
- Test:
  - `tests/detailCardPage.test.ts` (add cases)
  - `tests/storyCardPage.test.ts` (new, same harness `openCompanionPage`)

**Interfaces:**

- Consumes: the `AichanBridge` story methods (Task 6).
- Produces:
  - `DetailCardDeps` adds `"storyDraft" | "storySave" | "storyLine" | "storyCallbacksOff"`.
  - `export function refreshStoryLines(root: ParentNode): void`

- [ ] **Step 1: Write the failing tests.**
  - `resolved items show "Fixed" and the card has one "Save what fixed it" button`
  - `an item with storyId shows the line main gives, set as text`
  - `"Don't bring this up again" calls storyCallbacksOff and the line goes`
  - `focus re-asks and removes an excluded story's line` (Review Focus 3)
  - `the review card shows the draft read-only except goal and fix; fix starts empty with the hint`
  - `Save sends only offerId, goal and fix`
  - `an ended draft shows "This offer has ended."; a locked store shows "Unlock to save." with Save disabled`
  - `item and step text with markup is shown as text`

- [ ] **Step 2: Run and see them fail.** `npx vitest run tests/detailCardPage.test.ts tests/storyCardPage.test.ts` → FAIL.

- [ ] **Step 3: Implement.** Everything is set with `textContent`, never `innerHTML`. The review card opens inline under the card, not as a new window. Styles use the existing theme.css tokens only.

- [ ] **Step 4: Run and see them pass.** Run the same files → PASS.

- [ ] **Step 5: Commit.** `feat(stories): the fixed card, the review card and the callback line`.

### Task 8: Settings: the Stories section

**Files:**

- Modify:
  - `src/renderer/src/settings/scrapbookTimelinePanel.ts`
  - `src/renderer/settings.html` (if the panel needs a mount)
- Test: `tests/settingsPageStories.test.ts` (new; copy the setup of the existing scrapbook settings page test)

- [ ] **Step 1: Write the failing tests.**
  - `stories show goal, fix or "What fixed it wasn't recorded", steps, date, branch and when-words`
  - `Edit saves goal and fix; clearing fix shows it wasn't recorded`
  - `the callbacks switch turns a story's line off and on`
  - `Delete removes the row`
  - `a locked store disables every button, as the scrapbook does`
  - `an unreadable story shows "This story couldn't be read."`

- [ ] **Step 2: Run and see them fail.** `npx vitest run tests/settingsPageStories.test.ts` → FAIL.

- [ ] **Step 3: Implement.** Stories render as their own section above the timeline entries, and are never merged into its 100-entry list.

- [ ] **Step 4: Run and see them pass.** Run the same file → PASS.

- [ ] **Step 5: Commit.** `feat(stories): stories in the scrapbook timeline, to correct and delete`.

### Task 9: Read-back, history and vouching pins; docs

**Files:**

- Modify:
  - `src/core/voice/readBack.ts` (`noteDetail` ~119)
  - `CHANGELOG.md` (`[Unreleased]`)
  - README counts via `node scripts/check-doc-counts.mjs --write` if test-file counts change
- Test:
  - `tests/readBack.test.ts` (add)
  - `tests/storiesNoLeak.test.ts` (new)

- [ ] **Step 1: Write the failing tests.**

  In `tests/readBack.test.ts`:
  - `resolved items are not read as the exact error`

  In `tests/storiesNoLeak.test.ts`, with a real `Brain` and fake engine as `tests/detailBrain.test.ts` does, and an announce carrying an item with `storyId` whose story has fix words:
  - `getHistory() and the saved history file hold none of the line's or fix's words`
  - `after delete, the next matching tell has none and history still has none`
  - `toStationEvent gives the phone nothing for the card`
  - `a URL in an item and in fix is never vouched`: assert on every vouching call site listed in the test's header comment (A7, G46 (5))
  - `daily-rituals.enc is untouched by save, edit and delete`

- [ ] **Step 2: Run and see them fail.** `npx vitest run tests/readBack.test.ts tests/storiesNoLeak.test.ts`. The read-back case FAILs. The leak tests may already pass by construction; if one passes before any change, name in its comment the production change that would make it fail.

- [ ] **Step 3: Implement.** `noteDetail` drops `resolved` items. Add a CHANGELOG line under `[Unreleased]`.

- [ ] **Step 4: Run everything.** `npm run check` → 0 failures. Run e2e as CI does → green. `npx eslint` on the changed files → clean.

- [ ] **Step 5: Commit.** `test(stories): pin that stories never reach her words, history, phone or vouching`.
