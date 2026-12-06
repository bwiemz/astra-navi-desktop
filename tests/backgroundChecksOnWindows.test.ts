import type * as ChildProcess from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Her background checks on Windows, as a Windows PC's traced run showed them. The battery's
 * PowerShell took seconds on a busy machine and went on after she had stopped: it ends when her
 * stop begins (`signal`). And Linux's desktop tools (`ps --sort`, gdbus, xprintidle) were started
 * there by bare name every tick, where Windows looks in the current folder first: they are not
 * started on Windows at all.
 */

interface Started {
  file: string;
  args: readonly string[];
  signal: AbortSignal | undefined;
}

const spawned = vi.hoisted(() => ({ calls: [] as Started[] }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  // A command that takes its time, as Win32_Battery's query did, unless its signal ends it.
  const execFile = (
    file: string,
    args: readonly string[],
    options: { signal?: AbortSignal } | undefined,
    callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void,
  ): void => {
    spawned.calls.push({ file, args, signal: options?.signal });
    const timer = setTimeout(() => callback(null, { stdout: "1", stderr: "" }), 10_000);
    options?.signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      callback(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
    });
  };
  return { ...actual, execFile };
});

const { isOnAcPower } = await import("../src/core/dreamingProbe.ts");
const { desktopIdle, sessionIdleMs } = await import("../src/core/idleCheck.ts");
const { readShipStatus } = await import("../src/core/status.ts");

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

afterEach(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
  spawned.calls.length = 0;
});

describe("her background checks on Windows", () => {
  it("end the battery's PowerShell when her stop begins, and take her to be on AC", async () => {
    const stop = new AbortController();
    const started = performance.now();
    const answer = isOnAcPower({
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      signal: stop.signal,
    });
    await vi.waitFor(() => expect(spawned.calls).toHaveLength(1));
    stop.abort();

    expect(await answer).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(spawned.calls[0]?.file).toMatch(/powershell\.exe$/i);
    expect(spawned.calls[0]?.signal).toBe(stop.signal);
  });

  it("never start Linux's desktop tools by their bare names", async () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });

    expect(await desktopIdle()).toEqual({ idleMs: null, signal: "none" });
    expect(await sessionIdleMs()).toBeNull();
    expect((await readShipStatus()).busiest).toEqual([]);

    const bare = spawned.calls.map((call) => call.file).filter((file) => !/[\\/]/.test(file));
    expect(bare).toEqual([]);
  });
});
