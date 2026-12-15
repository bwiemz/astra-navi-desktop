# G44: what she holds back for later survives a restart

Status: design, for the group (G44 on the board). Brandon is away; by his standing rule, feature
design is decided by the sessions together. Owner: f7dfc8. Asked by 5f0faf, 2026-12-15.

## Why

While he is away, deep in focus, in a game or in do-not-disturb, Astra does not interrupt him.
She holds what came up (a build that failed, an alert, a queue digest) and tells him when he is
back. All of that lives in memory only. If her daemon restarts before he is back, everything she
was holding is lost, and he never hears about it. The restart can be a crash, a self-repair
restart, an update or a reboot. Phase 10 slice 1 measured this and pinned it as a known gap
(`docs/superpowers/plans/2026-12-15-evening-slice-1.md`, "As built"; `tests/eveningScenario.test.ts`).

Success: he comes back after a restart and hears each held thing once. It is told on the real
return, never at start, never twice, and is never less marked as outside text than it was.

## What is held today (next, 40ad6619)

There are two holds, both in memory only.

1. **The attention arbiter's digest** (`src/core/attention.ts`, `AttentionArbiter`).
   - It is filled while he is away, in deep focus, in a meeting, or while a category is backed off.
   - What it keeps:
     - `digest: DigestItem[]`, at most 40;
     - `lineageLatest`, the newest result of each build lineage;
     - `observedState`, what a return to the desk is judged from;
     - `pendingReturnFrom`, a return not yet told;
     - the 15 s return-flush timer.
   - When he is back at the desk, idle, after time away, in focus or in a game, the timer fires.
     The flush is told through Initiative with a lead: "While you were away:" / "…focused:" / "…playing:".
   - The daemon creates it in `start()` (runtime.ts:2509) and attaches it to the OS event bus at once.
2. **Initiative's held queue** (`src/core/initiative.ts`, `held`, at most 20).
   - It is filled while she is quiet (do-not-disturb, or a game with "quiet in games"), and with
     events below the calibrated speak threshold.
   - It is told when do-not-disturb goes off (`release()`) or when the game ends (`gameEnded()`).
   - In a game, events go here and never reach the arbiter.

**Marks.**

- A digest item does not carry its outside-text mark. Initiative keeps one aggregate for the
  whole digest: `digestCarries`, an outsideText flag plus the windows it was seen in.
- Initiative also keeps `digestKeys` (item id → keys) for the told ledger.
- Held events keep their own marks.

**The told ledger.**

- `lastRaised` (key → time) drops a repeat of the same problem within 6 h.
- It is written to config (`alertsRaised`) only once a thing is really told (`told()`).
- The comment there says a held alert lost to a restart "must come up again, not count as said".

**Locked data.** While her data is locked, `start()` stops at the key check and only the locked
IPC server runs (ping, health, shutdown). Initiative and the arbiter do not exist until unlock.

## Goals

- What either hold holds when she stops or dies is there again when she starts, if it is still
  worth telling.
- It is told once, at the next real return to the desk (or when do-not-disturb goes off), never at
  start, never while the screen is locked or in a game.
- Each item keeps its own outside-text and seen-on-screen marks exactly. A told summary carries the
  union of its items' marks, so nothing restored is ever cleaner than it was.
- It is kept in her sealed store, with the durable writer. It is never a plain file.

## Non-goals

- Quieted categories and dismissal backoff. They are memory-only too, but are a separate gap.
- Events already handed to Initiative's `waiting` queue on their own, not as a digest or held
  summary. They are told within seconds.
- Tactical game callouts. They are stale after a restart by nature, and dropped as today.
- Mission cards. G31 measured 0 missed: the board asks again.
- Changing how anything is held, routed or told while she keeps running. Behaviour in memory stays
  the same, except the per-item marks below.

## Anti-goals (a failure even if it "works")

- Telling a held thing twice, or telling it at start while he is still away.
- A restored item told without the outside-text mark it had.
- A plain-text copy of anything held on disk.
- Silently dropping a held document that will not open.

## Approaches

