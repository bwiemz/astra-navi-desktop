/** Repair target for her brain, the local model: reload it, check its file, or fall back to a smaller one. */

import type { LocalEngine } from "../../engine.ts";
import type { ErrorClass } from "../signature.ts";
import type { ProbeResult, RepairFix, RepairTarget } from "../supervisor.ts";

export type EngineLike = Pick<
  LocalEngine,
  | "repairReload"
  | "repairVerify"
  | "rehashBrainFile"
  | "setRepairOverride"
  | "smallerOnDisk"
  | "restingForGame"
>;

/** The managed llama-server, given only when he turned it on. */
export type ManagedServerLike = { stop(): Promise<void>; ensureStarted(): Promise<unknown> };

export type BrainTargetDeps = {
  managedServer?: ManagedServerLike | null;
  /**
   * The class of the newest turn error, or null. The brain sends one only after leaving out
   * aborted and overflowed turns, so a class here is an engine failure.
   */
  lastTurnError: () => ErrorClass | null;
  turnInFlight: () => boolean;
};

const VERIFY_TIMEOUT_MS = 60_000;
const VERIFIED_WHAT = "it loaded and answered a short prompt";
const REPLY_RUNNING = "A reply began during the check; the brain was left loaded.";

export function brainTarget(engine: EngineLike, deps: BrainTargetDeps): RepairTarget {
  const { managedServer } = deps;
  const fixes: RepairFix[] = [
    {
      id: "reload",
      gpu: true,
      restartType: true,
      run: async () => {
        // Only the work-around may verify a smaller brain: this one proves his chosen brain.
        engine.setRepairOverride(null);
        await engine.repairReload();
      },
    },
  ];
  if (managedServer !== undefined && managedServer !== null) {
    fixes.push({
      id: "restart-llama-server",
      gpu: true,
      restartType: true,
      run: async () => {
        await managedServer.stop();
        await managedServer.ensureStarted();
      },
    });
  }
  fixes.push(
    {
      id: "rehash",
      // It reloads afterwards so the attempt can verify, and a reload uses the card.
      gpu: true,
      restartType: false,
      run: async (signal) => {
        engine.setRepairOverride(null);
        await engine.rehashBrainFile(deps.turnInFlight);
        if (signal.aborted) return;
        // The hash takes a while: a reply that began meanwhile keeps its model.
        if (deps.turnInFlight()) throw new Error(REPLY_RUNNING);
        await engine.repairReload();
      },
    },
    {
      id: "smaller-brain",
      gpu: true,
      restartType: false,
      workaround: true,
      run: async (signal) => {
        const smaller = await engine.smallerOnDisk();
        if (smaller === null) throw new Error("No smaller brain is downloaded.");
        if (signal.aborted) return;
        engine.setRepairOverride(smaller);
        try {
          await engine.repairReload();
        } catch (error) {
          // It never loaded, so it is no work-around: the next load is his chosen brain again.
          engine.setRepairOverride(null);
          throw error;
        }
      },
    },
  );

  return {
    id: { kind: "brain" },
    probe(): Promise<ProbeResult> {
      if (engine.restingForGame) return Promise.resolve({ state: "off" });
      const errorClass = deps.lastTurnError();
      if (errorClass === null) return Promise.resolve({ state: "ok" });
      // An out-of-memory means the card is busy (a game, his editor), not that the brain is broken.
      if (errorClass === "oom") return Promise.resolve({ state: "busy" });
      return Promise.resolve({ state: "broken", errorClass });
    },
    fixes: () => fixes,
    async verify(signal) {
      return { ok: await engine.repairVerify(signal), what: VERIFIED_WHAT };
    },
    verifyUsesGpu: true,
    verifyTimeoutMs: VERIFY_TIMEOUT_MS,
    inUse: () => deps.turnInFlight(),
  };
}
