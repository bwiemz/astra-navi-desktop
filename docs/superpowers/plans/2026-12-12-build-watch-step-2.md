# Build Watch Step 2 (the deadline and the phone) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A build watch can be given an end ("until 6", "for the next hour", "before my 3 o'clock"). Near that end, failures are told sooner and break through game, do-not-disturb and deep focus. When you are away from the desk, a standing failure reaches your phone, and the phone can answer the watch's decision card.

**Architecture:** A new pure parser turns `until` into a deadline. The ledger, the supervisor, the service and the `watch_build` tool carry that deadline. The pure policy replaces its yes/no "interruptible" input with a four-way `TellMoment` and a "phone reachable" flag. It shrinks the grace with the time left, emits break-through tells inside the last 15 minutes, and emits a new `phone` effect while you are away. The supervisor turns effects into a raise, an overlay notice (in a game) or a Reach alert. The daemon handler computes the moment and supplies the phone and notice hooks. `runtime.ts` gains one line.

**Tech Stack:** TypeScript (strict, `erasableSyntaxOnly`: no parameter properties), Node 24, Vitest, zod.

**Spec:** `docs/superpowers/specs/2026-12-11-build-watch-design.md` (Goals › Step 2; sections 5, 6 and 7). The owner decisions there bind this plan. Step 1's plan, `docs/superpowers/plans/2026-12-11-build-watch-step-1.md`, shows the conventions.

## Global Constraints

- Lands on `next` (main is in the 1.0.0-beta.1 feature freeze).
- `src/daemon/runtime.ts` must stay at or under `RUNTIME_MAX_LOC = 5_500`, counted as `split("\n").length` (`tests/noUnreferencedModules.test.ts`). It is at about 5,492 today, and this plan adds exactly one line (Task 4).
- New daemon logic lives in `src/daemon/handlers/buildWatchHandlers.ts`, not in `runtime.ts`.
- Every new `src/` module must be reachable from a production entry point in the same change. No new value-import cycle between `core/` and `daemon/`.
- Tests reach loopback only and use temp data dirs. They never touch the real data dir or keyring.
- Local only: no network calls. The phone path is the existing LAN Station (`reach.recordAlert`).
- Project paths and branch names are never stored in plain text (the ledger is already sealed; keep it that way).
- Owner decision (spec): in a game, on do-not-disturb or in deep focus a standing failure waits until you're free. The exception is the last 15 minutes before a deadline you gave: an overlay notice in a game, not voice; spoken otherwise.
- Grace (spec): `min(3 min, 10% of the time left)`, and zero in the last 15 minutes before a deadline.
- Prettier (width 100) on the lines you write. Don't reformat whole files that were already unformatted on `next`.
- The brain-facing user is "Captain" in tool descriptions. No personal names in code, tests or commits.

## Decisions this plan makes (flagged for the owner's review)

1. **A phone alert counts as the tell.** When a standing failure is sent to the phone, it is recorded as told. On your return she does not interrupt again; the failure is a digest line ("…; I sent it to your phone"), and the inbox card waits for an answer. "Green again" and the end line are not sent to the phone. They wait for your return as in step 1.
2. **A bare hour means the next one on a 12-hour clock.** "Until 6" at 15:00 is 18:00; at 19:00 it is 06:00 tomorrow. The confirmation always names the exact time and says "tomorrow" when the date differs, so a misreading is visible and can be corrected.
3. **Deadline range: 2 minutes to 24 hours.** Outside it she refuses and records nothing.
4. **Do-not-disturb while away sends nothing to the phone.** It counts as busy, so only the deadline break-through applies.
5. **Inside the deadline window** the 30-minute gap between failure tells becomes 5 minutes. Without that, a different error on every run would interrupt on every run.
6. **The decision card's prompt is made answerable on the phone.** If the failure text would make the Station treat the card as PC-only (the words "key", "secrets", "signing" and so on, from `isPcOnlyApprovalCard`), the prompt becomes a fixed sentence and the error stays in the item summary.

