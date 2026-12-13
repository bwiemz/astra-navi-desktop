/**
 * Per-test and per-hook time limits that never cut Windows' 60 s.
 *
 * Starting a process costs several times as much on Windows as on Linux, so both Vitest configs
 * give every Windows test and hook 60 s (`WINDOWS_LIMIT_FLOOR_MS`). A test's own limit replaces
 * the config's, so a bare `}, 20_000);` written to give a slow test more than Linux's 5 s default
 * also *lowers* Windows from 60 s to 20 s. Two Windows runs failed that way when the whole runner
 * stalled (webcamStagePresence, p3ControlsIslandPolish).
 *
 * - `testLimit(ms)`: `ms` on Linux and macOS, at least 60 s on Windows. Use it for every limit
 *   below 60 s.
 * - `exactLimit(ms)`: `ms` everywhere. Only for a short limit that is itself a speed check, with a
 *   one-line comment at the test saying why.
 *
 * `tests/testLimitGuard.test.ts` fails on any other limit below 60 s (group decision G10,
 * 2026-12-13).
 *
 * Layout: Prettier keeps `it("…", async () => {` on one line, with `}, 30_000);` at the end, only
 * when that last argument is a plain number. With `testLimit(30_000)` there it would split the call
 * and re-indent the whole body. The sweep that brought this in (110 limits in 61 files) left each
 * test's layout as it was, so `prettier --check` reports 82 of those calls, in 47 files. That is
 * expected. Never `prettier --write` those files, which re-indents every swept test: format only
 * your own hunks, as the house rule already says.
 */

/** What both configs give a Windows test or hook; the least a limit may be there. */
export const WINDOWS_LIMIT_FLOOR_MS = 60_000;

/** The limit `testLimit(ms)` gives on `platform`. */
export function limitOn(platform: NodeJS.Platform, ms: number): number {
  return platform === "win32" ? Math.max(ms, WINDOWS_LIMIT_FLOOR_MS) : ms;
}

/** A test or hook limit of `ms`, but never below Windows' 60 s there. */
export function testLimit(ms: number): number {
  return limitOn(process.platform, ms);
}

/** A limit of exactly `ms` on every platform: for a limit that is itself a speed check. */
export function exactLimit(ms: number): number {
  return ms;
}
