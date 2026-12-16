import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  START_GATE_EXEMPT_METHODS,
  START_GATE_WAIT_MS,
  StartGate,
} from "../src/daemon/startGate.ts";

function deferred(): { promise: Promise<void>; resolve(): void; reject(error: unknown): void } {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Whether a promise has settled yet, without waiting for it. */
async function settledState(promise: Promise<unknown>): Promise<"pending" | "done" | "failed"> {
  let state: "pending" | "done" | "failed" = "pending";
  promise.then(
    () => (state = "done"),
    () => (state = "failed"),
  );
  await Promise.resolve();
  await Promise.resolve();
  return state;
}

describe("the gate in front of her calls while she starts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("exempt methods are ping, health and shutdown", () => {
    expect([...START_GATE_EXEMPT_METHODS].sort()).toEqual(["health", "ping", "shutdown"]);
  });

  it("before any start, calls pass at once", async () => {
    const gate = new StartGate();
    await expect(gate.pass("x")).resolves.toBeUndefined();
  });

  it("a call waits for the start, then runs", async () => {
    const gate = new StartGate();
    const start = deferred();
    gate.begin(start.promise);
    const call = gate.pass("x");
    expect(await settledState(call)).toBe("pending");
    start.resolve();
    await expect(call).resolves.toBeUndefined();
    await expect(gate.pass("x")).resolves.toBeUndefined();
  });

  it("a start that never ends: the call fails after 60 s with the still-starting message", async () => {
    const gate = new StartGate();
    gate.begin(deferred().promise);
    const call = gate.pass("x");
    const caught = call.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(START_GATE_WAIT_MS);
    const error = await caught;
    expect(START_GATE_WAIT_MS).toBe(60_000);
    expect((error as Error).message).toBe(
      'She is still starting, so "x" did not run. Try again in a moment.',
    );
  });

  it("a failed start refuses every call with its reason until a start succeeds", async () => {
    const gate = new StartGate();
    const start = deferred();
    gate.begin(start.promise);
    const call = gate.pass("x");
    const caught = call.catch((error: unknown) => error);
    start.reject(new Error("boom"));
    const message = `Her start did not finish (boom), so "x" did not run. Unlock her again, or restart her.`;
    expect(((await caught) as Error).message).toBe(message);
    await expect(gate.pass("x")).rejects.toThrow(message);
    gate.begin(Promise.resolve());
    await expect(gate.pass("x")).resolves.toBeUndefined();
  });

  it("exempt methods pass while a start is pending", async () => {
    const gate = new StartGate();
    gate.begin(deferred().promise);
    for (const method of START_GATE_EXEMPT_METHODS) {
      await expect(gate.pass(method)).resolves.toBeUndefined();
    }
  });
});