## Review Focus

1. **The daemon restarts after a deadline passed.** The watch ends at once and its end line is held in the digest, never spoken. Test: Task 2, step 1 (`ends a watch whose deadline passed while the daemon was down, in the digest`).
2. **Re-watching a project with a new `until`, or with none.** The deadline and `endsAt` are replaced or cleared, never left stale. Test: Task 2, step 1 (`replaces or clears the deadline when the same project is watched again`).
3. **A different error on every run inside the window.** At most one break-through per 5 minutes. Test: Task 3, step 1 (`in the window, a new error after a break-through waits 5 minutes`).
4. **The Station stops, or no phone is paired, mid-watch.** The failure waits for your return as in step 1 and is never lost. Test: Task 5, step 1 (`with no reachable phone, a failure while away waits for your return`).
5. **"Until 6" said at 17:59, or "until 6" with the hour already past.** The first is refused as too soon. The second is read as 06:00 tomorrow and confirmed with that exact time. Test: Task 1, step 1.

---

### Task 1: Parse `until` into a deadline

**Files:**

- Create: `src/core/watchDeadline.ts`
- Test: `tests/watchDeadline.test.ts`

**Interfaces:**

- Consumes: `settleWhen(when: WhenInput & { daily?: boolean }, now: Date): Settled` and `type Settled = { due: Date } | { problem: string }` from `src/core/reminders.ts`.
- Produces:
  - `export type WatchDeadline = { ok: true; at: Date } | { ok: false; reason: "unclear" | "too_soon" | "too_far"; message: string };`
  - `export function parseWatchUntil(until: string, now: Date): WatchDeadline;`
  - `export const MIN_WATCH_DEADLINE_MS = 2 * 60_000;` and `export const MAX_WATCH_DEADLINE_MS = 24 * 3_600_000;`
  - `export function deadlineWords(at: Date, now: Date): string;`, e.g. `"until 18:00"` or `"until 06:00 tomorrow"`. It uses the supervisor's en-GB `clockTime` style (24-hour `HH:MM`).

- [ ] **Step 1: Write the failing tests.** Use local-time fixtures built with `new Date(2026, 11, 12, H, M)`, so the tests hold in any time zone. Each row is `parseWatchUntil(input, now)` against the expected local `HH:MM` and day offset, or the expected `reason`:

```ts
const at = (h: number, m = 0, day = 12) => new Date(2026, 11, day, h, m);
it.each([
  ["18:00", at(15), at(18)],
  ["6", at(15), at(18)], // the next 6 o'clock on a 12-hour clock
  ["until 6", at(19), at(6, 0, 13)], // past 18:00, so 06:00 tomorrow
  ["6pm", at(9), at(18)],
  ["until 6:30 pm", at(9), at(18, 30)],
  ["before my 3 o'clock", at(9), at(15)],
  ["3 o'clock", at(16), at(3, 0, 13)],
  ["by noon", at(9), at(12)],
  ["for the next hour", at(9), at(10)],
  ["for an hour", at(9), at(10)],
  ["for 2 hours", at(9), at(11)],
  ["for 90 minutes", at(9), at(10, 30)],
  ["in 45 minutes", at(9), at(9, 45)],
  ["tomorrow at 9", at(20), at(9, 0, 13)],
])("reads %j said at %s", (input, now, due) => {
  expect(parseWatchUntil(input, now)).toEqual({ ok: true, at: due });
});
it("refuses a deadline under 2 minutes away", () => {
  expect(parseWatchUntil("18:00", at(17, 59))).toMatchObject({ ok: false, reason: "too_soon" });
});
it("refuses a deadline more than 24 hours away", () => {
  expect(parseWatchUntil("for 30 hours", at(9))).toMatchObject({ ok: false, reason: "too_far" });
});
it.each(["whenever", "", "soonish", "25:00"])("refuses %j as unclear", (input) => {
  expect(parseWatchUntil(input, at(9))).toMatchObject({ ok: false, reason: "unclear" });
});
it("never words a refusal for set_reminder", () => {
  const r = parseWatchUntil("25:00", at(9));
  expect(r.ok === false && r.message).not.toMatch(/set_reminder/);
});
it("words the deadline with tomorrow when the date differs", () => {
  expect(deadlineWords(at(6, 0, 13), at(19))).toBe("until 06:00 tomorrow");
  expect(deadlineWords(at(18), at(9))).toBe("until 18:00");
});
```

