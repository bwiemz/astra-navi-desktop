/**
 * When her code fixes may work: the slot memory dreaming uses (he is away, no game), with
 * dreaming going first in each window. The power, GPU and temperature guards are checked only at
 * the start; once working, only his return, a game, a chat or a hot GPU stops her (spec §5.6).
 */
import {
  canRunMemoryDreaming,
  DEFAULT_DREAM_MIN_IDLE_MINUTES,
  MAX_DREAM_GPU_TEMP_C,
  type DreamingWindowState,
} from "../../memoryDreamer.ts";

export type WindowCheck =
  { open: true; state: DreamingWindowState } | { open: false; reason: string };

export const DREAMING_RUNNING = "Deferred: memory dreaming is running.";
const DREAMING_FIRST = "Deferred: memory dreaming has not checked in this window yet.";
const PROBE_FAILED = "Deferred: could not tell whether he is away.";

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * When dreaming's own gate could first allow in this window: once he had been idle its minimum
 * minutes (R34). A dreaming tick before that was deferred as "present" yet still noted its check
 * time, so it does not count as dreaming's turn. An unknown `idleMinutes` puts it at `now`.
 */
function dreamingCouldRunSince(state: DreamingWindowState, now: number): number {
  const idle = finiteOr(state.idleMinutes, 0);
  const minIdle = Math.max(0, finiteOr(state.minIdleMinutes, DEFAULT_DREAM_MIN_IDLE_MINUTES));
  return now - Math.max(0, idle - minIdle) * 60_000;
}

/**
 * Open when the dreaming gate allows the probed state as if dreaming were switched on, dreaming is
 * not running, and, when dreaming is on, it has checked since its gate could first allow in this
 * window, so dreaming goes first (spec §5.6).
 */
export async function windowOpen(
  probe: () => Promise<DreamingWindowState>,
  dreaming: { enabled: boolean; running: boolean; lastCheckedAt: number | null },
  now: number,
): Promise<WindowCheck> {
  if (dreaming.running) return { open: false, reason: DREAMING_RUNNING };
  let state: DreamingWindowState;
  try {
    state = await probe();
  } catch {
    return { open: false, reason: PROBE_FAILED };
  }
  const gate = canRunMemoryDreaming({ ...state, enabled: true });
  if (!gate.allowed) return { open: false, reason: gate.reason };
  if (dreaming.enabled) {
    const began = dreamingCouldRunSince(state, now);
    if (dreaming.lastCheckedAt === null || dreaming.lastCheckedAt < began) {
      return { open: false, reason: DREAMING_FIRST };
    }
  }
  return { open: true, state };
}

/**
 * Why work must stop now, and whether the cause is the GPU's heat; null to carry on. His return, a
 * game and a chat come first, so `heat` is true only when the temperature alone stops her.
 */
export function stopCause(state: DreamingWindowState): { reason: string; heat: boolean } | null {
  if (state.gameActive) return { reason: "Stopped: a game started.", heat: false };
  if (state.conversationActive === true) return { reason: "Stopped: a chat began.", heat: false };
  if (!state.userAway) return { reason: "Stopped: he is back.", heat: false };
  const temp = state.gpuTempC;
  if (typeof temp === "number" && Number.isFinite(temp) && temp >= MAX_DREAM_GPU_TEMP_C) {
    const reason = `Stopped: the GPU reached ${temp}°C (the limit is ${MAX_DREAM_GPU_TEMP_C}°C).`;
    return { reason, heat: true };
  }
  return null;
}

/** Why work must stop now, or null to carry on. */
export function shouldStop(state: DreamingWindowState): string | null {
  return stopCause(state)?.reason ?? null;
}