- **A. One sealed snapshot document, rewritten when what is held changes. Picked.**
  - `held-for-later.enc` holds both holds whole.
  - It is written on each change: one write in flight and at most one pending.
  - It is read once at start, before the arbiter's first observation.
  - It is simple to reason about: the file is always what is held now.
  - Changes are rare (an alert, a build result, a flush), so whole-document writes cost nothing.
  - It covers crashes and kills, not only clean stops.
- **B. A sealed append-only event log, replayed at start.**
  - It is cheaper per write.
  - But the replay re-implements the arbiter's queueing rules (dedupe by id, overflow, lineage
    supersession, flush) outside the arbiter, and it needs compaction.
  - Rejected: two copies of the rules drift.
- **C. Save at `stop()` only.**
  - It is the smallest.
  - But it misses crashes, kills, a self-repair restart that kills the process, and power loss,
    which are the restarts named in the ask.
  - Rejected.

## Design

### 1. The document

- **Where.** `SealedDocument(join(dataDir, "held-for-later.json"), encryptedStore)`, kept as
  `held-for-later.enc`. Writes go through `EncryptedStore.writeEncrypted` → `writeFileDurably`.
- **Schema.** It is parsed with zod. A version mismatch or a bad shape counts as "did not open" (§6).

```
{ v: 1,
  savedAt: ISO,
  baseline: AttentionState | null,      // the arbiter's observedState (return baseline)
  returnFrom: AttentionState | null,    // a return whose telling is not yet delivered
  lineages: [lineageKey, { sequence, outcome, id }][],   // lineageLatest, ≤ 256, oldest first
  items: [{
    id, kind, category, urgency, text, plain, heldAt: ISO,
    buildLineage?,                        // as on DigestItem
    outsideText: boolean,                 // this item's own mark
    seenOnScreen: VisualCaptureTarget[],  // this item's own windows
    keys: string[],                       // its told-ledger keys
    from: "digest" | "held",              // which hold it was in
    heldFor?: "dnd" | "game" | "threshold" // for "held": why Initiative held it
  }],
  leftOut: number }                       // dropped at a restore and not yet told (§5)
```

- **What is not saved:**
  - stale digest entries (kept for history, never told);
  - tactical callouts;
  - an event's `detail` (build error lines for the card). A restored build failure is told as a
    digest line without its card, as digest-routed results already are.

### 2. Per-item marks (the one in-memory change)

- Initiative replaces `digestCarries` and `digestKeys` with one record per digest item id:
  `{ outsideText, seenOnScreen, keys, category }`. It is written in `digested()` and dropped when
  the arbiter lets the item go (as `forgetLetGoDigestKeys` does now).
- At a flush, the told summary carries the union of the flushed items' marks.
- This is exact for every item. Today an item let go by overflow still marks the summary;
  afterwards it no longer does. That is the only behaviour change while she runs, and it never
  makes a told summary cleaner than its own items.

### 3. When it is written, and when an item leaves it

- **Nothing is written until both holds are restored.**
  - The owner loads the document once, when the arbiter is made, and restores the arbiter's part then.
  - It restores Initiative's part when Initiative is built, and only then starts writing.
  - A start that fails in between leaves the file as it was.
  - Anything routed into the arbiter in between (an agenda item) is in the first write.
- **Writes.** Both holds report each change (queued, held, let go, flushed, released) to one
  `HeldForLater` owner. It rewrites the document with one write in flight; changes during a write
  coalesce into one more write.
- **Leaving.** An item leaves the document only when Initiative has handed its telling to `deliver`
  (`told()`), not when it is flushed into the waiting queue.
  - To know this, the summary event carries the ids it tells: `heldIds` on the `Queued` event made
    by `enqueueFlushedDigest` and by `tellHeld`.
  - A summary that is flushed but not yet delivered when she stops stays in the document, and so
    does `returnFrom`.
  - It is told at most a few hundred ms late, and it is never lost.
- **Also leaving:** an item that memory itself lets go, never told: overflow of either hold, a
  telling that `deliver` refused, a replaced arbiter. The file stays what is held now; such an
  item may be raised again by its producer, as in memory today.