- [ ] **Step 2: Run them to make sure they fail.** Run `npx vitest run tests/watchDeadline.test.ts`. Expected: FAIL, the module is missing.
- [ ] **Step 3: Implement `parseWatchUntil` and `deadlineWords` in `src/core/watchDeadline.ts`.**
  - Lower-case and trim. Strip one leading `until|till|by|before( my)?|for( the next)?|in` phrase, and drop words after the time ("before my 3 o'clock meeting").
  - Durations ("an hour", "2 hours", "90 minutes", "the next hour") become `{ in_minutes }`.
  - Clock forms ("6", "6pm", "6:30 pm", "3 o'clock", "noon", "midnight", "18:00", "tomorrow at 9") become a local `"YYYY-MM-DD HH:MM"`. A bare hour of 1-12 without am/pm resolves to the sooner future of `h` and `h + 12` (decision 2). A 24-hour time or an am/pm time already past today moves to tomorrow.
  - Pass the result to `settleWhen` to validate it, as the spec asks. Map any `problem` to this module's own `unclear` message: "I didn't understand when to stop. Say a time like 18:00, or a length like "for an hour"."
  - Apply the range check after `settleWhen`, with messages "That's too soon for a watch." and "I can watch for up to 24 hours."
- [ ] **Step 4: Run the tests until they pass.** Run `npx vitest run tests/watchDeadline.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(build-watch): read a watch's end from "until 6", "for an hour" and the like`.

### Task 2: Carry the deadline from `watch_build` to the ledger and back

**Files:**

- Modify: `src/core/commitments.ts`: `startWatch` (lines ~183-222)
- Modify: `src/core/buildWatchSupervisor.ts`: `watch()` (~239), `startWatch` (~446-514), `describe()` (~275-284), `WatchSummary` (~112-120), `WatchStartOutcome` (~83-96)
- Modify: `src/daemon/handlers/buildWatchHandlers.ts`: `services().watch` (~175)
- Modify: `src/core/shipTools.ts`: `BuildWatchService.watch` (~58), and the `watch_build` description and handler (~310-367)
- Test: `tests/commitments.test.ts`, `tests/buildWatchSupervisor.test.ts`, `tests/buildWatchTool.test.ts`

**Interfaces:**

- Consumes: Task 1's `parseWatchUntil`, `deadlineWords` and `WatchDeadline`.
- Produces:
  - `CommitmentLedger.startWatch(input: { subject; promise: string; endsAt?: Date; deadline?: Date; policy: Record<string, unknown> })`. With `deadline`, set `endsAt = deadline` and `commitment.deadline = deadline.toISOString()`. Without one, delete `deadline`. This applies to both the new and the existing-project (`updated`) branch.
  - `BuildWatchSupervisor.watch(input: { subject: CommitmentSubject; endsAt?: Date; until?: string }): Promise<WatchStartOutcome>`. It parses `until` with the supervisor's own clock (`deps.now`).
  - `WatchStartOutcome`'s failure arm gains the reason `"deadline"`: `{ ok: false; reason: "cap" | "no_source" | "deadline"; message: string }`, where `message` is Task 1's.
  - `WatchSummary` gains `deadline?: string` (ISO).
  - `BuildWatchService.watch(subject: CommitmentSubject, until?: string): Promise<WatchStartOutcome>`.
