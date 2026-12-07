import { contextBridge, ipcRenderer } from "electron";
import type { CoachOverlayRenderPayload } from "../main/guidedCoachOverlay.ts";

/**
 * Sandboxed (`sandbox: true`) read-only preload for the lazy screen-wide GuidedCoach overlay.
 *
 * CRITICAL P0 INVARIANT: ZERO runtime imports from `src/shared/*` or `src/core/*` (`import type`
 * only, inline IPC string literals) so `out/preload/coach.cjs` compiles with zero `./chunks/`.
 */
export interface CoachOverlayBridge {
  ready(): Promise<CoachOverlayRenderPayload | null>;
  onUpdate(listener: (payload: CoachOverlayRenderPayload | null) => void): void;
}

const bridge: CoachOverlayBridge = {
  ready: () => ipcRenderer.invoke("coach-overlay:ready") as Promise<CoachOverlayRenderPayload | null>,
  onUpdate: (listener) => {
    ipcRenderer.on("coach-overlay:update", (_event, payload: CoachOverlayRenderPayload | null) => {
      listener(payload);
    });
  },
};

contextBridge.exposeInMainWorld("aichanCoachOverlay", bridge);