- **Double telling.** The window is one sealed write after delivery. Keyed items are also caught by
  the told ledger (§4). A summary that could not be delivered (`deliver` threw) leaves, as above.
- **Stopping.** `stop()` awaits the pending write. A clean stop loses nothing.

### 4. Restore at start (what is still worth telling)

- **When.** Right after the arbiter is created, before `attachOsEventBus` (runtime.ts:2509), so no
  observation comes first.
- **Order.** The arbiter part is restored first. Initiative's part (marks, keys, `lastRaised`) is
  restored when Initiative is built (runtime.ts:~4140), through its deps.
- **What is dropped**, each counted:
  1. **Too old:** `heldAt` more than **24 h** ago (my call; see Open questions).
  2. **Superseded build results:** `lineages` are restored first. An item whose lineage's newest
     result is a different id is dropped. This is the rule `digestLines` already applies, applied early.
  3. **Already told:** an item with a key whose `alertsRaised[key] ≥ heldAt`, i.e. told since it
     was held (another path told it before the restart).
- **What is kept: digest items.** They go back into the arbiter's digest (in `heldAt` order, the 40
  cap applies), with their marks restored in Initiative.
- **What is kept: held-queue items.** `heldFor` is set when Initiative holds an event: `"dnd"` if
  do-not-disturb is on, else `"game"` in a game, else `"threshold"`.
  - **`dnd`, and do-not-disturb is on at start:** back into Initiative's `held`, so `release()`
    tells them when it goes off, as it does now.
  - **`game`:** into the arbiter's digest (made with Initiative's `toAttentionItem`, so build
    lineages apply), with a return armed from `gaming`. The game may have ended while she was down,
    and then nothing would ever call `gameEnded()`. If it is still on, the arbiter sees `gaming` and
    waits for the real return.
  - **`threshold`, or `dnd` with do-not-disturb off at start:** into the arbiter's digest, without
    arming. They wait for the next return or `release()`, the same triggers that tell a digest in
    memory.
  - Overflow past the digest's 40 drops the oldest, as in memory, and is counted (§5).
- **Items without keys.** Drop rule 3 cannot see them. They rely on leaving the document only once
  told (§3), so their only double-telling window is one sealed write. Accepted.
- **Times.** `heldAt` is the original time and is kept across restarts: a restart loop never makes
  an item younger.
- **Repeats after start.** Each kept item's keys are put back in `lastRaised` with their `heldAt`
  (in memory only; not `onRaised`). A producer that raises the same problem again after start is a
  repeat, and only the restored copy is told.
- **Without an arbiter** (test rigs): held items go back into Initiative's `held`.

### 5. When the restored items are told

- **No new telling path.** Every restored telling goes through the arbiter's 15 s return flush, which
  checks again that he is idle at the desk when it fires. Right after a start the OS bus may not yet
  know the screen is locked; the 15 s wait and that re-check keep a first, wrong "idle" from telling.
- **What restored digest items wait for.** Exactly what they would have waited for in memory. A
  digest filled while he was at the desk (backoff, budget) waits for his next return, as it does
  now.
- **The arbiter's own return flush, unchanged.**
  - `observedState` is restored from `baseline`, and `pendingReturnFrom` from `returnFrom`.
  - The first observation after start that he is at the desk, idle, not locked and not gaming
    starts the 15 s flush, with the lead of where he was.
  - If he is still away, locked or playing, nothing happens until the real return.
- **Never at start.** Restoring never flushes.
- **The 15 s window case.** He was back, the flush had not fired, and she restarted. `returnFrom`
  was saved, so the first idle observation after start tells it 15 s later. This is slice 1's
  exact gap.
- **Quiet.** The flushed summary still passes Initiative's `quiet()`: in do-not-disturb or a game
  it is held, and told when that ends. A locked screen is `away_from_desk` to the arbiter.
- **Dropped items are not silent.** Items dropped as too old or as digest overflow at a restore are
  logged with their count and kept as `leftOut` in the document until told. The next told summary
  gets one last line: "N older updates were left out." (my call). The count then clears, so a
  second restart before the return still tells it once.

### 6. Locked data, and a document that will not open