- The promise wording:
  - with a deadline: `Watching the ${name} build${onBranch}: ${words}. I'll watch ${deadlineWords(at, now)}.`
  - without one: unchanged, `… It ends by itself at HH:MM.`
  - `describe()` says `until HH:MM` for both, adding ` (your deadline)` when a deadline was given.

- [ ] **Step 1: Write the failing tests.**
  - `tests/commitments.test.ts`:
    - `stores a given deadline as the watch's end`: `startWatch({ …, deadline })` gives `commitment.deadline === deadline.toISOString()` and `commitment.endsAt === deadline.toISOString()`.
    - `replaces or clears the deadline when the same project is watched again` (Review Focus 2): watch with deadline A, then deadline B, and expect B. Then watch with none, and expect `deadline` to be `undefined` and `endsAt` to be `now + 12 h`.
  - `tests/buildWatchSupervisor.test.ts`. Extend the harness helper `startWatching(h, subject, endsAt?)` to `startWatching(h, subject, { endsAt?, until? })`.
    - `a watch given "until 18:00" ends at 18:00 with the end line, told when free`: set `h.time.now` to 17:00 local, watch with `until: "18:00"`, advance past 18:00 and tick with the moment `"free"`. Expect one `raise` whose text matches `/stopped watching/` and the ledger `endReason` to be `"deadline"`.
    - `refuses an unclear until and records nothing`: expect `{ ok: false, reason: "deadline" }` and `h.ledger.list()` to be empty.
    - `ends a watch whose deadline passed while the daemon was down, in the digest` (Review Focus 1): watch with a deadline, stop the supervisor, move the clock past the deadline and start a new supervisor on the same ledger. Expect `holdInDigest` to be called once with text matching `/stopped watching/` and `raise` not to be called.
  - `tests/buildWatchTool.test.ts`:
    - Replace the deadline-refusal test (~623-636) with `takes "until 6" and confirms the exact time`. The reply matches `/I'll watch until (06|18):00/` and has no `/can't take a deadline/`.
    - Add `says why when until is unclear`: the reply contains "I didn't understand when to stop" and no watch is listed.
    - The `reminders` list line (~645) shows the deadline-bearing promise.
- [ ] **Step 2: Run them to make sure they fail.** Run `npx vitest run tests/commitments.test.ts tests/buildWatchSupervisor.test.ts tests/buildWatchTool.test.ts`. Expected: FAIL in the new tests only.
- [ ] **Step 3: Implement the interfaces above.**
  - The tool passes `input.until` (trimmed, if non-empty) to `buildWatch.watch(subject, until)`.
  - Drop the step 1 refusal string.
  - Change the description's "It ends by itself after 12 hours" to: "If Captain said when to stop ("until 6", "for the next hour", "before my 3 o'clock"), pass it in until; otherwise it ends by itself after 12 hours."
  - Change the `until` parameter description to: "When to stop, in Captain's words ("until 6", "for an hour"). Else empty."
  - A `deadline` failure is replied with its `message`.
- [ ] **Step 4: Run the tests until they pass.** Same command as step 2, plus `npx vitest run tests/buildWatchDaemon.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(build-watch): watch until the end Captain gives, and say so`.

### Task 3: Shrink the grace near a deadline, and break through in the last 15 minutes

**Files:**

- Modify: `src/core/buildWatchPolicy.ts`: `onResult` (~180-215), `onTick` (~318-357), constants
- Modify: `src/core/buildWatchSupervisor.ts`: deps (`interruptible` → `moment`), `isInterruptible` (~1036-1043), `tickStep` (~556-581), `applyResult`
- Modify: `src/daemon/handlers/buildWatchHandlers.ts`: `interruptible` (~80-88) → `moment`
- Test: `tests/buildWatchPolicy.test.ts`, `tests/buildWatchSupervisor.test.ts`, `tests/buildWatchDaemon.test.ts`

