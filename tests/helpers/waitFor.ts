import { vi } from "vitest";

/**
 * Shared polling wait helper with generous cross-platform defaults so busy CI/Windows
 * runners never fail prematurely on Vitest's 1,000 ms default `vi.waitFor` limit.
 *
 * `tests/setup.ts` also calls `installDefaultWaitForTimeout()` so existing bare
 * `vi.waitFor(cb)` calls across the suite automatically inherit these defaults while
 * preserving any explicit `{ timeout }` passed by a caller.
 */

export const DEFAULT_WAIT_FOR_TIMEOUT_MS = 5_000;
export const WINDOWS_WAIT_FOR_TIMEOUT_MS = 15_000;
export const DEFAULT_WAIT_FOR_INTERVAL_MS = 50;

export interface WaitForOptions {
  timeout?: number;
  interval?: number;
}

const WRAPPED_SYMBOL = Symbol.for("astra-navi.waitFor.defaultTimeoutInstalled");

type RawWaitForFn = typeof vi.waitFor;
let rawWaitForRef: RawWaitForFn = vi.waitFor.bind(vi);

/** Returns the effective `waitFor` timeout on `platform` (at least 15 s on Windows). */
export function waitForTimeoutOn(platform: NodeJS.Platform, requestedMs?: number): number {
  const floor =
    platform === "win32" ? WINDOWS_WAIT_FOR_TIMEOUT_MS : DEFAULT_WAIT_FOR_TIMEOUT_MS;
  if (requestedMs === undefined) return floor;
  return platform === "win32" ? Math.max(requestedMs, WINDOWS_WAIT_FOR_TIMEOUT_MS) : requestedMs;
}

/**
 * Polls `callback` until it stops throwing, using a shared Windows-safe timeout floor
 * (5 s on Linux/macOS, 15 s on Windows) unless a larger timeout is supplied.
 */
export function waitFor<T>(
  callback: () => T | Promise<T>,
  options?: number | WaitForOptions,
): Promise<T> {
  const requestedTimeout = typeof options === "number" ? options : options?.timeout;
  const interval =
    typeof options === "object" && options.interval !== undefined
      ? options.interval
      : DEFAULT_WAIT_FOR_INTERVAL_MS;
  return rawWaitForRef(callback, {
    timeout: waitForTimeoutOn(process.platform, requestedTimeout),
    interval,
  });
}

/**
 * Upgrades bare `vi.waitFor(cb)` calls (where no explicit `timeout` was given) to use
 * `waitForTimeoutOn(process.platform)` instead of Vitest's 1,000 ms default.
 * Explicit `vi.waitFor(cb, timeout)` or `{ timeout }` arguments are forwarded untouched
 * so tests verifying short-timeout behavior continue to work verbatim.
 */
export function installDefaultWaitForTimeout(
  target: { waitFor: RawWaitForFn } = vi,
  platform: NodeJS.Platform = process.platform,
): void {
  const current = target.waitFor as RawWaitForFn & { [WRAPPED_SYMBOL]?: boolean };
  if (current[WRAPPED_SYMBOL]) return;
  const original = current.bind(target);
  if (target === vi) {
    rawWaitForRef = original;
  }
  const wrapped = ((
    callback: Parameters<RawWaitForFn>[0],
    options?: Parameters<RawWaitForFn>[1],
  ) => {
    if (options === undefined) {
      return original(callback, {
        timeout: waitForTimeoutOn(platform),
        interval: DEFAULT_WAIT_FOR_INTERVAL_MS,
      });
    }
    if (typeof options === "object" && options !== null && options.timeout === undefined) {
      return original(callback, {
        ...options,
        timeout: waitForTimeoutOn(platform),
      });
    }
    return original(callback, options);
  }) as RawWaitForFn & { [WRAPPED_SYMBOL]?: boolean };
  wrapped[WRAPPED_SYMBOL] = true;
  target.waitFor = wrapped;
}