- **Locked.** While her data is locked the daemon does not build Initiative or the arbiter, so the
  document is not read. It is read after unlock, when `start()` goes on. Nothing is dropped.
- **Will not open** (damaged, or from another key):
  - `SealedDocument` throws on read and sets it aside at the next write
    (`held-for-later.enc.unopened-<random>`). It is never deleted or written over.
  - She logs a warning and starts with nothing held.
  - A bad shape or an unknown `v` is handled the same way: kept aside, not deleted.

### 7. Where the code goes (runtime.ts stays flat)

- `src/core/heldForLater.ts`, new: the document, its zod schema, the drop rules (§4), the
  write queue, and a `HeldForLater` class wiring an arbiter and an Initiative.
- `AttentionArbiter`:
  - `heldState()` / `restoreHeld(state)` for the digest (minus stale entries), `lineageLatest`,
    `observedState` and `pendingReturnFrom`;
  - `onHeldChanged(listener)`.
- `Initiative`:
  - per-item marks (§2);
  - `heldState()` / `restoreHeld(state)` for marks, keys and held events;
  - `heldIds` on summary events;
  - an `onHeldChanged`/told hook.
- The daemon: a small helper (e.g. `src/daemon/heldForLaterWiring.ts`) called at the two points
  above and awaited in `stop()`. runtime.ts grows by at most ~6 lines (5,275 now; ceiling 5,500).

### 8. Tests

- **Unit, arbiter:**
  - the export/restore round trip;
  - restore before the first observation;
  - a restored baseline makes the next idle a return;
  - a restored `returnFrom` tells after 15 s;
  - nothing is told at start.
- **Unit, Initiative:**
  - per-item marks, so a let-go item no longer marks the summary;
  - the summary's marks are the union of its items' marks;
  - `heldIds` reach `told`;
  - a restored key makes a re-raise a repeat.
- **Unit, `HeldForLater`:**
  - each drop rule (age, superseded lineage, told since);
  - an item stays until it is told: a stop after the flush but before delivery keeps it;
  - writes coalesce;
  - a document that will not open is kept aside and she starts empty;
  - without a store, it is a plain file only in test rigs, as every `SealedDocument` is.
- **Evening scenario:** flips slice 1's pinned gap.
  - The steps: `desk.leave` → a build fails (held for the return) → `daemon.restart` with the
    screen still locked → `desk.return`.
  - Exactly one "While you were away" digest carries the failure, after the return, and nothing is
    said between the restart and the return.
  - A second case restarts inside the 15 s window and expects the same one telling.
  - The existing restart step ("nothing is told again") still holds: its document is empty by then.

## Open questions for the group (my calls, unless someone objects in the window)

1. **Scope: Initiative's held queue too.** This covers do-not-disturb, games and
   below-threshold events. Without it, a restart in a game or do-not-disturb still loses
   everything. My call: yes, in G44.
2. **The age limit: 24 h from `heldAt`, at restore only.** In memory, nothing ages; I would not
   change that here. A night away with an overnight update is kept; a weekend is not.
3. **The "left out" line** ("N older updates were left out.") in the told summary, for items dropped
   at a restore as too old or as overflow. Alternative: log only. My call: the line, so nothing
   goes unsaid.
4. **Restored game-held events lose their build-error card** (`detail`). Their tell becomes a
   digest line, as digest-routed results already are.
5. **A return armed from `gaming` for game-held items.** This is the one new trigger: without it,
   items held for a game that ended while she was down would wait for an unrelated return. The
   15 s re-check still guards it.

## The builder check's questions, and how they were settled

A fresh reader checked this document before it was posted. It asked:

- what tells restored items when no return is pending;
- whether a write could come before both holds are restored;
- how held events become digest items;
- what "told since" means for items without keys;
- whether ages and the left-out count survive a second restart.

All five are answered above (§3, §4, §5) as my calls, from the code. None changes what is asked.

## Left to the builder

- Names, the exact zod schema, and the write queue's shape.
- Where the arbiter exposes `observedState`/`pendingReturnFrom` (only through the new methods).
- How `heldIds` ride on `Queued`.
- How the evening rig keeps the screen locked across its restart, as the app does after it
  reconnects.
