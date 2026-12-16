# Her Skill-Evolution Key Is Never Written Before It Is Read: Implementation Plan (G49)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** No path saves her skill-evolution key or ledger before they have been read, and a key file that is there but cannot be read is refused instead of replaced.

**Architecture:** Two layers.
- The controller refuses every save and signature until `load()` has finished, and treats any key read failure other than "no file" like an unreadable key.
- The daemon's locked-boot path holds every method except ping/health/shutdown until the start that follows an unlock has finished, as a normal boot already does by opening its socket last. That wait lives in a small helper module.

**Tech Stack:** TypeScript (strict), Node, vitest.

**Spec:** the board's G49 (posted 3a98d3 2026-12-16 01:03Z). There is no spec file. 5f0faf voted yes to all parts with the conditions below, which are binding. G47 (keys refuse, never regenerate) also binds.

## Global Constraints

- Branch `fix/skill-evolution-load-first`, from main dea3074a, into **main**.
- **The controller (G49 1):**
  - A controller with any file behind it refuses every save and signature until `load()` has finished: `ledgerPath` set, or a `signingKeyPath` without an explicit `keyPair`.
  - The refusal is `SkillEvolutionNotLoadedError`, with exactly this message: `Her skill evolution has not finished loading, so nothing was saved or signed. Try again in a moment.`
  - A controller with no files (`new SkillEvolutionAdmissionController({ store })`, the mission handlers' fallback) is unchanged.
  - `load()` called again, or while loading, returns the same promise.
- **Key read failures (G49 2, Q2 "refuse in both modes"):**
  - A key read that fails with anything but ENOENT sets the same `SkillEvolutionKeyUnreadableError`, naming the file: plain EACCES/EIO, or a sealed copy that won't decrypt.
  - Only ENOENT, or an empty read in sealed mode, lets a new key be made.
  - The refusal must show where he looks. The pause reason in `status()` names the file and says to move it, and the evolution panel shows it as `PAUSED (<reason>)` (roadmapV3Panel.ts ~533).
- **The daemon (G49 3, Q1 "wait, bounded"):**
  - After an unlock, every method except the exempt set waits for the start that unlock began, for up to `START_GATE_WAIT_MS = 60_000`.
  - Only methods she already has wait; methods registered during `start()` answer "Method not found" until it finishes (ruling: a thrown handler error replies -32000 and a missing handler -32601, so making them wait would change replies clients may rely on).
  - If it waits that long, it fails with exactly: `She is still starting, so "<method>" did not run. Try again in a moment.`
  - If that start failed, every such call fails with exactly: `Her start did not finish (<the start's error message>), so "<method>" did not run. Restart her to try again.` That continues until a later start succeeds.
- **The exempt set** is ping, health and shutdown, exported once from the helper module as `START_GATE_EXEMPT_METHODS`. runtime's `LOCKED_ALLOWED_METHODS` becomes that import. `auth.unlockStatus` and `auth.unlockWithPassphrase` are answered by the IPC server before any handler (ipcServer.ts ~1182-1240), so they are exempt by construction. A test pins all five.
- **runtime.ts stays at most 5,500 lines** (tests/noUnreferencedModules.test.ts, `RUNTIME_MAX_LOC`; next is near it once C1 lands). The gate's logic lives in `src/daemon/startGate.ts`. runtime.ts gets only the wiring: a handful of lines.
- No change to what skill evolution does once loaded: admission, signing, rollback and pause rules are as today.
- Every run of the daemon, CLI or tests sets `ASTRA_NAVI_NO_OS_KEYRING=1`. Never call `secret-tool`.
- Prettier: never `--write` a whole existing file. Run `npx prettier <file> | diff <file> -`; every difference must be a line you wrote. ESLint must be clean on touched files. `npm run -s typecheck` must exit 0.
- Comments use the code's voice: plain sentences about her and his data, no ticket numbers.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- **A start that never finishes:** a held call fails with "still starting" after 60 s, never hangs. Test with fake timers in the unit test.
- **A normal (unlocked) boot:** the gate is never begun, so every call passes at once and nothing waits. Unit test: `pass()` before any `begin()` resolves immediately.
- **A failed start, then a good one:** the failure refuses calls; a later unlock that starts cleanly opens them. Unit test.
- **The existing in-memory controller paths** (mission handlers' fallback, tests that build a controller with no files): unchanged. One test saves on a file-less controller without `load()`.
- **A key file he can't read for permission reasons:** refused with the file named and its bytes unchanged, and the evolution panel's pause reason names it. Skipped on Windows and when running as root, since root reads a mode-000 file.

---

### Task 1: The controller loads before it saves, and refuses a key it can't read

**Files:**
- Modify `src/core/skillEvolution.ts`:
  - the constructor ~511-536;
  - `resumeAutoSynthesis` ~551;
  - `load` ~596-694;
  - `refuseIfKeyUnreadable` ~697;
  - `admit` ~738, `rollback` ~1136, `persistLedger` ~1238.
- Create `tests/skillEvolutionLoadFirst.test.ts`.
- Modify `tests/skillEvolutionRedTeam.test.ts` (~427 and ~556 build a controller with `ledgerPath` and never load it: add `await controller.load()` before use, as production does).

**Interfaces:**
- Produces:
  - `export class SkillEvolutionNotLoadedError extends Error` (name `"SkillEvolutionNotLoadedError"`, the message from Global Constraints);
  - `load(): Promise<void>`, now returning the one shared promise.

- [ ] **Step 1: Write the failing tests** in `tests/skillEvolutionLoadFirst.test.ts`. Use the sealed rig from `tests/helpers/sealedAside.ts` (`sealedRig()`) for sealed cases, and a `mkdtemp` folder for plain cases. Seed a real key with `generateSkillEvolutionKeyPair()`, written to the key file: `JSON.stringify(pair, null, 2)`, plain or with `enc.writeEncrypted(SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE, …)`. Seed a ledger `{ version: 1, autoSynthesisPaused: true, pauseReason: "his pause", generations: [], events: [] }`.
  1. `"nothing is saved before load: resume, admit and rollback refuse and both files keep their bytes"`, in sealed mode:
     - each of `resumeAutoSynthesis()`, `admit(<a minimal request, built as sealedUnparsedKeysAndLease.test.ts does>)` and `rollback("x")` throws `SkillEvolutionNotLoadedError`;
     - the key and ledger bytes equal the seeded bytes, and there is no `.unopened-` copy.
  2. `"after load, a save keeps the key she had"`: `await load()`, then `resumeAutoSynthesis()`, then wait for the write. The key file holds the seeded `keyId`, and `status().keyId` is the seeded one.
  3. `"loads at once share one read"`: `const a = c.load(); const b = c.load(); expect(a).toBe(b)`; both resolve.
  4. `"a controller with no files saves without loading"`: `new SkillEvolutionAdmissionController({ store })`, then `resumeAutoSynthesis()` does not throw.
  5. `"a key file it cannot read (EACCES) is refused, not replaced"`, plain mode:
     - skip when `process.platform === "win32"` or `process.getuid?.() === 0`;
     - chmod the seeded key file to 0o000. `load()` rejects with `SkillEvolutionKeyUnreadableError` whose message contains the key file's name. `status().pauseReason` contains the file's name. `resumeAutoSynthesis()` throws `SkillEvolutionKeyUnreadableError`;
     - chmod back to 0o600 in `finally`. The bytes are unchanged.
  6. `"a sealed key that will not decrypt is refused, not replaced"`:
     - write the sealed key file with a second `EncryptedStore` over the same folder with another `randomBytes(32)` key, then open the controller with the first store;
     - `load()` rejects with `SkillEvolutionKeyUnreadableError`, and `resumeAutoSynthesis()` throws it;
     - the sealed key file's bytes are unchanged, and no `skill-evolution-signing-key` aside copy (`.unopened-`) exists.

- [ ] **Step 2: Run them and watch 1, 3, 5 and 6 fail** (`ASTRA_NAVI_NO_OS_KEYRING=1 npx vitest run tests/skillEvolutionLoadFirst.test.ts`). 2 and 4 may pass today; say which in the report.

- [ ] **Step 3: Implement.**
  - A private loaded state and one shared load promise. `load()` (no longer `async`) returns `this.loading ??= this.loadOnce()`. The loaded state is set when `loadOnce` ends, including when it throws the key refusal. That refusal already blocks saves, and evolutionSdftHandlers' `initSkillEvolution` catches only that class.
  - Rename `refuseIfKeyUnreadable` to `refuseUnlessReady`. It first throws `SkillEvolutionNotLoadedError` when the controller has files and has not finished loading, then the key refusal. Call it at the four existing call sites.
  - In the key read's catch: anything but ENOENT sets `this.unreadableKey = new SkillEvolutionKeyUnreadableError(<sealed name or path>, err)`, with no fresh key kept as hers. Keep the existing `console.warn`.

- [ ] **Step 4: Run the new file, then `tests/skillEvolutionRedTeam.test.ts`, `tests/sealedUnparsedKeysAndLease.test.ts` and `tests/intDaemonEvoSettings.test.ts`.** All green.

- [ ] **Step 5: Lint, prettier (own lines), typecheck. Commit:** `fix(evolution): nothing of her skill evolution is saved before it is read, and a key she cannot read is refused`.

### Task 2: After an unlock, calls wait for her start

**Files:**
- Create `src/daemon/startGate.ts`, `tests/startGate.test.ts` and `tests/lockedBootStartGate.test.ts`.
- Modify `src/daemon/runtime.ts`:
  - `ensureIpcServerStarted` ~1412-1440: the handler wrapper and the `fallbackHandler`;
  - `finishBootWithUnlockedStore` ~1459;
  - a field for the gate.

**Interfaces:**
- Produces, in `src/daemon/startGate.ts`:
  - `export const START_GATE_EXEMPT_METHODS: ReadonlySet<string>` (ping, health, shutdown);
  - `export const START_GATE_WAIT_MS = 60_000`;
  - `export class StartGate`:
    - `constructor(options?: { waitMs?: number })`;
    - `begin(start: Promise<void>): void`;
    - `pass(method: string): Promise<void>`.
- `pass`:
  - resolves at once for an exempt method, before any `begin`, and after the latest begun start resolved;
  - while that start is pending, waits for it up to `waitMs`, then rejects with the "still starting" message;
  - after it rejected, rejects with the "did not finish" message, until a later `begin` whose start resolves.
- A newer `begin` replaces the older one.

- [ ] **Step 1: Write the failing unit tests** in `tests/startGate.test.ts`, using vitest fake timers for the wait:
  - `"exempt methods are ping, health and shutdown"`: `expect([...START_GATE_EXEMPT_METHODS].sort()).toEqual(["health", "ping", "shutdown"])`;
  - `"before any start, calls pass at once"`;
  - `"a call waits for the start, then runs"`: a deferred start, `pass("x")` pending, resolve, and `pass` resolves;
  - `"a start that never ends: the call fails after 60 s with the still-starting message"`: advance 60_000 ms and check the exact message with `"x"`;
  - `"a failed start refuses every call with its reason until a start succeeds"`: reject with `new Error("boom")`. `pass("x")` rejects with exactly `Her start did not finish (boom), so "x" did not run. Restart her to try again.` A new `begin` with a resolved promise makes `pass("x")` resolve;
  - `"exempt methods pass while a start is pending"`.

- [ ] **Step 2: Write the failing integration test** in `tests/lockedBootStartGate.test.ts`. Build the rig the way `tests/p0UnifiedIntegration.test.ts` ~384-445 does: a passphrase-seeded `EncryptedStore`, an `AstraDaemon` with `serveIpcWhileLocked: true` and `skipBackgroundTimers: true`, and a `DaemonIpcClient`.
  1. `"a call made while her start runs after unlock waits, and her key is kept"`:
     - Before the daemon starts, seed her sealed key with the seeder store:
       - `writeEncrypted(SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE, …)`, keeping its bytes and `keyId`;
       - a ledger that is paused.
     - Hold `SkillEvolutionAdmissionController.prototype.load` with `vi.spyOn`: the spy signals "entered", awaits a deferred, then calls the original. This delays the real load and does not replace it.
     - Client A calls `auth.unlockWithPassphrase` (not awaited), and you await "entered".
     - Client B calls `skill.evolution.resume`. It is still pending after `await new Promise((r) => setTimeout(r, 200))`.
     - While held, `ping`, `health` and `auth.unlockStatus` answer.
     - Release the deferred and await both calls.
     - The sealed key file's bytes equal the seeded bytes, and `skill.evolution.status` shows the seeded `keyId`.
  2. `"after a start that failed, calls are refused with its reason"`:
     - Seed a `config.enc` the seeder's key cannot open (`writeEncrypted` from a second `EncryptedStore` with another key, as Task 1's test 6 does). `start()` then throws "Her settings (config.enc) could not be opened…" (runtime ~2283).
     - Unlock answers `ok: false`.
     - A following `CUSTOM_BRAIN_RPC_METHODS.list` call rejects with a message containing `Her start did not finish (`.

- [ ] **Step 3: Run both and watch them fail.** Unit: the module is missing. Integration: case 1's resume runs early, or the key bytes change; case 2's call is served. Record which.

- [ ] **Step 4: Implement** `startGate.ts`.
  - Wire it in runtime. `LOCKED_ALLOWED_METHODS` becomes `START_GATE_EXEMPT_METHODS`.
  - The wrapper and `fallbackHandler` await `this.startGate.pass(method)` after today's lock check.
  - In `finishBootWithUnlockedStore`, when it starts, run `const run = this.start(); this.startGate.begin(run); await run;`.
  - Keep runtime's added lines to the wiring.

- [ ] **Step 5: Run the two new files, `tests/p0UnifiedIntegration.test.ts`, `tests/desktopDaemonAttach.test.ts` and `tests/noUnreferencedModules.test.ts`.** All green, and `wc -l src/daemon/runtime.ts` ≤ 5500.

- [ ] **Step 6: Lint, prettier (own lines), typecheck. Commit:** `fix(daemon): after an unlock, calls wait for her start instead of reaching half-started stores`.

### Task 3: Docs and the whole suite

- [ ] Add a line under `[Unreleased]` → `### Fixed` in `CHANGELOG.md`, in the house voice: her skill-evolution key and ledger are never saved before they are read; a key she can't read is refused, not replaced; after an unlock, calls wait for her start, and a start that failed refuses them.
- [ ] Refresh the README unit-file count: `node scripts/check-doc-counts.mjs --write`.
- [ ] Full suite with `ASTRA_NAVI_NO_OS_KEYRING=1 npm test`. All green; name any failure in the report, with a control run on main for anything that looks unrelated.
- [ ] Commit only if files changed: `docs: changelog and counts for loading her skill evolution first`.

**PR body** (5f0faf's condition): say plainly that this is a persistence hardening fix in the swarm's evolution area, with no change to what skill evolution does once loaded.
