/**
 * DIAGNOSTIC ONLY (throwaway branch, never merged): timings of the Windows pipe-owner check and
 * the IPC connect path, to find why a fresh PowerShell sometimes gives no answer in 20 s on CI.
 *
 * Records nothing unless ASTRA_PIPE_DIAG_DIR is set when this module loads. Events are kept in
 * memory and written once per test file (tests/setup.ts calls `flushPipeDiag`), so the logging
 * itself adds no disk work while a test runs.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const diagDir = process.env["ASTRA_PIPE_DIAG_DIR"];
const lines: string[] = [];
let eventsThisTest = 0;

interface DiagGlobals {
  __pipeDiagTest?: string;
  __pipeDiagFile?: string;
}

/** Milliseconds since the epoch, to a tenth. */
export function diagNow(): number {
  return Math.round((performance.timeOrigin + performance.now()) * 10) / 10;
}

export function pipeDiagEnabled(): boolean {
  return typeof diagDir === "string" && diagDir.length > 0;
}

export function pipeDiag(event: string, data: Record<string, unknown> = {}): void {
  if (!pipeDiagEnabled()) return;
  const g = globalThis as DiagGlobals;
  eventsThisTest += 1;
  lines.push(
    JSON.stringify({
      t: diagNow(),
      pid: process.pid,
      file: g.__pipeDiagFile ?? "",
      test: g.__pipeDiagTest ?? "",
      event,
      ...data,
    }),
  );
}

/** How many events were recorded since the last call, which resets the count. */
export function takePipeDiagCount(): number {
  const n = eventsThisTest;
  eventsThisTest = 0;
  return n;
}

export function flushPipeDiag(): void {
  if (!pipeDiagEnabled() || lines.length === 0) return;
  try {
    mkdirSync(diagDir as string, { recursive: true });
    appendFileSync(join(diagDir as string, `${process.pid}.jsonl`), `${lines.splice(0).join("\n")}\n`);
  } catch {
    // Diagnostics never fail a test.
  }
}
