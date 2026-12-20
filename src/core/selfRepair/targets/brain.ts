/** Repair target for her brain, the local model: reload it, check its file, or fall back to a smaller one. */

import type { LocalEngine } from "../../engine.ts";
import type { ErrorClass } from "../signature.ts";
import {
  RepairStepSkipped,
  TOO_SLOW_NOTE,
  WORKS_NOW_NOTE,
  type ProbeResult,
  type RepairFix,
  type RepairTarget,
} from "../supervisor.ts";

export type EngineLike = Pick<
  LocalEngine,
  | "repairReload"
  | "repairVerify"
  | "rehashBrainFile"
  | "setRepairOverride"
  | "smallerOnDisk"
  | "restingForGame"
  | "downloadPaused"
  | "needsGraphicsCard"
>;

/** The managed llama-server, given only when he turned it on. */
export type ManagedServerLike = {
  stop(): Promise<void>;
  ensureStarted(): Promise<unknown>;
  /** True when the server answers a short prompt. Never throws. The check without `inProcess`. */
  answers?(signal: AbortSignal): Promise<boolean>;
};

/**
 * G23: her built-in engine standing in for a managed server that would not start. `hold` stops the
 * server and sends her replies to the built-in engine, kept across restarts while the server reads
 * the same; `release` sends them back to the server, and with nothing held, or a release already
 * under way (when `held` reads false), it ends with that one.
 */
export type EngineHoldLike = {
  hold(): Promise<void>;
  release(): Promise<void>;
  held(): boolean;
};

export type BrainTargetDeps = {
  managedServer?: ManagedServerLike | null;
  /**
   * Given with the managed server when her built-in engine may stand in for it: then the ladder
   * ends with `use-built-in-engine`, a workaround. Never with an outside provider.
   */
  engineHold?: EngineHoldLike;
  /**
   * False when her replies come from the managed server, not the model in this process: then
   * nothing reloads, rehashes or replaces the in-process model (a reload may download one she
   * does not use), and the check asks the server. Left out, true.
   */
  inProcess?: boolean;
  /**
   * The class of the newest turn error, or null. The brain sends one only after leaving out
   * aborted and overflowed turns, so a class here is an engine failure.
   */
  lastTurnError: () => ErrorClass | null;
  /**
   * When a reply her own brain wrote last worked (the host's `turnOk`), or null. A good turn
   * since a job began, with no turn error after it, ends the job before its next fix.
   */
  lastTurnOkAt?: () => number | null;
  turnInFlight: () => boolean;
};

const VERIFY_TIMEOUT_MS = 60_000;
/**
 * The limit of a step whose load may download her brain first (a reload of a missing file, or the
 * re-download after a failed hash, spec §5.4): several gigabytes over a slow home link. The load
 * alone takes 20-40 s; past an hour the step is stuck (I5).
 */
const DOWNLOAD_STEP_TIMEOUT_MS = 60 * 60_000;
const GATES_CHANGED = "A game or safe mode began during the check, so the brain was not reloaded.";
const VERIFIED_WHAT = "it loaded and answered a short prompt";
const REPLY_RUNNING = "A reply began during the check; the brain was left loaded.";
const BUILT_IN_SILENT =
  "Her built-in engine didn't answer a short prompt, so the server is tried again.";
const HOLD_LET_GO =
  "The built-in engine was let go during the switch (his Retry, or a change of his settings).";
/** Why a job ends, untried, when he pauses the brain's download during it. */
const DOWNLOAD_PAUSED_NOTE = "The brain's download was paused, so nothing more was tried.";
/** Why a job ends when her brain turns out to need a graphics card this app can't find. */
const NEEDS_CARD_NOTE =
  "Her brain needs a graphics card in this app, and none was usable, so nothing more was tried.";

