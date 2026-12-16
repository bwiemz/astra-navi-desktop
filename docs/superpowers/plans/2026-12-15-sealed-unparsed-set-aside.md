# Sealed Files That Open but Won't Parse: Implementation Plan (G47 PR 1)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** No store replaces his sealed file with a default when the file opened but its own parse failed. The copy is kept aside first.

**Architecture:** `SealedDocument.keepAsideOnNextWrite()` (commit 30c849d8, already on this branch) makes the next write rename the copy to `<name>.unopened-<hex>`. Each store calls it in every branch where it discards what it read and starts from its default. That covers bad JSON, the wrong shape, a schema failure, and a `version` newer than the store knows. Files that parse keep today's behaviour exactly.

**Tech Stack:** TypeScript (strict), Node, vitest.

**Spec:** the board's G47 (decided 2026-12-15: 5f0faf yes to all four picks). There is no spec file; the survey is at `<workspace>/sealed-survey.md`, one section per site, and is read-only evidence from a subagent. Check every claim of it against the code before relying on it.

## Global Constraints

- Branch `fix/sealed-unparsed-set-aside`, into **main**. Never edit `src/core/sealedFile.ts` or `tests/sealedFile.test.ts`. Commit 30c849d8 is frozen, because d9bb79's C1 cherry-picks it byte for byte.
- The rule (5f0faf, G47): when a store discards the whole document it read, for bad JSON, the wrong shape, a schema failure, or a `version` greater than the one it writes, it calls `doc.keepAsideOnNextWrite()` and starts from its default. A `version` greater than the store's own counts as a failure even where today's code reads it as current. An older version keeps whatever migration it has today. If today's code discards an older version, that branch calls keepAside too.
- Out of scope in PR 1: single entries a parser drops (PR 2); write-before-load paths (their own G item); `skillEvolution` (ledger and key), `workflowRunner` signing key, and `missionLease` (Task 7 only).
- A file that parses must behave exactly as today: no aside copy, no new warning, same state.
- A decrypt failure keeps today's behaviour (SealedDocument's own `unopened` path).
- Tests run in **sealed mode**, with a real `new EncryptedStore({ dataDir, key: randomBytes(32) })` in a fresh `mkdtemp` folder removed in `afterEach`. Put the corrupt text in place with `enc.writeEncrypted(<sealed name>, text)`.
- Every run of the daemon, CLI or tests sets `ASTRA_NAVI_NO_OS_KEYRING=1`. Never call `secret-tool`.
- Prettier: never `--write` a whole existing file. Format only your own lines (run `npx prettier <file> | diff <file> -`, and every difference must be a line you wrote). ESLint must be clean on the files you touch. `npm run -s typecheck` must exit 0.
- Comments follow the code's voice: plain sentences about her and his data, no ticket numbers.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- **A file that parses fine:** no `.unopened-` copy appears after load + write, for every store touched (each task's control test).
- **A store that loads twice in one process** (reload, re-read before write): one aside copy, not one per load. The mark outlives reads and a write clears it.
- **A newer version that today's code reads as current:** it now starts empty and keeps the file aside. The test writes `version: <current + 1>` in an otherwise valid document.
- **A store whose failing branch also resets other state** (brain history's privacy latches, a safety pause): what it resets stays as today, except where a task says otherwise.
- **Plain mode** (no EncryptedStore, test rigs): unchanged unless the store already reads through a SealedDocument.

---

### Shared test helper (Task 1 creates it, later tasks use it)

`tests/helpers/sealedAside.ts`:
- `export async function sealedRig(): Promise<{ dir: string; enc: EncryptedStore; cleanup(): Promise<void> }>`
- `export function asideCopies(dir: string, sealedName: string): string[]`: names starting with `${sealedName}.unopened-`.
- `export function expectKeptAsideOnce(dir: string, sealedName: string, original: Buffer): void`: exactly one aside copy whose bytes equal `original`.

The per-store test shape, used by every task. One `describe` per store, in one test file per task, `tests/sealedUnparsed<Area>.test.ts`:
1. `"<store>: a file that opens but won't parse is kept aside, and she starts empty"`: write `"{not json"`, keep the raw sealed bytes, load the store through its public API, and assert the default state. Trigger one write through the public API. `expectKeptAsideOnce`, and the live file holds the new state. Trigger a second write, and there is still exactly one copy with the same bytes.
2. `"<store>: a newer version is kept aside, not read as hers"` (only where the format has a `version`): a valid document with `version` + 1, then the same assertions.
3. `"<store>: a file that parses is never set aside"`: a valid document, then load and write. No copy, and the state holds what was written.

Each test must fail on the code before the task's change (watch it fail and say so in the report), except the control test (3).

---

### Task 1: Helper, and the companion stores: dailyRituals, openLoops, companionState

**Files:** Create `tests/helpers/sealedAside.ts` and `tests/sealedUnparsedCompanion.test.ts`. Modify `src/core/dailyRituals.ts` (load ~358-367, `parsePersisted` ~152), `src/core/openLoops.ts` (load ~329, `parsePersisted` ~222) and `src/core/companionState.ts` (load ~714, `parsePersistedState`). Survey §12, §19, §4.

- [ ] Write the helper and the three-test shape for each store, and watch tests 1 and 2 fail.
- [ ] Where a parse helper returns a fallback on failure, make the failure visible to `load()` (e.g. return `null`, or `{ state, failed: true }`), and call keepAside there. Keep the helper's other callers unchanged.
- [ ] Tests green, lint, prettier (own lines), typecheck.
- [ ] Commit: `fix(sealed): companion stores keep a file they can't read instead of replacing it`.

### Task 2: cloudProfileCard, learner, stationAccount, station devices

**Files:** Create `tests/sealedUnparsedAccountAndLearning.test.ts`. Modify `src/core/cloudProfileCard.ts` (load catch ~420, the fallback returns of `parsePersistedCard`), `src/core/learner.ts` (load ~422-432), `src/core/stationAccount.ts` (load ~247-249) and `src/core/station.ts` (`loadDevices` ~2623-2635, sealed branch). Survey §2, §8, §27, §32.

- [ ] For each store: the three-test shape, watch it fail, then the change.
- [ ] stationAccount and station devices: the account and paired devices are security state. Keeping aside and starting empty means he pairs again, which is the safe direction. Starting empty must not widen access: assert in a test that an empty account or devices list admits no device.
- [ ] Commit: `fix(sealed): account, devices, profile card and learner keep an unreadable file aside`.

### Task 3: agenda, reminders, routines, fastVoice timers, searchBudget

**Files:** Create `tests/sealedUnparsedDayStores.test.ts`. Modify `src/core/agenda.ts` (`readOwn` ~395-423), `src/core/reminders.ts` (`start` ~189-201), `src/core/routines.ts` (load ~100-110), `src/core/fastVoiceCommands.ts` (`start` ~632-657) and `src/core/searchBudget.ts` (load ~62-68). Survey §1, §21, §16, §6, §15.

- [ ] For each store: the three-test shape, watch it fail, then the change. searchBudget has no version, so it gets tests 1 and 3 only.
- [ ] agenda and fastVoice tidy on load (expired items) and then write. That tidy is deliberate pruning and copies nothing. Only whole-document failure calls keepAside.
- [ ] Commit: `fix(sealed): day stores keep an unreadable file aside instead of starting over it`.

### Task 4: offlineCoordinator, skillCompiler, missionInbox, projectWatchLedger, durableCheckpoints

**Files:** Create `tests/sealedUnparsedWorkStores.test.ts`. Modify `src/core/offlineCoordinator.ts` (load ~150-185), `src/core/skillCompiler.ts` (load ~811-826, including the silent `parsed.success` false), `src/core/missionInbox.ts` (load ~468-472, 487), `src/core/projectWatchLedger.ts` (load ~1356, `parsePersisted` ~1087/1089) and `src/core/durableCheckpoints.ts` (`normalizeSnapshot` ~917, the whole-document fallbacks only). Survey §24, §25, §13, §20, §5.

- [ ] For each store: the three-test shape, watch it fail, then the change. offlineCoordinator has no version, so tests 1 and 3 only.
- [ ] durableCheckpoints: its JSON throw already refuses; only the wrong-shape branch falls back. Leave `upsertJob`'s write-before-load alone (out of scope) and say so in the report.
- [ ] Commit: `fix(sealed): work stores keep an unreadable file aside instead of starting over it`.

### Task 5: missionPlan, mcpLockfile reset, proactiveTuning, sdft registry

**Files:** Create `tests/sealedUnparsedSpecialCases.test.ts`. Modify `src/core/missionPlan.ts` (load ~1302-1370 and the `.bad` write ~1338), `src/core/mcpLockfile.ts` (`resetUnreadable` ~476-492), `src/core/proactiveTuning.ts` (load ~1140-1196) and `src/core/sdftEpochManager.ts` (`ensureReady` registry branch ~1673-1678). Survey §9, §10, §11, §17, §18, §36.

- [ ] **missionPlan:** the fixed-name `.bad` copy, which a second bad load overwrites, is replaced by keepAside on the board document. Existing tests that look for `.bad` (`tests/sealedLists.test.ts` and any other; grep) are updated to look for the `.unopened-` copy. A single damaged mission that today makes the whole load fail behaves the same way. Per-field coercions inside `readMission` are PR 2.
- [ ] **mcpLockfile `resetUnreadable()`:** when the sealed copy decrypted but failed to parse, call keepAside before its save, so the reset never overwrites. The decrypt-failure branch is unchanged.
- [ ] **proactiveTuning:** the sealed load calls `readEncrypted` directly, bypassing the document. Route it through `doc.read()`, so a decrypt failure gets the document's own aside, and call keepAside when `applySerializedRules` returns false. Its plain branch (§18) gets the same keepAside call.
- [ ] **sdft registry:** the silent else in `ensureReady` calls keepAside.
- [ ] Three-test shape for each (mcpLockfile: corrupt then `resetUnreadable()` then save keeps the copy aside; proactiveTuning: also one decrypt-failure test).
- [ ] Commit: `fix(sealed): missions, tool pins, tuning rules and the sdft registry keep an unreadable file aside`.

### Task 6: brain history

**Files:** Create `tests/sealedUnparsedHistory.test.ts`. Modify `src/core/brain.ts` (`loadHistory` ~6014-6047, the "not in a usable form" and catch branches). Survey §7.

- [ ] Three-test shape through the Brain's public surface: a history file that won't parse, a newer version, and a valid one. Find how existing tests build a Brain with `historyFile` + `encryptedStore` (grep the tests for `historyFile`) and reuse that rig.
- [ ] What the failing branch resets today (privacy latches, taint state) stays exactly as it is. Only keepAside is added.
- [ ] Commit: `fix(sealed): her saved conversation is kept aside when it can't be read`.

### Task 7: keys refuse, lease and ledger fail closed (G47 choices 1 and 2, decided)

**Files:** Create `tests/sealedUnparsedKeysAndLease.test.ts`. Modify `src/core/skillEvolution.ts` (key ~562-586, ledger ~591-608), `src/core/workflowRunner.ts` (`ensureSigningKeyPair` ~2388-2411, `parseSigningKeyPair`) and `src/core/missionLease.ts` (load `!parsed.success` ~435-439). Survey §22, §23, §33, §14.

- [ ] **Signing keys (skillEvolution, workflowRunner):** a key document that decrypts but won't parse makes the load throw, and no new key is made over it. The error names the file and the one deliberate way to start over (5f0faf's note): an existing reset path if the code has one (grep for how the sdft key and mcpLockfile tell him), otherwise a sentence saying to move the named file aside. The original bytes stay untouched. Tests: the bytes are unchanged after the failed load and after any later call that would have signed, and the error names the file.
- [ ] **missionLease:** a schema failure throws, as a JSON failure already does. Fencing epochs never reset to empty. Test: a wrong-shape lease file throws and the bytes are unchanged.
- [ ] **skillEvolution ledger:** whole-document failure calls keepAside and starts **paused** (`autoSynthesisPaused: true`), so a ledger she can't read never lifts a safety pause. Test: an unreadable ledger leaves synthesis paused and keeps the file aside.
- [ ] Commit: `fix(sealed): signing keys and the mission lease refuse a file they can't read; the evolution ledger starts paused`.

### Task 8: Docs and the whole suite

- [ ] Add a line under the next release's fixes in `CHANGELOG.md` if the repo keeps one for main (check how recent fix PRs did it), in the house voice.
- [ ] Full suite with `ASTRA_NAVI_NO_OS_KEYRING=1 npm test`. All green, and any failure named in the report.
- [ ] Commit only if files changed.
