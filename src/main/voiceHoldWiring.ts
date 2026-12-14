/**
 * The voice side's three hold calls (phase 8B-1), as the desktop wires them: to her own brain
 * when it runs here, else to her daemon when the desktop is attached to one. Attached, the calls
 * reach the daemon on one link, in call order.
 */

import type { Brain } from "../core/brain.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { HoldForWordsResult, HoldListenerState, VoiceHoldRelease } from "../shared/ipc.ts";

export interface VoiceHoldWiring {
  /** Her brain, when it runs in this process. */
  brain(): Pick<Brain, "holdForWords" | "releaseHold" | "holdListenerState"> | null;
  /** Her daemon, when the desktop is attached to one. */
  attached(): Pick<AttachedDaemonClient, "holdChat" | "releaseHold" | "holdListener"> | null;
  /** Tells the window her reply was stopped. */
  toldStopped(): void;
}

export interface VoiceHoldDeps {
  holdBrain(): Promise<HoldForWordsResult>;
  releaseHold(how: VoiceHoldRelease): void;
  holdListenerState(state: HoldListenerState): void;
}

export function createVoiceHoldDeps(wiring: VoiceHoldWiring): VoiceHoldDeps {
  /** A stop made in place of a hold (nothing of his to hold) is told to the window. */
  function told(result: HoldForWordsResult): HoldForWordsResult {
    if (result === "interrupted") wiring.toldStopped();
    return result;
  }

  return {
    holdBrain() {
      const brain = wiring.brain();
      if (brain) return Promise.resolve(told(brain.holdForWords()));
      const attached = wiring.attached();
      if (attached) return attached.holdChat().then(told);
      return Promise.resolve("none");
    },
    releaseHold(how) {
      const brain = wiring.brain();
      if (brain) {
        brain.releaseHold(how);
        return;
      }
      void wiring
        .attached()
        ?.releaseHold(how)
        .catch((error: unknown) => console.warn("[voice] hold release failed:", error));
    },
    holdListenerState(state) {
      const brain = wiring.brain();
      if (brain) {
        brain.holdListenerState(state);
        return;
      }
      void wiring
        .attached()
        ?.holdListener(state)
        .catch((error: unknown) => console.warn("[voice] hold listener state failed:", error));
    },
  };
}