export function brainTarget(engine: EngineLike, deps: BrainTargetDeps): RepairTarget {
  const { managedServer, engineHold } = deps;
  const inProcess = deps.inProcess !== false;
  const fixes: RepairFix[] = [];
  if (inProcess) {
    fixes.push({
      id: "reload",
      gpu: true,
      restartType: true,
      timeoutMs: DOWNLOAD_STEP_TIMEOUT_MS,
      run: async (signal) => {
        // Only the work-around may verify a smaller brain: this one proves his chosen brain.
        engine.setRepairOverride(null);
        await engine.repairReload(signal);
      },
    });
  }
  if (managedServer !== undefined && managedServer !== null) {
    fixes.push({
      id: "restart-llama-server",
      gpu: true,
      restartType: true,
      run: async () => {
        // Its check, too, must prove his chosen brain, not a work-around left set.
        engine.setRepairOverride(null);
        // Nor the built-in engine standing in: this step proves the server. Awaited even when the
        // hold reads let go: a release of his settings may still be taking her model off the card.
        await engineHold?.release();
        await managedServer.stop();
        await managedServer.ensureStarted();
      },
    });
    if (!inProcess && engineHold !== undefined) {
      fixes.push({
        id: "use-built-in-engine",
        gpu: true,
        restartType: false,
        workaround: true,
        run: async (signal) => {
          engine.setRepairOverride(null);
          // The server is stopped first: one model on the card, never two.
          await engineHold.hold();
          try {
            // His settings or Retry let the hold go meanwhile: nothing is loaded for it, nor
            // worked around. Checked again after each wait.
            if (!engineHold.held()) throw new Error(HOLD_LET_GO);
            await engine.repairReload(signal);
            if (!engineHold.held()) throw new Error(HOLD_LET_GO);
            // Checked here, so a stand-in that doesn't answer is let go before the server's next try.
            if (!(await engine.repairVerify(signal))) throw new Error(BUILT_IN_SILENT);
            if (!engineHold.held()) throw new Error(HOLD_LET_GO);
          } catch (error) {
            await engineHold.release();
            throw error;
          }
        },
      });
    }
  }
  if (inProcess) fixes.push(...inProcessFallbacks(engine, deps));

  const verify = async (signal: AbortSignal): Promise<boolean> => {
    if (inProcess || engineHold?.held() === true) return engine.repairVerify(signal);
    return (await managedServer?.answers?.(signal)) === true;
  };

  return {
    id: { kind: "brain" },
    probe(): Promise<ProbeResult> {
      // A download he paused is his choice, never breakage (spec §5.1): a reload would resume it.
      // With no usable card in this app, no reload, rehash or smaller brain can run her either.
      if (
        engine.restingForGame ||
        (inProcess && (engine.downloadPaused || engine.needsGraphicsCard))
      ) {
        return Promise.resolve({ state: "off" });
      }
      const errorClass = deps.lastTurnError();
      if (errorClass === null) return Promise.resolve({ state: "ok" });
      // "too-slow" reads broken, so its job is recorded, and `standDown` ends that job before any
      // fix: one quiet line in the repair log, and no restart reported as a fix (G25).
      // An out-of-memory means the card is busy (a game, his editor), not that the brain is broken.
      if (errorClass === "oom") return Promise.resolve({ state: "busy" });
      return Promise.resolve({ state: "broken", errorClass });
    },
    fixes: () => fixes,
    async verify(signal) {
      return { ok: await verify(signal), what: VERIFIED_WHAT };
    },
    verifyUsesGpu: true,
    verifyTimeoutMs: VERIFY_TIMEOUT_MS,
    inUse: () => deps.turnInFlight(),
    // A turn may itself load, or download, her brain, and a long tool loop runs for minutes: a
    // turn is waited out as long as such a load may take, and is proof she works (NB3).
    inUseCapMs: DOWNLOAD_STEP_TIMEOUT_MS,
    // Paused during a job, or a load refused for want of a card: every fix here would load, so
    // the job ends rather than fail its tries.
    standDown: (since) => {
      if (inProcess && engine.downloadPaused) return DOWNLOAD_PAUSED_NOTE;
      if (inProcess && engine.needsGraphicsCard) return NEEDS_CARD_NOTE;
      if (deps.lastTurnError() === "too-slow") return TOO_SLOW_NOTE;
      // A good turn since the job began, and no failed one after it: she works, so the next fix
      // would only reload a working brain (a turn wholly inside a wait is never seen as a use).
      const okAt = deps.lastTurnOkAt?.() ?? null;
      if (since !== undefined && okAt !== null && okAt > since && deps.lastTurnError() === null) {
        return WORKS_NOW_NOTE;
      }
      return null;
    },
  };
}

/** Checking the in-process model's file, and falling back to a smaller one on disk. */
function inProcessFallbacks(engine: EngineLike, deps: BrainTargetDeps): RepairFix[] {
  return [
    {
      id: "rehash",
      // It reloads afterwards so the attempt can verify, and a reload uses the card.
      gpu: true,
      restartType: false,
      timeoutMs: DOWNLOAD_STEP_TIMEOUT_MS,
      run: async (signal, gates) => {
        engine.setRepairOverride(null);
        await engine.rehashBrainFile(deps.turnInFlight);
        if (signal.aborted) return;
        // The hash takes a while: a reply that began meanwhile keeps its model.
        if (deps.turnInFlight()) throw new Error(REPLY_RUNNING);
        // So may a game or safe mode that began meanwhile (T11).
        if (gates !== undefined && !(await gates())) {
          if (signal.aborted) return;
          throw new RepairStepSkipped(GATES_CHANGED);
        }
        await engine.repairReload(signal);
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
          await engine.repairReload(signal);
        } catch (error) {
          // It never loaded, so it is no work-around: the next load is his chosen brain again.
          engine.setRepairOverride(null);
          throw error;
        }
      },
    },
  ];
}