**Interfaces:**

- Produces, in `buildWatchPolicy.ts`:
  - `export type TellMoment = "free" | "busy" | "game" | "away";`
    - `free`: idle at the desk or talking, and not holding.
    - `busy`: do-not-disturb or deep focus, or held while away (decision 4).
    - `game`: in a game.
    - `away`: away from the desk, not holding.
  - `export const DEADLINE_WINDOW_MS = 15 * 60_000;` and `export const WINDOW_FAILURE_GAP_MS = 5 * 60_000;`
  - `export function graceFor(watch: PolicyWatch, at: number): number`:
    - no deadline: `watch.graceMs ?? GRACE_MS`;
    - `deadline - at <= DEADLINE_WINDOW_MS`: `0`;
    - otherwise: `Math.min(watch.graceMs ?? GRACE_MS, Math.floor((watch.deadline - at) / 10))`.
  - `export function inDeadlineWindow(watch: PolicyWatch, now: number): boolean`: true when `watch.deadline !== undefined && now < watch.endsAt && watch.deadline - now <= DEADLINE_WINDOW_MS`.
  - `onTick(state, watch, ctx: { now: number; moment: TellMoment; phone: boolean; sourceSeenAt: number | null })`. The `phone` field is used from Task 5; until then it is always passed `false`.
  - The `tell` effect gains `breakThrough?: true`: `{ kind: "tell"; tell: PendingTell; breakThrough?: true }`.
- Rules for a waiting `pendingTell` in `onTick`:
  - `free`: told as today. The failure gap is `WINDOW_FAILURE_GAP_MS` when `inDeadlineWindow`, otherwise `MIN_FAILURE_GAP_MS`.
  - `busy` or `game`: only a `failure` tell, only when `inDeadlineWindow`, with the same window gap. Emitted with `breakThrough: true`.
  - `away`: as `busy` until Task 5.
- In `onResult`, `hold.until = result.at + graceFor(watch, result.at)`. When that grace is 0, expire the hold in the same step (call the existing `expireHold`), so the `pendingTell` exists at once.
- Supervisor:
  - `BuildWatchSupervisorDeps.interruptible(): boolean` is replaced by `moment(): TellMoment`. It fails closed to `"busy"` on a throw, as `isInterruptible` does today.
  - `tickStep` computes the moment once and passes it to every `onTick`.
  - After `applyResult`, if that watch's policy state has a `pendingTell`, run `tickStep()` once. Then a failure in the last 15 minutes is told at once.
- Handler `moment()`:
  - no initiative: `"busy"`;
  - arbiter state `gaming`: `"game"`;
  - `initiative.holding`: `"busy"`;
  - state `away_from_desk`: `"away"`;
  - state `deep_focus`: `"busy"`;
  - otherwise (null, `idle_at_desk`, `conversational`): `"free"`.

