import { expect } from "vitest";

/**
 * Separates strict wall-clock performance budgets from shared CI load backstops.
 *
 * - In the dedicated single-worker `perf-budgets` CI job (`ASTRA_STRICT_PERF_BUDGETS=1`),
 *   assertions enforce the exact millisecond budget (`strictMaxMs`).
 * - In parallel sharded unit test runs, assertions enforce a generous backstop
 *   (`Math.max(strictMaxMs * 10, 5_000)`) so catastrophic O(N^2)/ReDoS regressions still
 *   fail while transient runner CPU spikes never turn unit CI red.
 */
export const STRICT_PERF_BUDGETS = process.env["ASTRA_STRICT_PERF_BUDGETS"] === "1";

export function perfBudgetCeilingMs(strictMaxMs: number): number {
  return STRICT_PERF_BUDGETS ? strictMaxMs : Math.max(strictMaxMs * 10, 5_000);
}

export function expectWithinPerfBudget(
  actualMs: number,
  strictMaxMs: number,
  label?: string,
): void {
  expect(actualMs, label).toBeLessThan(perfBudgetCeilingMs(strictMaxMs));
}

export function expectWithinPerfBudgetOrEqual(
  actualMs: number,
  strictMaxMs: number,
  label?: string,
): void {
  expect(actualMs, label).toBeLessThanOrEqual(perfBudgetCeilingMs(strictMaxMs));
}
