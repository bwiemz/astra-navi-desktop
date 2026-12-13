/**
 * The desktop's wiring of the voice side's hold calls (phase 8B-1): her own brain when it runs
 * here, else her daemon when attached to one. A stop is told to the window; a failure to reach
 * the daemon is logged, not lost.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVoiceHoldDeps, type VoiceHoldWiring } from "../src/main/voiceHoldWiring.ts";
import type { HoldForWordsResult } from "../src/shared/ipc.ts";

type WiredBrain = NonNullable<ReturnType<VoiceHoldWiring["brain"]>>;
type WiredDaemon = NonNullable<ReturnType<VoiceHoldWiring["attached"]>>;

afterEach(() => {
  vi.restoreAllMocks();
});

/** Her brain here, answering every hold ask with `result`. */
function brainHere(result: HoldForWordsResult) {
  return {
    holdForWords: vi.fn<WiredBrain["holdForWords"]>(() => result),
    releaseHold: vi.fn<WiredBrain["releaseHold"]>(() => true),
    holdListenerState: vi.fn<WiredBrain["holdListenerState"]>(),
  };
}

/** Her daemon, answering every hold ask with `result`; its other calls fail with `failure`. */
function daemon(result: HoldForWordsResult, failure?: Error) {
  const answer = (): Promise<void> => (failure ? Promise.reject(failure) : Promise.resolve());
  return {
    holdChat: vi.fn<WiredDaemon["holdChat"]>(() => Promise.resolve(result)),
    releaseHold: vi.fn<WiredDaemon["releaseHold"]>(answer),
    holdListener: vi.fn<WiredDaemon["holdListener"]>(answer),
  };
}

describe("the voice side's hold calls", () => {
  it("embedded and held: her brain holds, and nothing is told stopped", async () => {
    const brain = brainHere("held");
    const remote = daemon("held");
    const toldStopped = vi.fn();
    const deps = createVoiceHoldDeps({ brain: () => brain, attached: () => remote, toldStopped });

    await expect(deps.holdBrain()).resolves.toBe("held");
    deps.releaseHold("no-words");
    deps.holdListenerState("idle");

    expect(brain.holdForWords).toHaveBeenCalledTimes(1);
    expect(brain.releaseHold).toHaveBeenCalledWith("no-words");
    expect(brain.holdListenerState).toHaveBeenCalledWith("idle");
    // Her brain comes first: the daemon is not asked.
    expect(remote.holdChat).not.toHaveBeenCalled();
    expect(remote.releaseHold).not.toHaveBeenCalled();
    expect(remote.holdListener).not.toHaveBeenCalled();
    expect(toldStopped).not.toHaveBeenCalled();
  });

  it("embedded and interrupted: the window is told she stopped", async () => {
    const toldStopped = vi.fn();
    const deps = createVoiceHoldDeps({
      brain: () => brainHere("interrupted"),
      attached: () => null,
      toldStopped,
    });

    await expect(deps.holdBrain()).resolves.toBe("interrupted");

    expect(toldStopped).toHaveBeenCalledTimes(1);
  });

  it("attached: her daemon holds and hears the release and the listener", async () => {
    const remote = daemon("held");
    const toldStopped = vi.fn();
    const deps = createVoiceHoldDeps({ brain: () => null, attached: () => remote, toldStopped });

    await expect(deps.holdBrain()).resolves.toBe("held");
    deps.releaseHold("not-for-her");
    deps.holdListenerState("called");

    expect(remote.holdChat).toHaveBeenCalledTimes(1);
    expect(remote.releaseHold).toHaveBeenCalledWith("not-for-her");
    expect(remote.holdListener).toHaveBeenCalledWith("called");
    expect(toldStopped).not.toHaveBeenCalled();

    // Her daemon stopped the work instead: the window is told.
    remote.holdChat.mockResolvedValueOnce("interrupted");
    await expect(deps.holdBrain()).resolves.toBe("interrupted");
    expect(toldStopped).toHaveBeenCalledTimes(1);
  });

  it("attached: a release or listener state the daemon refuses is logged", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failure = new Error("the daemon link closed");
    const deps = createVoiceHoldDeps({
      brain: () => null,
      attached: () => daemon("held", failure),
      toldStopped: () => undefined,
    });

    deps.releaseHold("words");
    deps.holdListenerState("idle");

    await vi.waitFor(() => expect(warned).toHaveBeenCalledTimes(2), { timeout: 4_000 });
    expect(warned).toHaveBeenCalledWith("[voice] hold release failed:", failure);
    expect(warned).toHaveBeenCalledWith("[voice] hold listener state failed:", failure);
  });

  it("neither: nothing holds, and nothing is told", async () => {
    const toldStopped = vi.fn();
    const deps = createVoiceHoldDeps({ brain: () => null, attached: () => null, toldStopped });

    await expect(deps.holdBrain()).resolves.toBe("none");
    expect(() => deps.releaseHold("no-words")).not.toThrow();
    expect(() => deps.holdListenerState("idle")).not.toThrow();

    expect(toldStopped).not.toHaveBeenCalled();
  });
});
