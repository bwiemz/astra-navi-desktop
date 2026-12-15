/**
 * When her code fixes may work: the slot memory dreaming uses (he is away, no game), with
 * dreaming going first in each window. The power, GPU and temperature guards are checked only at
 * the start; once working, only his return, a game, a chat or a hot GPU stops her (spec §5.6).
 */
import {
  canRunMemoryDreaming,
  MAX_DREAM_GPU_TEMP_C,
  type DreamingWindowState,
} from "../../memoryDreamer.ts";

export type WindowCheck =
  { open: true; state: DreamingWindowState } | { open: false; reason: string };

export const DREAMING_RUNNING = "Deferred: memory dreaming is running.";
const DREAMING_FIRST = "Deferred: memory dreaming has not checked in this window yet.";
const PROBE_FAILED = "Deferred: could not tell whether he is away.";

/**
 * Open when the dreaming gate allows the probed state as if dreaming were switched on, dreaming is
 * not running, and, when dreaming is on, it has checked since the window began: `idleMinutes`
 * before `now`. An unknown `idleMinutes` puts the start at `now`, so that check waits.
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
    const idle = state.idleMinutes;
    const began = now - (typeof idle === "number" && Number.isFinite(idle) ? idle : 0) * 60_000;
    if (dreaming.lastCheckedAt === null || dreaming.lastCheckedAt < began) {
      return { open: false, reason: DREAMING_FIRST };
    }
  }
  return { open: true, state };
}

/** Why work must stop now, or null to carry on. */
export function shouldStop(state: DreamingWindowState): string | null {
  if (state.gameActive) return "Stopped: a game started.";
  if (state.conversationActive === true) return "Stopped: a chat began.";
  if (!state.userAway) return "Stopped: he is back.";
  const temp = state.gpuTempC;
  if (typeof temp === "number" && Number.isFinite(temp) && temp >= MAX_DREAM_GPU_TEMP_C) {
    return `Stopped: the GPU reached ${temp}°C (the limit is ${MAX_DREAM_GPU_TEMP_C}°C).`;
  }
  return null;
}