- [ ] **Step 1: Write the failing tests.**
  - First update the existing helpers: the policy test's `tick(state, now, interruptible, watch)` maps `true` to `"free"` and `false` to `"busy"`; the supervisor harness's `attention: { interruptible }` becomes `attention: { moment }` (default `"free"`). All existing tests must still pass unchanged in meaning.
  - New policy tests, with `const DL = { ...WATCH, deadline: T0 + 60 * MIN, endsAt: T0 + 60 * MIN }`:
    - `grace is 3 minutes with no deadline`: `graceFor(WATCH, T0)` is `GRACE_MS`.
    - `grace is a tenth of the time left when that is under 3 minutes`: `graceFor({ ...DL, deadline: T0 + 20 * MIN }, T0)` is `2 * MIN`.
    - `grace is zero in the last 15 minutes`: `graceFor(DL, T0 + 46 * MIN)` is `0`.
    - `a failure in the window is pending at once`: `onResult` at `T0 + 50 * MIN` has `state.pendingTell?.reason === "failure"` in the same step.
    - `in a game, a failure waits, unless it is in the window`: at `T0 + 10 * MIN` with moment `"game"` there is no tell; at `T0 + 50 * MIN` there is one tell with `breakThrough: true`.
    - `on do-not-disturb, green-again and the end line never break through`: in the window with moment `"busy"`, a `green_again` pending tell stays pending.
    - `in the window, a new error after a break-through waits 5 minutes` (Review Focus 3): told failure A at `T0 + 46 * MIN`, then a different failure B at `T0 + 48 * MIN` is not told until `T0 + 51 * MIN`.
  - Supervisor test `a failure 10 minutes before the deadline is told without waiting for the next tick`: `tickMs` stays 60 s, the moment is `"free"`, and one `raise` follows `h.deliver(…)` with no `h.sup.tick()` call.
  - Daemon test (`tests/buildWatchDaemon.test.ts`) `the handler's moment follows the arbiter`: drive the arbiter state the way that test file already does. Expect `gaming` to give `"game"`, `away_from_desk` `"away"`, `deep_focus` `"busy"` and `idle_at_desk` `"free"`, through `buildWatch.supervisor()` behaviour (a break-through raised or not).
- [ ] **Step 2: Run them to make sure they fail.** Run `npx vitest run tests/buildWatchPolicy.test.ts tests/buildWatchSupervisor.test.ts tests/buildWatchDaemon.test.ts`. Expected: FAIL in the new tests only.
- [ ] **Step 3: Implement the interfaces and rules above.**
- [ ] **Step 4: Run the tests until they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(build-watch): tell sooner as the deadline nears, and break through in its last 15 minutes`.

### Task 4: In a game, a break-through is an overlay notice, not voice

**Files:**

- Modify: `src/core/buildWatchSupervisor.ts`: deps, `apply()` (the `tell` case, ~649), `tell()` (~671-687)
- Modify: `src/daemon/handlers/buildWatchHandlers.ts`: `BuildWatchHandlerDeps`, supervisor construction
- Modify: `src/daemon/runtime.ts`: one line in the deps block (~912-921)
- Test: `tests/buildWatchSupervisor.test.ts`

**Interfaces:**

- Consumes: Task 3's `tell` effect with `breakThrough` and `TellMoment`.
- Produces:
  - `BuildWatchSupervisorDeps.showNotice?: (text: string) => void`.
  - `BuildWatchHandlerDeps.showNotice?: (text: string) => void`.
  - In `runtime.ts`, add `showNotice: (text) => this.showNotice(text),` to the `createBuildWatchHandlers({...})` block (one line; `showNotice` is the daemon's private method at ~4689).
- Rule: a `tell` effect with `breakThrough` while the moment is `"game"` calls `deps.showNotice(tell.plain ?? tell.text)` instead of `deps.raise`. Its inbox decision card is set as for any failure tell. Without `showNotice`, it falls back to `raise`. Every other tell is unchanged.

- [ ] **Step 1: Write the failing test.** In `tests/buildWatchSupervisor.test.ts`, `in a game, a failure in the last 15 minutes is an overlay notice, not voice`:
  - add `showNotice: vi.fn()` through the harness `deps` override, with the moment `"game"`;
  - a failure at deadline − 10 min;
  - expect `showNotice` to be called once with text matching the project name and `/failed/`;
  - expect `raise` not to be called;
  - expect `setNextDecision` to be called once.
- [ ] **Step 2: Run it to make sure it fails.** Run `npx vitest run tests/buildWatchSupervisor.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the interfaces and rule above.**
- [ ] **Step 4: Run the tests until they pass.** Run `npx vitest run tests/buildWatchSupervisor.test.ts tests/noUnreferencedModules.test.ts tests/buildWatchDaemon.test.ts`. Expected: PASS, with `runtime.ts` under the cap.
- [ ] **Step 5: Commit** with `feat(build-watch): show a deadline break-through in a game as a notice, not speech`.

