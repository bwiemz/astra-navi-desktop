import { contextBridge, ipcRenderer } from "electron";
import type { CoachOverlayRenderPayload, MarksOverlayRender } from "../main/guidedCoachOverlay.ts";

/**
 * Sandboxed (`sandbox: true`) read-only preload for the lazy screen-wide GuidedCoach overlay.
 *
 * CRITICAL P0 INVARIANT: ZERO runtime imports from `src/shared/*` or `src/core/*` (`import type`
 * only, inline IPC string literals) so `out/preload/coach.cjs` compiles with zero `./chunks/`.
 */
export interface CoachOverlayBridge {
  ready(): Promise<CoachOverlayRenderPayload | null>;
  onUpdate(listener: (payload: CoachOverlayRenderPayload | null) => void): void;
  /** His marks' highlights ("these two", 8A): boxes and labels only, or null for none. */
  onMarks(listener: (render: MarksOverlayRender | null) => void): void;
}

const bridge: CoachOverlayBridge = {
  ready: () => ipcRenderer.invoke("coach-overlay:ready") as Promise<CoachOverlayRenderPayload | null>,
  onUpdate: (listener) => {
    ipcRenderer.on("coach-overlay:update", (_event, payload: CoachOverlayRenderPayload | null) => {
      listener(payload);
    });
  },
  onMarks: (listener) => {
    ipcRenderer.on("coach-overlay:marks", (_event, render: MarksOverlayRender | null) => {
      listener(render);
    });
  },
};

contextBridge.exposeInMainWorld("aichanCoachOverlay", bridge);
