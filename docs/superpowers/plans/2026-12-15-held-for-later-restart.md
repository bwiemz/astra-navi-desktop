# G44: Held for Later Survives a Restart — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** What Astra holds back for later (the attention arbiter's digest and Initiative's held queue) is kept in one sealed document, restored at start, and told once at his next real return. It is never told at start, never while the screen is locked, and never in a game.

**Architecture:**

- The arbiter and Initiative each gain `heldState()` / `restoreHeld()` / `onHeldChanged()`.
- A new `HeldForLater` owner (`src/core/heldForLater.ts`):
  - joins both states into one zod-checked document;
  - rewrites it through a coalescing one-at-a-time queue;
  - applies the restore drop rules.
- The daemon wires it through `src/daemon/heldForLaterWiring.ts`, with a few lines in runtime.ts.
- A "known reading" gate (OS bus `gameKnown`/`lockKnown`, `GameWatch.answered()`) keeps the bus's fail-open probes from telling restored items.

**Tech Stack:** TypeScript (strict), Node, vitest, zod 4, `SealedDocument` / `EncryptedStore`.

**Spec:** `docs/superpowers/specs/2026-12-15-held-for-later-restart-design.md` (G44, agreed by the group with 5f0faf's conditions a–c and the lock test). Executors read both.

## Global Constraints

- **Base and PR:** the worktree is `/home/brandon/Projects/AI Chan/.claude/worktrees/held-digest`, branch `feat/held-digest-restart`, from `next`. One PR into `next`.
- **runtime.ts:** `src/daemon/runtime.ts` stays ≤ 5,500 lines (5,275 at base). It grows by at most 10 lines; the logic goes in `src/daemon/heldForLaterWiring.ts`.
- **Files:**
  - the document is `SealedDocument(join(dataPath, "held-for-later.json"), encryptedStore)`, kept as `held-for-later.enc`;
  - set-asides match `/^held-for-later\.enc\.unopened-[0-9a-f]+$/`.
- **Never plainer than her conversation history:** the daemon helper takes `encryptedStore: EncryptedStore`, never optional.
- **Logs:** they carry counts and ids only, never an item's `text`/`plain`.
- **Exact values:**
  - `HELD_MAX_AGE_MS = 24 * 60 * 60 * 1000`;
  - the flush delay stays `DEFAULT_FOCUS_FLUSH_DELAY_MS` (15 s);
  - the digest cap stays 40 (`MAX_DIGEST_ITEMS`), `MAX_HELD` stays 20;
  - `LEFT_OUT_ID = "held-for-later:left-out"`.
- **Exact copy:**
  - the left-out line is `"1 older update was left out."` / `` `${n} older updates were left out.` ``;
  - the return leads stay as they are ("While you were away:" / "…focused:" / "…playing:").
- **Document schema v1:** `{ v: 1, savedAt, baseline, returnFrom, lineages, items }`, with item fields as in spec §1.
  - With no items, `baseline`, `returnFrom` and `lineages` are written as `null`, `null` and `[]`.
  - A write whose content (ignoring `savedAt`) equals the last one written is skipped.
- **Nothing is told at start.** Every restored telling goes through the arbiter's existing 15 s return flush, or through his own asks (`release()`, the phone's flush).
- **Marks:**
  - a told summary's `outsideText`/`seenOnScreen` is the union of its items' marks;
  - a digest item with no record counts as `outsideText: true`.
- **Prettier:** run it only on lines you wrote. `npx prettier --write` only on files this branch creates. Never whole-file on existing files.
- **Live runs:**
  - any daemon run sets `ASTRA_NAVI_NO_OS_KEYRING=1` and uses a throwaway data dir;
  - never call `secret-tool`.
- **Tests:**
  - vitest, run with `npx vitest run <file>`;
  - daemon-level tests use `testLimit()` from `tests/helpers/testLimit.ts`;
  - the Linux default is 5 s per test.
- **No new dependencies.**
- **Off-limits:** never touch `voiceStudioPack.ts`, `voiceCloneStudio.ts` or `setReferenceClip`.

## Review Focus