### Task 5: A standing failure reaches the phone while you are away

**Files:**

- Modify: `src/core/buildWatchPolicy.ts`: `PolicyEffect` (add `phone`), `onTick`
- Modify: `src/core/buildWatchSupervisor.ts`: deps (`phone`), `tickStep`, `apply()`
- Modify: `src/daemon/handlers/buildWatchHandlers.ts`: the `phone` dep, from `deps.getReach()`
- Test: `tests/buildWatchPolicy.test.ts`, `tests/buildWatchSupervisor.test.ts`, `tests/buildWatchDaemon.test.ts`

**Interfaces:**

- Consumes: Task 3's `TellMoment` and the `onTick` ctx `phone` flag.
- Produces:
  - Policy: `PolicyEffect` gains `{ kind: "phone"; tell: PendingTell }`. With moment `"away"` and `ctx.phone`, a waiting `failure` tell (gap rules as in Task 3) is removed. A `phone` effect is emitted, and `told` and `lastFailureTellAt` are set exactly as for a spoken failure tell (decision 1). Other tell reasons wait. With moment `"away"` and no phone, everything waits as in step 1.
  - Supervisor: `BuildWatchSupervisorDeps.phone?: { reachable(): boolean; alert(alert: { title: string; body: string }): void }`. `tickStep` passes `phone: deps.phone?.reachable() ?? false`.
  - On a `phone` effect, the supervisor:
    - calls `deps.phone.alert({ title: \`The ${projectName} build failed\`, body: plain text, at most 500 chars })`;
    - calls `deps.holdInDigest` with the tell's text plus ` I sent it to your phone.` and the tell's `buildLineage`;
    - sets the inbox decision card as for a failure tell.
  - Handler:
    - `phone.reachable()` is `reach?.station?.running === true && (reach.station.devices().length ?? 0) > 0`.
    - `phone.alert(a)` is `reach?.recordAlert({ ...a, kind: "order" })`.
    - Both read `deps.getReach()` lazily, because Reach is created after the build watch starts.

- [ ] **Step 1: Write the failing tests.**
  - Policy:
    - `away with a reachable phone, a standing failure is sent to the phone once`: after the hold expires, `onTick` with moment `"away"` and phone `true` emits one `phone` effect. A second tick emits nothing, and `state.told` is set.
    - `away with a reachable phone, green-again waits for your return`.
  - Supervisor:
    - `sends a standing failure to the phone while you are away, and puts it in the digest`: `phone: { reachable: () => true, alert: vi.fn() }` and moment `"away"`. Expect `alert` to be called once with a title matching `/build failed/`; `holdInDigest` with text matching `/sent it to your phone/`; `raise` not called; `setNextDecision` called once. After the moment becomes `"free"` and a tick runs, `raise` is still not called.
    - `with no reachable phone, a failure while away waits for your return` (Review Focus 4): `reachable` returns false, there is no `alert`, and the moment `"free"` later gives one `raise`.
  - Daemon (`tests/buildWatchDaemon.test.ts`): `a standing failure while away is recorded as a Station alert`. With the daemon's Reach and a stand-in station reporting `running: true` and one device (spy on `reach.recordAlert` or read `reach.alertsSince()`), and the arbiter away, expect one alert of kind `"order"` whose title names the project.
