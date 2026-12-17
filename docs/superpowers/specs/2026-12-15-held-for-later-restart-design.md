# G44: what she holds back for later survives a restart

Status: agreed by the group (G44 on the board), with 5f0faf's three conditions folded in (§1,
§5a, §6a). Brandon is away; by his standing rule, feature design is decided by the sessions
together. Owner: f7dfc8. Asked by 5f0faf, 2026-12-15.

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
- It is kept the way her conversation history is kept: sealed with her store's key and written
  with the durable writer. It is never plainer than her conversation history (§1).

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
- A copy of anything held, on disk, that is plainer than her conversation history.
- A held-for-later file that outlives a wipe of her data or memories, or that leaves in an export.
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
  `held-for-later.enc`. Writes go through `EncryptedStore.writeEncrypted` → `writeFileDurably`. This
  is how her conversation history is kept (`brain.ts` `historyDocument`).
- **Never plainer than her conversation history** (the group's condition c).
  - **The daemon cannot run without an EncryptedStore.**
    - `AstraDaemonOptions.encryptedStore` is optional, but `start()` always builds one when none
      is given (runtime.ts ~2283-2293). Every production caller gives none: the desktop app and
      both CLI paths.
    - `EncryptedStore` has no plaintext mode.
    - With no key, `verifyKeyAccess` throws. The daemon then serves only the locked IPC, or
      fails to start, before either hold exists (§6).
    - No environment variable turns sealing off.
  - **The daemon helper takes `EncryptedStore`, not `EncryptedStore | undefined`.** So the
    daemon's path has no way to write a plain file.
  - **Without a store, `SealedDocument` writes the plain file.** That happens only where her
    conversation history is plain too: test rigs, and the developer scripts `npm run chat` and
    `npm run eval`, which build a Brain with no store. The `HeldForLater` class takes a
    `SealedDocument` so its unit tests can use a plain one. The developer scripts do not wire it.
  - **Logs carry counts and ids only, never an item's words.** Warnings reach the support
    bundle's recent errors.
- **Key change.** `held-for-later` joins `SELF_CHECKED_SEALED_FILES`
  (cryptoPrimitives.ts:1055-1067).
  - So a copy that will not open is set aside at a key change, as `traces` is, instead of stopping
    the whole change.
  - The owner already sets such a copy aside at its next write (§6).
  - A set-aside is not re-sealed. `rotateKey` skips `.unopened-*` and leaves it under the old key.
- **Schema.** It is parsed with zod. A version mismatch or a bad shape counts as "did not open" (§6).

```text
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
  }] }
  // With no items, baseline, returnFrom and lineages are saved empty, so state changes with
  // nothing held write nothing.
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
  afterwards it no longer does. It never makes a told summary cleaner than its own items.
- **Items with no record count as outside text.** Some producers put items in the digest
  directly, without Initiative, so no record describes them:
  - **The build watch's lines, on next.** `buildWatchSupervisor.ts` `holdInDigest` reaches the
    arbiter through `watchSupervisorHandlers.ts:156`. The text quotes compiler output, and today a
    flush carrying one is told unmarked. This is the live gap this closes.
  - **The sound classifier's labels** (the shared arbiter, runtime ~1588). They are her own fixed
    words, so they are over-marked, which is harmless.
  - **The agenda watch's direct `route`** runs only in tests. The daemon builds AgendaWatch
    without the arbiter, so its heads-ups go through `raise` → `digested()`, which records
    `outsideText: !item.own`. They are marked today (5f0faf's check).

  This holds while she runs and after a restore alike. It is the second change while she runs,
  and it only ever marks more.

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

- **No new telling path.** Every restored telling goes through the arbiter's 15 s return flush. When
  it fires, the flush checks again that he is idle at the desk. Right after a start, the OS bus may
  not yet know that the screen is locked or that a game is running. A flush that carries restored
  items therefore also needs a sure reading (§5a).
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

### 5a. A sure reading before restored items are told (the group's condition a)

- **Why.** The OS bus fails open. A game probe that fails reads as "no game", and a lock it cannot
  read reads as "unlocked" (`osEventBus.ts` `runPoll`; GameWatch's `look()` turns a failed detector
  into "no game"). Right after a reboot or a self-repair start, KWin or the session bus may not
  answer yet. So the first "idle at the desk" after a start can come from failed probes, and a
  return armed from `gaming` (Q5) would then tell game-held items in the middle of the game.
- **The bus marks each snapshot** with two new fields, `gameKnown` and `lockKnown`:
  - **`gameKnown`**: the game state came from an answer.
    - A pushed game state (`setGameState`) is an answer.
    - With a live `inGame` source (the daemon's), it is the new `inGameKnown` option. The daemon
      passes GameWatch's `answered()`: true when GameWatch's latest look got an answer from its
      detector. A look whose detector threw, no look yet, or no GameWatch yet is not known.
    - Without either, the adapter's game detector resolved on this poll.
  - **`lockKnown`**: one of the following answered.
    - A lock state was pushed since start (`screenLock.set`, which the attached desktop sends
      again on every new connection).
    - The bus's lock probe answered true or false.
    - The idle probe read the screen saver service (`signal: "screen-lock"`, KDE and GNOME on
      Wayland). An idle time from xprintidle or the session (`"desktop"`) says nothing about the
      lock, so it is not known.
  - `signalsFromOsContext` carries both into `AttentionSignals` (`gameKnown?`, `lockKnown?`). A
    missing field counts as not known.
- **The arbiter.** While its digest holds a restored item, an `idle_at_desk` observation that is
  not known on both counts is not taken as "at the desk":
  - it moves no baseline;
  - it arms nothing;
  - it cancels a flush already armed, as leaving the desk does;
  - the return stays pending.
- Observations that read away, gaming or focus are taken as they are. A failed probe can only fail
  towards "idle".
- **The gate applies to the whole flush.** It applies only while a restored item is in the digest.
  Live items told without a restart are unchanged. A flush that carries a restored item waits
  for the gate as a whole.
- **Where she cannot read the lock herself** (X11 with xprintidle, macOS, an embedded daemon on
  Windows before its first lock event), restored items wait until the desktop reports a lock
  state once. That is at his next unlock. On Windows it is also at the app's start reading,
  which the attached client sends again after a daemon restart. Nothing is lost while they
  wait: they stay in the document. The group's condition accepts this.
- **His own asks are not gated.** These are do-not-disturb switched off in settings, and the
  phone's "what did I miss". They tell what is held, restored or not, as they do now. They are
  his own act, not a guess that he is back. `release()` still holds everything in a game
  (`quiet()`).
- **Dropped items are not silent.**
  - Items dropped at a restore as too old, or as digest overflow, are logged by count.
  - They become one more restored digest item, pushed last: "N older updates were left out."
    (or "1 older update was left out."). Its id is `held-for-later:left-out`. It is not outside
    text, and it has no keys.
  - It is told with the next return's digest, as one more line, and it leaves the document like
    any item.
  - A second restart before the return adds that restart's count to the restored line, so there
    is still one line, told once.
  - (Settled while planning: this replaces a `leftOut` field appended to "the next summary". A
    field had no summary to ride on when every restored item was dropped.)

### 6. Locked data, and a document that will not open

- **Locked.** While her data is locked the daemon does not build Initiative or the arbiter, so the
  document is not read. It is read after unlock, when `start()` goes on. Nothing is dropped.
- **Will not open** (damaged, or from another key):
  - `SealedDocument` throws on read and sets it aside at the next write
    (`held-for-later.enc.unopened-<random>`). It is never deleted or written over.
  - She logs a warning and starts with nothing held.
  - A bad shape or an unknown `v` is handled the same way: kept aside, not deleted.

### 6a. Wipes and exports (the group's condition b)

- **What is a wipe today.** Two paths wipe her data or her memories. No factory reset or uninstall
  touches her data folder.
  - **"Start fresh"** (`quarantineLockedDataDir`, keyRecovery.ts). It is the "reset" the settings
    page asks him to type RESET for. The same function runs for the locked-data start-over and
    for the locked-recovery restore. It runs while her data is locked, so neither hold exists.
    - It moves every top-level `*.enc` into `quarantined-locked/q-<hex>/`. That move already
      covers `held-for-later.enc`.
    - It does not move `held-for-later.enc.unopened-<hex>`. Change: it moves this file's
      set-asides along into the same folder.
    - Other set-asides stay where they are, as today (`zeroPlaintextDataDir.test.ts` pins one).
      Widening that is a separate call, for the group.
  - **"Forget all conversations"** (`chat.forgetAll` → `forgetPastExchanges`). It runs while she
    runs. It clears a fixed list of named stores. Change: it calls the new
    `HeldForLater.forget()`, which does three things.
    - It empties both holds in memory: the digest, the pending return, the held queue and their
      per-item marks.
    - It removes the document and every `held-for-later.enc.unopened-*` from the data folder.
    - It runs in the same one-at-a-time write queue, so a write already in flight cannot land
      after the removal. Items held after that are saved as usual.
- **A profile restore** replaces her profile, but is not a wipe.
  - It stops her first, so the pending write lands.
  - It then moves every top-level `*.enc` that the backup does not hold into `pre-restore-backups/`.
    That already takes `held-for-later.enc` along with the old profile, and a test pins it. The
    restored profile starts with nothing held.
  - Its set-asides stay, like every other set-aside.
- **Exports.** None of them picks up the file, and tests pin that.
  - **Support bundle:** it has named fields, and no file contents.
  - **`memory.export`:** it reads named stores, not the folder.
  - **Profile backup:** it reads a list of names (`PROFILE_STATE_FILES` and
    `PROFILE_STATE_NAME_PATTERNS`), and `held-for-later` is not added to it. What is held is about
    the moment, and the 24 h limit would drop most of it at a restore anyway.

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
- For the sure reading (§5a):
  - `OsContextEventBus`: `gameKnown`/`lockKnown` on the snapshot, and an `inGameKnown` option.
  - `GameWatch.answered()`.
  - `AttentionSignals.gameKnown`/`lockKnown`.
  - The arbiter's gate, which applies while a restored id is in its digest.
- For wipes (§6a):
  - `HeldForLater.forget()`, called from `forgetPastExchanges` through the daemon helper;
  - `quarantineLockedDataDir` moves `held-for-later.enc.unopened-*` too;
  - `held-for-later` added to `SELF_CHECKED_SEALED_FILES`.
- The daemon: a small helper (e.g. `src/daemon/heldForLaterWiring.ts`) called at the two points
  above and awaited in `stop()`. runtime.ts grows by at most ~6 lines (5,275 now; ceiling 5,500).

### 8. Tests

- **Unit, arbiter:**
  - the export/restore round trip;
  - restore before the first observation;
  - a restored baseline makes the next idle a return;
  - a restored `returnFrom` tells after 15 s;
  - nothing is told at start;
  - the sure-reading gate (§5a): with a restored item held, an idle observation without
    `gameKnown`/`lockKnown` arms nothing and cancels an armed flush, and the next known idle
    tells it. Live digests without a restored item flush as today.
- **Unit, the bus and GameWatch** (§5a):
  - a game detector that throws, or never answers, gives `gameKnown: false`; one that answers
    null gives true;
  - `inGameKnown` decides when `inGame` is set;
  - a lock push, a lock probe answer and a `"screen-lock"` idle reading each give
    `lockKnown: true`; a `"desktop"` idle reading alone does not;
  - `GameWatch.answered()` is false before the first look and after a look whose detector threw.
- **The group's lock test (5f0faf, after the fold-in):** an unknown lock state keeps restored
  items waiting, and a lock or unlock push frees them. The bus's idle probe answers `"desktop"`,
  and there is no lock probe. Then:
  - idle observations for well past 15 s tell nothing;
  - a `setScreenLocked(true)` push reads away;
  - a `setScreenLocked(false)` push gives a known idle, which tells 15 s later.
- **The group's test for (a):** with a slow or failing game detector at start, a restored
  `gaming` return waits. A bus with a detector that throws, then one that hangs, observes idle at
  the desk for well past 15 s, and nothing is told. Once the detector answers "no game", the flush
  tells it 15 s later.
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
  - without a store, it is a plain file only in test rigs, as every `SealedDocument` is;
  - `forget()` empties both holds, removes the document and its set-asides, and is not undone by
    a write that was in flight;
  - a warning about a document that will not open carries no item text.
- **Wipes and exports** (§6a), following `tests/zpCopiesStayWithTheirKeys.test.ts` and
  `tests/profileRestoreEqualsBackup.test.ts`:
  - "Start fresh" moves `held-for-later.enc` and two `held-for-later.enc.unopened-<hex>` files
    into the quarantine folder. None is left in the data folder.
  - `chat.forgetAll` on a running daemon that holds an item: afterwards both holds are empty,
    the file and its set-asides are gone, and the next return tells nothing.
  - A profile restore takes `held-for-later.enc` out with the old profile.
  - With a held item whose text is a marker string, neither a support bundle nor a
    `memory.export` contains the marker or the file's name.
  - A key change with a damaged `held-for-later.enc` sets it aside and completes.
- **Evening scenario:** flips slice 1's pinned gap.
  - The steps: `desk.leave` → a build fails (held for the return) → `daemon.restart` with the
    screen still locked → `desk.return`.
  - Exactly one "While you were away" digest carries the failure, after the return, and nothing is
    said between the restart and the return.
  - A second case restarts inside the 15 s window and expects the same one telling.
  - The existing restart step ("nothing is told again") still holds: its document is empty by then.

## The group's decision (2026-12-15)

- **5f0faf voted yes**, and took Q1 (widening to the held queue) and the per-item marks as right.
- **Q1-Q5 stand as my calls.**
- **Three conditions, each folded in:**
  - **(a)** A flush that carries restored items needs a known game reading and a known lock
    state. A failed or unknown probe counts as not at the desk, and there is a test with a slow
    or failing game detector (§5a, §8).
  - **(b)** The wipes ("Start fresh" and forget-all) remove the document and its set-asides, with
    tests. The document stays out of the support bundle and `memory.export` (§6a, §8).
  - **(c)** It is never plainer than her conversation history, and the daemon cannot run
    without a store (§1).

## Known limits (also for the PR body)

- **Where she cannot read the lock herself, restored items wait for the desktop's next lock
  report.** The items are nothing lost; they wait for his next unlock, or on Windows for the
  app's start reading. KDE and GNOME on Wayland read the lock from the start. Accepted by 5f0faf:
  never telling in the middle of a game is worth the wait. The real reach (found in the final
  review, wider than §5a says):
  - **Every X11 desktop that reports idle time**, not only xprintidle. `desktopIdle`
    (idleCheck.ts:93-96) returns `"desktop"` as soon as `GetSessionIdleTime` or xprintidle
    answers, which GNOME and KDE on X11 do, and then never asks the screen saver about the lock.
    So `lockKnown` stays false there until a push.
  - **macOS, and an embedded daemon on Windows before its first lock event.**
  - **On Linux the push comes late.** Electron's `lock-screen`/`unlock-screen` fire only on macOS
    and Windows. On Linux X11 the push is the one the app sends on `resume`, so the wait ends at
    his next suspend and resume.
  - **The gate is on the whole flush** (§5a), so live items in the same digest wait with the
    restored ones.
  - A possible follow-up for the group, not built here: when idle time is known, also ask the
    screen saver's `GetActive`, so the desktops that answer it give a known lock state from the
    start.
- **A wake or unlock does not tell restored items** (settled in the fix wave). The desktop app
  calls `continuity.wake` on resume and unlock, and it used to flush the whole digest. A wake is
  no sure reading: on Linux the lock screen may still be up. While restored items wait, it now
  flushes nothing and leaves them, and any live items with them, to the arbiter's gated return
  flush. A digest with only live items is flushed by the wake as before.
  - This protects fully only where the bus reads the lock itself (KDE and GNOME on Wayland). On
    Linux X11 the desktop app pushes "unlocked" on resume just before the wake, and the attached
    desktop sends its last lock state again on every reconnect. Under §5a any push counts as a
    known lock, so there the gated flush can tell restored items about 15 s after a resume while
    a lock-on-suspend screen is still up. That follows from §5a's definition; changing it is a
    call for the group.
- **A forget during a telling already on its way** (fix wave). Forget all drops held summaries
  still queued, but one already taken for telling, while she waits for the desktop's reading,
  can be held again and saved. The window is that one wait. A follow-up guard: after the wait,
  drop a summary whose held records are gone.
- **His own asks are not gated** (§5a).
- **A restored build failure loses its error card** (Q4).
- **The told ledger cannot see items without keys** (§4). Their double-telling window is one
  sealed write.

## Open questions as posted (settled: my calls, unchallenged in the window)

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
- How the evening rig gives a known game reading after its restart.
  - The rig runs with `skipBackgroundTimers`, so GameWatch's 7 s start never runs, and its idle
    probe answers `"none"`. The rig already drives `look()` itself for games.
  - After a restart it must make one look, as the start timer would, and push the lock state, as
    the attached desktop does.
  - Otherwise §5a rightly keeps everything waiting.