1. **A late or missing lock report at start** (5f0faf's test). The bus's idle probe answers `"desktop"` and nobody has pushed a lock state. Restored items must wait for any number of idle observations. A `setScreenLocked(true)` then `(false)` push frees them, told 15 s after the unlock. Pinned in Task 2.
2. **A restart loop before he returns.** Two restarts while away tell nothing at either start. `heldAt` stays the original time, and two left-out counts merge into one line. Pinned in Task 4.
3. **The clock moved back.** An item whose `heldAt` is in the future is kept (age counts as 0) and told once. Pinned in Task 4.
4. **Do-not-disturb switched on inside the 15 s window.** The flushed summary is held by Initiative's `quiet()`. Its items stay in `heldState().records` (so in the document), and a restart then restores them. Pinned in Task 3 (records) and Task 4 (restore).
5. **A game still running at start.** GameWatch's first look believes it, so the observation is a known `gaming`. A restored `gaming` return then waits, and is told with "While you were playing:" 15 s after the game ends. Pinned in Task 2.

---

### Task 1: Known readings on the OS bus and GameWatch

**Files:**

- Modify: `src/core/osEventBus.ts` (snapshot type ~44-66, `OsContextField` ~68-80, change check ~228-270, constructor initial snapshot ~330-350, `setScreenLocked` ~545, `setGameState` ~589, `runPoll` ~627-800, `toAttentionSignals`)
- Modify: `src/core/attention.ts` (`AttentionSignals` ~29-44, `signalsFromOsContext` ~240)
- Modify: `src/core/gameWatch.ts` (`look()` ~377-395)
- Modify: `src/daemon/runtime.ts:2488-2496` (one line in the bus options)
- Test: `tests/osEventBusKnownReadings.test.ts` (new), `tests/gameWatchAnswered.test.ts` (new)

**Interfaces:**

- Produces:
  - `OsContextSnapshot.gameKnown: boolean`, `OsContextSnapshot.lockKnown: boolean`;
  - `"gameKnown" | "lockKnown"` in `OsContextField`;
  - `OsContextEventBusOptions.inGameKnown?: () => boolean`;
  - `AttentionSignals.gameKnown?: boolean`, `AttentionSignals.lockKnown?: boolean`;
  - `GameWatch.answered(): boolean`.
- Rules (from spec §5a):
  - **`gameKnown`:**
    - true on a `setGameState` push;
    - with `options.inGame` set, it is `options.inGameKnown?.() ?? true`;
    - otherwise it is true when a game was pushed since start, or when the adapter's detector promise was fulfilled on this poll (with no adapter, the null stand-in is fulfilled: true);
    - the initial snapshot has false.
  - **`lockKnown`:**
    - true once a lock state was pushed since start (`pushedScreenLocked !== null`);
    - or when this poll's `isScreenLocked` probe fulfilled with a boolean;
    - or when this poll's idle probe fulfilled with `signal: "screen-lock"`;
    - a `"desktop"`/`"none"` idle reading alone gives false;
    - the initial snapshot has false.
  - **`GameWatch.answered()`:**
    - true when the latest finished look's detector fulfilled;
    - false before any look, and after a look whose detector rejected;
    - a look still waiting leaves the value as it was;
    - a look whose run was cancelled by `stop()` does not change it.

- [ ] **Step 1: Write the failing tests**

`tests/osEventBusKnownReadings.test.ts` (build the bus with `new OsContextEventBus({...})`, stub `desktopIdleFn`, and pass an `adapter` stub with `windowManager.layout`, `gameDetector.activeFullscreenGame`, `audioLoopback.listStreams`, shaped as the existing bus tests do). Tests:

- `it("a game detector that throws gives gameKnown false; one that answers null gives true")`: `(await bus.pollOnce({ forceEmit: true })).gameKnown` is `false`, then `true` after the stub resolves `null`.
- `it("with inGame set, inGameKnown decides, and inGame alone counts as known")`: `inGame: () => null, inGameKnown: () => false` gives `gameKnown === false`; flipping it to true gives `true`; without `inGameKnown` it is `true`.
- `it("a lock push, a lock-probe answer and a screen-lock idle reading each give lockKnown true")`. There are three buses:
  - `setScreenLocked(false).lockKnown === true`;
  - `isScreenLocked: () => false` gives a poll with `lockKnown === true`;
  - `desktopIdleFn` resolving `{ idleMs: 0, signal: "screen-lock" }` gives `lockKnown === true`.
- `it("an idle time from the desktop alone leaves lockKnown false")`: `{ idleMs: 1000, signal: "desktop" }`, no lock probe and no push, gives `lockKnown === false`.
- `it("setGameState gives gameKnown true")`.
- `it("knowledge changing alone is a change subscribers hear")`: subscribe, then poll with the detector rejecting and then resolving null. The second change's `fields` contains `"gameKnown"`.
- `it("toAttentionSignals and signalsFromOsContext carry both")`: both return `gameKnown`/`lockKnown` equal to the snapshot's.

`tests/gameWatchAnswered.test.ts` (`new GameWatch({ file: <tmp>, look: stub })`):

- `it("answered() is false before the first look, true after one that answered, false after one that threw")`.
- `it("a look still waiting on its detector leaves answered() as it was")`: a deferred stub that is never resolved during the assertion, after one good look, so `answered()` stays `true`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/osEventBusKnownReadings.test.ts tests/gameWatchAnswered.test.ts`
Expected: FAIL (no `gameKnown`/`lockKnown`/`answered`).

- [ ] **Step 3: Implement the fields and rules above**

- In `runPoll`, use the `allSettled` statuses already there (`gameRes`, `lockRes`, `idleRes`).
- Every snapshot-copying path (`...this.snapshot`) keeps the fields; `setScreenLocked` sets `lockKnown: true`.
- In GameWatch, track `answered` from `detect()`'s settle. Replace `.catch(() => null)` with an explicit fulfilled/rejected split that still treats a rejection as "no game" for `take()`.
- In runtime.ts, add `inGameKnown: () => this.gameWatch?.answered() ?? false,` beside `inGame`.

- [ ] **Step 4: Run the tests, the neighbours, and the type check**

Run: `npx vitest run tests/osEventBusKnownReadings.test.ts tests/gameWatchAnswered.test.ts && npx vitest run tests/gameWatch.test.ts tests/linuxScreenLockPoll.test.ts tests/p6IntegrationWiring.test.ts tests/p4LivingSoulProactivity.test.ts tests/v6bAcousticAndSubtitles.test.ts && npm run typecheck`
Expected: PASS, with 0 type errors.

- [ ] **Step 5: Commit**

```bash
git add src/core/osEventBus.ts src/core/attention.ts src/core/gameWatch.ts src/daemon/runtime.ts tests/osEventBusKnownReadings.test.ts tests/gameWatchAnswered.test.ts
git commit -m "feat(attention): mark whether the game and lock readings really answered"
```

---

### Task 2: The arbiter's held state, restore, and the known-reading gate

**Files:**

- Modify: `src/core/attention.ts` (fields ~474-505, `processSignals` ~760-818, `pushDigest` ~938, `flushDigest` ~1189, new methods)
- Test: `tests/attentionHeldRestore.test.ts` (new)

**Interfaces:**

- Consumes: `AttentionSignals.gameKnown/lockKnown` (Task 1), `GameWatch.answered()` (Task 1).
- Produces (all exported from `src/core/attention.ts`):

```ts
export type LineageEntry = [
  string,
  { sequence: number; outcome: BuildLineage["outcome"]; id: string },
];
export interface ArbiterHeldState {
  baseline: AttentionState | null; // observedState
  returnFrom: AttentionState | null; // pendingReturnFrom
  lineages: LineageEntry[]; // lineageLatest, oldest first
  items: DigestItem[]; // queued, non-stale, queue order
}
export function lineageKey(lineage: BuildLineage | undefined): string | null; // now exported
class AttentionArbiter {
  heldState(): ArbiterHeldState;
  /** Never flushes, never arms. Returns the restored ids that are in the digest afterwards. */
  restoreHeld(state: {
    baseline: AttentionState | null;
    returnFrom: AttentionState | null;
    lineages: LineageEntry[];
    items: Omit<DigestItem, "stale">[];
  }): string[];
  /** Sets pendingReturnFrom to `from` when none is pending (for game-held items). */
  armReturn(from: AttentionState): void;
  onHeldChanged(listener: () => void): () => void;
  /** Empties the digest, the pending return and the restored ids; cancels the flush timer. Lineages stay. */
  clearHeld(): void;
}
```

- `restoreHeld` rules:
  - `observedState` is set from `baseline` only while it is still `null`;
  - `pendingReturnFrom` is set from `returnFrom` when non-null;
  - a lineage entry is applied unless a newer `sequence` is already known;
  - items are pushed in the order given, through the same dedupe and cap as `pushDigest`, and each id is added to a private `restoredIds`.
- **The gate (§5a).** In `processSignals`, when the state is `idle_at_desk`, any `restoredIds` id is still queued, and `signals.gameKnown !== true || signals.lockKnown !== true`:
  - set `lastState`;
  - `cancelPendingAutoFlush()`;
  - skip `noteReturnBaseline`;
  - return `autoFlushScheduled: false`.
  - The timer callback also re-checks that the last observation was known when a restored id is queued.
  - `restoredIds` loses ids as they leave the digest (flush, overflow shift, `clearHeld`).
- `onHeldChanged` fires after any change to the digest, the lineages, `observedState` or `pendingReturnFrom`. Listener errors are isolated.

- [ ] **Step 1: Write the failing tests**

`tests/attentionHeldRestore.test.ts` (use `vi.useFakeTimers()`, `new AttentionArbiter({ focusFlushDelayMs: 15_000 })`, and a `known = { gameKnown: true, lockKnown: true }` spread into signals):

- `it("heldState round-trips into a fresh arbiter")`: route two `digestible` items into the digest, one with a `buildLineage`. In `restoreHeld(heldState())` into a new arbiter, `queuedDigest()` equals the old one. A stale re-send of that lineage's result is kept out of the next flush's summary.
- `it("restoring never flushes and never arms")`: after `restoreHeld` with `returnFrom: "away_from_desk"`, `hasPendingAutoFlush()` is false, and `vi.advanceTimersByTime(60_000)` gives no auto-flush event.
- `it("a restored baseline makes the next known idle a return")`: baseline `away_from_desk`, then a known idle observation, then 15 s later exactly one event with `fromState === "away_from_desk"` and `summary` starting `"While you were away: "`.
- `it("a restored returnFrom tells 15 s after the first known idle")`: baseline `idle_at_desk`, returnFrom `away_from_desk`.
- `it("an idle observation without known readings arms nothing and cancels an armed flush")`:
  - restored item, baseline away;
  - an observation `{ gameKnown: false, lockKnown: true }` leaves `hasPendingAutoFlush() === false`;
  - a known idle arms it;
  - an unknown idle at +5 s cancels it;
  - +60 s gives no event;
  - a known idle, then +15 s, gives one event.
- `it("without restored items an unknown idle flushes as today")`.
- `it("restored ids leave the gate once flushed")`: after a flush, a later unknown idle with a live digest item flushes as today.
- `it("a game still running at start: a known gaming observation waits, the known idle after the game tells 'While you were playing:'")`. This is Review Focus 5: `armReturn("gaming")`, known `gameActive: true`, then known idle.
- `it("an unknown lock state keeps restored items waiting; a lock or unlock push frees them")`. This is 5f0faf's test and Review Focus 1.
  - The setup: a real `OsContextEventBus({ desktopIdleFn: async () => ({ idleMs: 0, signal: "desktop" }) })` with no adapter, and `arbiter.attachOsEventBus(bus)`, with the restore done before the attach.
  - Ten `pollOnce({ forceEmit: true })` calls with 10 s advances between them give no event.
  - `bus.setScreenLocked(true)` makes `currentState() === "away_from_desk"`.
  - `bus.setScreenLocked(false)`, then +15 s, gives exactly one event.
- `it("a failing, then slow, game detector at start keeps a restored gaming return waiting")`. This is the group's test for (a).
  - The setup: a bus whose `inGame`/`inGameKnown` read a `GameWatch` with a `look` stub. The first look rejects; the second returns a promise held open.
  - `lockKnown` comes from a push of `false`.
  - Polls across 60 s give no event.
  - Resolve the held look with `null`, then `pollOnce`, then +15 s: one event, `fromState === "gaming"`.
- `it("clearHeld empties the digest and the pending return and cancels the timer")`.
- `it("onHeldChanged fires on queue, flush, a baseline change, restore and clearHeld")`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/attentionHeldRestore.test.ts`
Expected: FAIL (`heldState` is not a function).

- [ ] **Step 3: Implement the interfaces and rules above in `src/core/attention.ts`**

- [ ] **Step 4: Run the tests and the arbiter's existing suites**

Run: `npx vitest run tests/attentionHeldRestore.test.ts && npx vitest run tests/attention.test.ts tests/attentionInitiative.test.ts tests/h14CompanionProactivityCharter.test.ts tests/p1UnifiedIntegration.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/attention.ts tests/attentionHeldRestore.test.ts
git commit -m "feat(attention): export and restore what the digest holds; restored items wait for a known reading"
```

---

### Task 3: Initiative's per-item records, held ids and restore

**Files:**

- Modify: `src/core/initiative.ts`:
  - `digestCarries`/`digestKeys` (~341-350) replaced by `digestMarks`;
  - `enqueueFlushedDigest` ~781, `takeDigestKeys`/`forgetLetGoDigestKeys` ~818-846;
  - `attachAttentionArbiter` ~849;
  - `digested` ~1127, `tellHeld` ~1308, `hold` ~1339, `told` ~1351;
  - the `drain` deliver-failure path ~1580.
- Test: `tests/initiativeHeldRecords.test.ts` (new)

**Interfaces:**

- Consumes: `AttentionArbiter.queuedDigest()`, `clearHeld()`, `onAutoFlush` events with `fromState` (Task 2).
- Produces (exported from `src/core/initiative.ts`):

```ts
export type HeldFor = "dnd" | "game" | "threshold";
export interface DigestMarks {
  outsideText: boolean;
  seenOnScreen: VisualCaptureTarget[];
  keys: string[];
  category: string;
}
export interface HeldRecord {
  id: string;
  kind: string;
  category: string;
  urgency: UrgencyTier;
  text: string;
  plain: string;
  heldAt: string; // ISO, the original time
  buildLineage?: BuildLineage;
  outsideText: boolean;
  seenOnScreen: VisualCaptureTarget[];
  keys: string[];
  from: "digest" | "held";
  heldFor?: HeldFor;
}
export interface InitiativeHeldState {
  digestMarks: [string, DigestMarks][]; // items now in the arbiter's digest, by digest id
  records: HeldRecord[]; // held-queue events, and items in a telling not yet delivered
  tellingFrom: AttentionState | null; // fromState of the auto-flush whose items are still being told
}
class Initiative {
  heldState(): InitiativeHeldState;
  restoreHeld(input: {
    digestMarks: [string, DigestMarks][];
    held: HeldRecord[];
    raised: [string, number][];
  }): void;
  onHeldChanged(listener: () => void): () => void;
  /** Empties the held queue (not tactical), digest marks and in-flight records, and calls arbiter.clearHeld(). */
  forgetHeld(): void;
}
```

- **Rules:**
  - **`hold(event)`** gives an event without `heldIds` a record:
    - its id is `held-<seq>`;
    - `heldAt` is now, or the record's own when restored;
    - `heldFor` is `"dnd"` if `deps.doNotDisturb()`, else `"game"` if `deps.inGame?.()` is non-null, else `"threshold"`;
    - its marks are the event's own.
    - A summary event (with `heldIds`) adds no record; its items' records stay.
    - Overflow past `MAX_HELD` deletes the dropped event's record(s) and keys from `lastRaised`, as now.
  - **A flush** (`enqueueFlushedDigest`):
    - each flushed item becomes a record (`from: "digest"`, marks from `digestMarks`, `heldAt` = the item's `queuedAt`);
    - the summary event carries `heldIds`;
    - its `outsideText`/`seenOnScreen` are the union over those items, and an item without marks counts as `outsideText: true`;
    - `tellingFrom` is set from the event's `fromState` when present.
  - **`tellHeld`:** the summary's `heldIds` are the held events' record ids plus any nested `heldIds`.
  - **Leaving:**
    - `told(events)` deletes each event's `heldIds` records;
    - the drain's deliver-failure path deletes them too;
    - `tellingFrom` clears when no telling record is left.
    - Each of these fires `onHeldChanged`.
  - **The first arbiter replaces none.** `attachAttentionArbiter` clears marks only when `this.arbiter !== null && arbiter !== this.arbiter`.
  - **`restoreHeld`:**
    - `digestMarks` are set;
    - each `held` record becomes a held event, keeping its id, `heldAt` and `heldFor`;
    - each `raised` entry sets `lastRaised` to the max of the existing value and its time (memory only, no `onRaised`).

- [ ] **Step 1: Write the failing tests**

`tests/initiativeHeldRecords.test.ts`. Build a real `AttentionArbiter`, and an `Initiative` with a `deliver` spy, a `whenFree` gate (a deferred promise), and `doNotDisturb`/`inGame` switches.

- `it("a let-go item no longer marks the summary")`: arbiter `maxDigest: 1`. Item A (`outsideText: true`) is digested, then item B (`outsideText: false`) pushes it out. After `flushAttentionDigest("While you were away:")` and the drain, `deliver`'s options have `outsideText: false`.
- `it("a summary's marks are the union of its items' marks")`: A has `outsideText`, B has `seenOnScreen: [{ kind: "window", ... }]` (use the existing `VisualCaptureTarget` shape). Deliver gets both.
- `it("an item no record describes counts as outside text")`: `arbiter.holdInDigest({...})` directly, then a flush, then deliver gets `outsideText: true`.
- `it("an item stays in heldState().records until its telling reaches deliver")`: flush with `whenFree` held, so the records contain it. Release the gate: the records are empty and `onRaised` was called with its key.
- `it("deliver throwing lets the items go and the key may be raised again")`.
- `it("hold records why: dnd, game, threshold")`.
- `it("a summary held for do-not-disturb keeps its items' records")`. This is Review Focus 4: DND goes on before the drain takes the flushed summary, so `records` still lists the items.
- `it("a restored key makes a re-raise a repeat")`: `restoreHeld({ raised: [["k", now - 3_600_000]] ... })`, then `raise({ key: "k", ... })` returns `false`.
- `it("marks restored before the first arbiter is attached are kept")`.
- `it("forgetHeld empties the held queue, the marks and the records and clears the arbiter")`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/initiativeHeldRecords.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the interfaces and rules above in `src/core/initiative.ts`**

Keep `digestSummary` events out of the arbiter's routing, as today.

- [ ] **Step 4: Run the tests and Initiative's existing suites**

Run: `npx vitest run tests/initiativeHeldRecords.test.ts && npx vitest run tests/attentionInitiative.test.ts tests/agendaTools.test.ts tests/gameWatch.test.ts tests/episodic.test.ts tests/h14CompanionProactivityCharter.test.ts tests/p4LivingSoulProactivity.test.ts tests/p1SoulMemory.test.ts tests/detailBrain.test.ts && npm run typecheck`
Expected: PASS. If an existing test asserted an unmarked digest that carried a direct-producer item, update that one assertion to `outsideText: true`, and name it in your report (spec §2).

- [ ] **Step 5: Commit**

```bash
git add src/core/initiative.ts tests/initiativeHeldRecords.test.ts
git commit -m "feat(initiative): keep marks per held item and carry held ids to the telling"
```

---

### Task 4: The held-for-later document and its owner

**Files:**

- Create: `src/core/heldForLaterFiles.ts`, which holds names only and imports nothing from her core.
- Create: `src/core/heldForLater.ts`
- Test: `tests/heldForLater.test.ts` (new)

**Interfaces:**

- Consumes: Task 2's arbiter API, Task 3's Initiative API, and `SealedDocument` (`read`, `write`, `remove`).
- Produces:

```ts
// src/core/heldForLaterFiles.ts
export const HELD_FOR_LATER_PLAIN = "held-for-later.json";
export const HELD_FOR_LATER_FILE = "held-for-later.enc";
export function isHeldForLaterSetAside(name: string): boolean; // /^held-for-later\.enc\.unopened-[0-9a-f]+$/

// src/core/heldForLater.ts
export const HELD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const LEFT_OUT_ID = "held-for-later:left-out";
export function leftOutText(n: number): string;
export const heldDocumentSchema: z.ZodType<HeldDocument>; // v: 1, items per spec §1
export interface HeldDocument {
  v: 1;
  savedAt: string;
  baseline: AttentionState | null;
  returnFrom: AttentionState | null;
  lineages: LineageEntry[];
  items: HeldDocumentItem[];
}
export type HeldDocumentItem = HeldRecord; // same fields as Task 3's HeldRecord
export interface RestorePlan {
  arbiter: {
    baseline: AttentionState | null;
    returnFrom: AttentionState | null;
    lineages: LineageEntry[];
    items: Omit<DigestItem, "stale">[];
  };
  digestMarks: [string, DigestMarks][];
  held: HeldRecord[]; // dnd-held, with do-not-disturb on at start
  armGaming: boolean; // any game-held item went to the digest
  raised: [string, number][]; // each kept item's keys at its heldAt (ms)
  dropped: { tooOld: number; superseded: number; toldSince: number; overflow: number };
}
export function planRestore(
  doc: HeldDocument,
  input: {
    nowMs: number;
    alertsRaised: Readonly<Record<string, number>>;
    doNotDisturb: boolean;
    maxDigest: number;
  },
): RestorePlan;
export class HeldForLater {
  static open(options: {
    document: SealedDocument;
    dataDir: string;
    arbiter: AttentionArbiter;
    alertsRaised: () => Readonly<Record<string, number>>;
    doNotDisturb: () => boolean;
    now?: () => number;
    warn?: (message: string) => void;
  }): Promise<HeldForLater>;
  attachInitiative(initiative: Initiative): void;
  stop(): Promise<void>;
  forget(): Promise<void>;
  /** The document as it would be written now (for tests). */
  currentDocument(): HeldDocument;
}
```

- **`planRestore` rules** (spec §4, in this order):
  - **Too old:** drop when `nowMs - heldAt > HELD_MAX_AGE_MS`. A future `heldAt` counts as age 0.
  - **Superseded:** drop when `lineageKey(buildLineage)`'s entry in `lineages` names a different id.
  - **Told since:** drop when any key has `alertsRaised[key] >= heldAt`.
  - **Where kept items go:**
    - `from: "digest"` items go to the digest;
    - `held` items with `heldFor: "dnd"` while `doNotDisturb` go to `held`;
    - `heldFor: "game"` goes to the digest, with `armGaming`;
    - anything else goes to the digest.
  - **Order and overflow:** digest items are sorted by `heldAt`. When the kept digest items plus one left-out line would pass `maxDigest`, the oldest are dropped (counted as `overflow`).
  - **The left-out line.** An existing `LEFT_OUT_ID` item's count is parsed from its own text (`/^(\d+) older updates? (?:was|were) left out\.$/`, 1 if it does not parse), and is added to `tooOld + overflow` of this restore.
    - When the total is above 0, one item `{ id: LEFT_OUT_ID, kind: "briefing", urgency: "digestible", text: leftOutText(total), plain: same, queuedAt: now }` is pushed last, with marks `{ outsideText: false, seenOnScreen: [], keys: [], category: "briefing" }`.
    - The left-out item itself is never dropped as too old.
  - **The told ledger:** `raised` lists each kept item's keys with `Date.parse(heldAt)`.
- **`open`:**
  - **Reading the document.**
    - Missing gives an empty start.
    - A `read()` that throws, a JSON parse error, or a schema failure gives a `warn()` that names no item text. The start is empty, and the file is left alone; `SealedDocument` sets it aside at the next write.
  - **Restoring.** It calls `arbiter.restoreHeld(plan.arbiter)` at once, logs the drop counts, and keeps the Initiative part pending.
  - **No writes yet:** nothing is written before `attachInitiative`.
- **`attachInitiative`:**
  - It calls `initiative.restoreHeld(...)`, and `arbiter.armReturn("gaming")` when `armGaming`.
  - It subscribes both `onHeldChanged`, then schedules one write at once, so dropped items leave the file.
- **The write queue:**
  - one write in flight; changes during a write coalesce into one more;
  - a content-equal write is skipped;
  - a failed write warns (no text) and is retried at the next change.
- **The document's content:**
  - items are the arbiter's queued items, joined with Initiative's `digestMarks`. A missing mark gives `outsideText: true`, `seenOnScreen: []`, `keys: []`, and `category: kind`.
  - Initiative's `records` are added to them.
  - `returnFrom` is the arbiter's, else Initiative's `tellingFrom`.
  - With no items, it is written empty as in Global Constraints.
- **`stop()`:** it unsubscribes and awaits the queue.
- **`forget()`:**
  - it calls `initiative.forgetHeld()`, or `arbiter.clearHeld()` before attach;
  - a write still pending is dropped;
  - it waits for the write in flight;
  - it calls `document.remove()` and unlinks every `isHeldForLaterSetAside` name in `dataDir`;
  - later changes write as usual.

- [ ] **Step 1: Write the failing tests**

`tests/heldForLater.test.ts`. Use a tmp dir and `new SealedDocument(join(dir, HELD_FOR_LATER_PLAIN))` (plain, as test rigs do), except where a real store is named. Build the store the way `tests/zeroPlaintextDataDir.test.ts` does.

- `planRestore`:
  - `it("drops what is older than 24 h and keeps what is 23 h old")`;
  - `it("drops a build result whose lineage has a newer result")`;
  - `it("drops an item whose key was told since it was held, keeps one told before")` (`alertsRaised[k] = heldAt + 1` vs `heldAt - 1`);
  - `it("keeps an item held in the future (clock moved back)")` (Review Focus 3);
  - `it("sends dnd-held items to held only while do-not-disturb is on, and game-held items to the digest with armGaming")`;
  - `it("counts what it drops into one left-out line, pushed last")`: two too old give the last digest item `{ id: LEFT_OUT_ID, plain: "2 older updates were left out." }`, and a single one gives `"1 older update was left out."`.
- `HeldForLater`:
  - `it("writes nothing before attachInitiative, then one write")` (spy on `document.write`);
  - `it("coalesces a burst of changes into at most two writes")`;
  - `it("an item stays until its telling reaches deliver: a stop between the flush and the telling keeps it")`;
  - `it("a restart loop before the return tells nothing at either start and keeps heldAt")` (Review Focus 2). Open, attach, stop, then do it again: the deliver spy is never called, `heldAt` is unchanged, and two left-out counts give one line;
  - `it("a flushed summary held for do-not-disturb is restored after a restart")` (Review Focus 4);
  - `it("a document that will not open: a warning without item text, an empty start, and a set-aside at the next write")`. With a real `EncryptedStore`, write garbage bytes to `held-for-later.enc`. The `warn` messages do not contain the marker. After one change, the dir has one `held-for-later.enc.unopened-<hex>` and a readable new document;
  - `it("an unknown version or bad shape is treated as will-not-open")`;
  - `it("with a real store the file is sealed: no item text in any file's bytes, no held-for-later.json")`;
  - `it("forget() empties both holds, removes the file and its set-asides, and a write in flight does not bring it back")`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/heldForLater.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement both files to the interfaces and rules above**

- [ ] **Step 4: Run the tests, type check and lint**

Run: `npx vitest run tests/heldForLater.test.ts && npm run typecheck && npx eslint src/core/heldForLater.ts src/core/heldForLaterFiles.ts tests/heldForLater.test.ts`
Expected: PASS, 0 errors.

- [ ] **Step 5: Format the new files and commit**

```bash
npx prettier --write src/core/heldForLater.ts src/core/heldForLaterFiles.ts tests/heldForLater.test.ts
git add src/core/heldForLater.ts src/core/heldForLaterFiles.ts tests/heldForLater.test.ts
git commit -m "feat(held-for-later): one sealed document for what she holds, restored with age, lineage and told-since rules"
```

---

### Task 5: Daemon wiring

**Files:**

- Create: `src/daemon/heldForLaterWiring.ts`
- Modify: `src/daemon/runtime.ts`. At most 10 lines in all:
  - the field and import;
  - `start()` right after `this.attentionArbiter = new AttentionArbiter();` (~2509), before `attachOsEventBus`;
  - `startShipServices` right after `new Initiative({...})` (~4162);
  - `stop()` before `this.calmFabric?.dispose()` (~5118);
  - `forgetPastExchanges` (~1822).
- Test: `tests/heldForLaterDaemon.test.ts` (new)

**Interfaces:**

- Consumes: `HeldForLater` (Task 4).
- Produces:

```ts
export function openHeldForLater(deps: {
  dataPath: string;
  encryptedStore: EncryptedStore;
  arbiter: AttentionArbiter;
  config: {
    readonly value: { alertsRaised: Readonly<Record<string, number>>; doNotDisturb: boolean };
  };
}): Promise<HeldForLater>;
```

- runtime.ts calls:
  - `this.heldForLater = await openHeldForLater({ dataPath: this.dataPath, encryptedStore, arbiter: this.attentionArbiter, config: this.config });`
  - `this.heldForLater?.attachInitiative(this.initiative);`
  - `await this.heldForLater?.stop(); this.heldForLater = null;`
  - `await this.heldForLater?.forget();`

- [ ] **Step 1: Write the failing tests**

`tests/heldForLaterDaemon.test.ts`. Use a real `AstraDaemon` with a throwaway data dir and `encryptionPassphrase`, with `skipBackgroundTimers: true` and `startIpcServer: false`, in the way `evals/evening/rig.ts` boots one. Set `process.env.ASTRA_NAVI_NO_OS_KEYRING = "1"`, and give each test `testLimit(60_000)`.

- `it("a held item is in held-for-later.enc, sealed, and back in the digest after a restart")`:
  - `getInitiative().raise(...)` while the arbiter reads `away_from_desk` (push `screenLock.set` locked through `invokeRpc`) puts it in the digest;
  - after `stop()`, `held-for-later.enc` exists, `held-for-later.json` does not, and no file's bytes contain the item's marker text;
  - a new daemon on the same dir has it in `attentionArbiter.queuedDigest()`, and `deliver` has not been called.
- `it("chat.forgetAll removes the document and its set-asides and empties both holds")`: create a `held-for-later.enc.unopened-0123abcd` by hand first.
- `it("runtime.ts stays under its ceiling")`: `readFileSync("src/daemon/runtime.ts").split("\n").length <= 5500`. Add this only if no existing ceiling test covers runtime.ts; grep `5500\|5_500` in `tests/` first, and if one exists, skip this test.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/heldForLaterDaemon.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the helper and the runtime.ts lines**

- [ ] **Step 4: Run the tests, the daemon's start/stop suites and the type check**

Run: `npx vitest run tests/heldForLaterDaemon.test.ts tests/profileRestoreQuiesce.test.ts && npm run typecheck && wc -l src/daemon/runtime.ts`
Expected: PASS, and runtime.ts at ≤ 5,285 lines.

- [ ] **Step 5: Commit**

```bash
npx prettier --write src/daemon/heldForLaterWiring.ts tests/heldForLaterDaemon.test.ts
git add src/daemon/heldForLaterWiring.ts src/daemon/runtime.ts tests/heldForLaterDaemon.test.ts
git commit -m "feat(daemon): keep what she holds across a restart, and forget it with her conversations"
```

---

### Task 6: Wipes, exports and the key change

**Files:**

- Modify: `src/core/keyRecovery.ts` (the candidate loop ~424-435: also take `isHeldForLaterSetAside(entry.name)`)
- Modify: `src/core/cryptoPrimitives.ts:1055-1058` (add `"held-for-later.enc"` to `SELF_CHECKED_SEALED_FILES`, with a one-line comment: its owner sets a copy aside itself)
- Test: `tests/heldForLaterWipes.test.ts` (new)

**Interfaces:**

- Consumes: `HELD_FOR_LATER_FILE`, `isHeldForLaterSetAside` (Task 4).

- [ ] **Step 1: Write the failing tests** (follow the named tests' set-up)

- `it("Start fresh moves held-for-later.enc and its set-asides into the quarantine folder")`. The pattern is `tests/zpCopiesStayWithTheirKeys.test.ts:104`. With two `held-for-later.enc.unopened-<hex>` files, `movedFiles` contains all three, none is left in the data dir, and all three are in `quarantineDir`. Another set-aside (`zp-list.enc.unopened-<hex>`) stays where it is.
- `it("a profile restore takes held-for-later.enc out with the old profile")`. The pattern is `tests/profileRestoreEqualsBackup.test.ts:249`: `removedFiles` contains `"held-for-later.enc"`.
- `it("neither the support bundle nor memory.export carries what is held")`. A held document's item has the marker text `HELD-MARKER-7f3a`. Neither `JSON.stringify` of `buildRedactedSupportBundle(...)` (built as `tests/` builds it today) nor the `exportMemoryBundle` result contains the marker or `"held-for-later"`.
- `it("a key change sets a damaged held-for-later.enc aside and completes")`. The pattern is the existing `rotateKey` tests in `tests/encryptedStore.test.ts`.

- [ ] **Step 2: Run the tests to verify they fail** (Start fresh and the key change fail; the export test may already pass, which is expected: it pins today's behaviour)

Run: `npx vitest run tests/heldForLaterWipes.test.ts`

- [ ] **Step 3: Implement the two changes above**

- [ ] **Step 4: Run the tests and the neighbours**

Run: `npx vitest run tests/heldForLaterWipes.test.ts tests/zpCopiesStayWithTheirKeys.test.ts tests/zeroPlaintextDataDir.test.ts tests/profileBackupAndRecovery.test.ts tests/encryptedStore.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
npx prettier --write tests/heldForLaterWipes.test.ts
git add src/core/keyRecovery.ts src/core/cryptoPrimitives.ts tests/heldForLaterWipes.test.ts
git commit -m "feat(held-for-later): Start fresh takes its set-asides along; a damaged copy never stops a key change"
```

---

### Task 7: The evening scenario flips slice 1's gap

**Files:**

- Modify: `evals/evening/rig.ts`:
  - track `lastLock: boolean | null`, set in `desk.leave` / `desk.return`;
  - in `restart()`, after `boot()` and before the second `snapshot()`:
    - re-send `screenLock.set { locked: lastLock }` when it is not null, as the attached desktop does;
    - make one `getGameWatch().look()` and then `getOsEventBus()?.pollOnce()`, as the daemon's 7 s start timer and bus poll would.
- Modify: `evals/evening/scenario.ts`. In STEP_GAME's comment, the reason for the wait is no longer "lost to the restart". The wait itself stays.
- Modify: `tests/eveningScenario.test.ts` (a new `describe` after "known gaps")

**Interfaces:**

- Consumes: everything above, through the daemon.

- [ ] **Step 1: Write the failing tests**

In `describe("an evening with Astra, held across a restart (G44, CI)")`, give each test `testLimit(90_000)`:

- `it("restart while away: what waited is told once, after he is back, and nothing before")`.
  - The script is STEP_DESK's actions with `{ do: "daemon.restart" }` inserted before `desk.return`, and STEP_DESK's `waits`/`expect`.
  - `scoreEvening(...).findings` equals `[]`.
  - Exactly one saying matches `/^While you were away/`, and it contains `/fixed by a later run/`.
  - No saying matches `/^While you were away/` between the restart marker and the `desk.return` action.
- `it("restart inside the 15 s window: told once, after the restart")`. The actions are `desk.leave`, `build.fail`, `build.pass`, `desk.return`, `daemon.restart`, with no wait between the last two. Exactly one `/^While you were away/` saying arrives after the restart marker, and none before it.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/eveningScenario.test.ts -t "held across a restart"`
Expected: FAIL (no away digest after the restart).

- [ ] **Step 3: Make the rig changes above** (the product code is done in Tasks 1-6)

- [ ] **Step 4: Run the whole evening file**

Run: `npx vitest run tests/eveningScenario.test.ts`
Expected: PASS. That covers every existing evening test and the restart step ("nothing is told again").

- [ ] **Step 5: Commit**

```bash
git add evals/evening/rig.ts evals/evening/scenario.ts tests/eveningScenario.test.ts
git commit -m "test(evening): a restart while away or inside the return wait tells what waited once"
```

---

## After the tasks (the controller, not an implementer)

- **Full runs:**
  - `npm run typecheck`;
  - `npm run lint` on the changed files;
  - the full unit suite, as `npm run test:offline -- unit` runs it, with leftover-process checks;
  - e2e.
- **Review:** the whole-branch review (most capable model), then the mandatory feature-dev:code-reviewer.
- **The PR into next:**
  - the body lists the spec's Known limits, including the lock wait 5f0faf asked to be named;
  - it merges on 14/14 + CLEAN, squash, `--match-head-commit`.
- **Afterwards:**
  - the board;
  - the bug log, if a bug was found;
  - memory;
  - cleanup.