- [ ] **Step 2: Run them to make sure they fail.** Run `npx vitest run tests/buildWatchPolicy.test.ts tests/buildWatchSupervisor.test.ts tests/buildWatchDaemon.test.ts`. Expected: FAIL in the new tests only.
- [ ] **Step 3: Implement the interfaces above.**
- [ ] **Step 4: Run the tests until they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(build-watch): send a standing failure to the phone when Captain is away`.

### Task 6: The phone can answer the watch's card

**Files:**

- Modify: `src/core/buildWatchSupervisor.ts`: `syncInbox` (~699-725), deps
- Modify: `src/daemon/handlers/buildWatchHandlers.ts`: supply the `phoneCanAnswer` dep using `isPcOnlyApprovalCard` from `src/core/station.ts`
- Test: `tests/buildWatchSupervisor.test.ts`, and a new `tests/buildWatchPhoneAnswer.test.ts` (one new file, so README counts change in Task 7)

**Interfaces:**

- Produces: `BuildWatchSupervisorDeps.phoneCanAnswer?: (prompt: string) => boolean`. The handler gives `(prompt) => !isPcOnlyApprovalCard({ reason: prompt, title: prompt })`, the same check the Station applies to an inbox decision. Check that `station.ts` builds the card from `decision.prompt` at ~3408-3419 before relying on it.
- Rule in `syncInbox`: if `phoneCanAnswer` exists and returns false for the failure text, the card's prompt is `The ${projectName} build is failing. The error is in the watch's details.` and the failure text goes in the item `summary`. Otherwise the prompt is unchanged.

- [ ] **Step 1: Write the failing tests.**
  - Supervisor: `a failure whose text the Station keeps to the PC still gets a card the phone can answer`. A failure whose first error mentions "signing key", plus `phoneCanAnswer: (p) => !/key/i.test(p)`. Expect the `setNextDecision` prompt to match `/is failing/` and contain no "key"; expect the `upsertTask` summary to contain the error.
  - `tests/buildWatchPhoneAnswer.test.ts`: `Stop on the phone ends the watch`. Copy the real-station harness from `tests/handoffContinuity.test.ts` (`httpsCall(port, "POST", "/api/mission/inbox/act", …)` with a signed-in device and fresh auth). Make a watch fail until its card exists, as `failAndTell` in `tests/buildWatchDaemon.test.ts` does. Then post `{ action: "decide", taskId: "watch:<id>", decisionId, allow: false, option: "Stop" }`. Expect HTTP 200, the ledger watch `ended` with `endReason: "cancelled"`, and the card cleared. A second test, `Got it on the phone keeps watching`, posts `allow: true, option: "Got it"` and expects the watch still active.
- [ ] **Step 2: Run them to make sure they fail.** Run `npx vitest run tests/buildWatchSupervisor.test.ts tests/buildWatchPhoneAnswer.test.ts`. Expected: the supervisor test FAILS. The phone tests may already pass: the path is wired (`runtime.ts` `onDecisionResolved` → `handleInboxDecision`). If they do, keep them as the proof the spec asked for and note it in the commit.
- [ ] **Step 3: Implement the rule above.**
- [ ] **Step 4: Run the tests until they pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit** with `feat(build-watch): keep the watch's card answerable on the phone`.

### Task 7: Docs, counts and the whole suite

**Files:**

- Modify: `docs/superpowers/specs/2026-12-11-build-watch-design.md`: section 7's line-budget note (`onDecisionResolved` is wired; about 8 spare lines, not 40), and a short "Step 2 as built" list naming decisions 1-6 above.
- Modify: `CHANGELOG.md` `[Unreleased]` › Added: one entry for watch deadlines and the phone.
- Modify: `README.md`: generated counts only (`node scripts/check-doc-counts.mjs --write`).

- [ ] **Step 1: Update the spec, CHANGELOG and README counts** as listed.
- [ ] **Step 2: Run everything.**
  - `npm run typecheck`, `npm run lint` and `node scripts/check-doc-counts.mjs`: all exit 0.
  - `npx vitest run` (unit) and `npx vitest run --config vitest.e2e.config.ts`: all pass, with `tests/noUnreferencedModules.test.ts` green (the `runtime.ts` cap and reachability).
- [ ] **Step 3: Commit** with `docs(build-watch): step 2 as built`.
