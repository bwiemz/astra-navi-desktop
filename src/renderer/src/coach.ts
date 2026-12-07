import "./coach.css";
import type { CoachOverlayRenderPayload } from "../../main/guidedCoachOverlay.ts";
import type { CoachOverlayBridge } from "../../preload/coach.ts";

declare global {
  interface Window {
    aichanCoachOverlay?: CoachOverlayBridge;
    coachOverlayDebug?: () => CoachOverlayDebugSnapshot;
  }
}

export interface CoachOverlayDebugSnapshot {
  active: boolean;
  stepIndex: number;
  totalSteps: number;
  label: string;
  instruction: string;
  windowTitle: string | null;
  targetRect: { x: number; y: number; width: number; height: number } | null;
  targetVerified: boolean;
  reanchorRequired: boolean;
  ariaAnnouncement: string;
}

let latestPayload: CoachOverlayRenderPayload | null = null;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/**
 * Pure placement helper positioning the floating step card cleanly near the highlighted
 * target rectangle (flipping above/below to avoid covering the target or clipping off-screen).
 */
export function computeCoachCardPosition(
  targetRect: { x: number; y: number; width: number; height: number } | null,
  viewport: { width: number; height: number },
  cardWidth = 380,
  cardHeight = 148,
): { left: number; top: number } {
  const vw = Math.max(320, viewport.width);
  const vh = Math.max(240, viewport.height);
  const margin = 16;

  if (!targetRect) {
    return {
      left: Math.round((vw - Math.min(cardWidth, vw - margin * 2)) / 2),
      top: Math.max(margin, vh - cardHeight - 36),
    };
  }

  const desiredLeft = targetRect.x + targetRect.width * 0.5 - cardWidth * 0.5;
  const left = Math.round(clamp(desiredLeft, margin, Math.max(margin, vw - cardWidth - margin)));

  const spaceBelow = vh - (targetRect.y + targetRect.height) - margin;
  const spaceAbove = targetRect.y - margin;
  let top: number;
  if (spaceBelow >= cardHeight + 12 || spaceBelow >= spaceAbove) {
    top = targetRect.y + targetRect.height + 14;
  } else {
    top = targetRect.y - cardHeight - 14;
  }
  top = Math.round(clamp(top, margin, Math.max(margin, vh - cardHeight - margin)));
  return { left, top };
}

/**
 * Renders the lazy screen-wide click-through `GuidedCoach` overlay strictly via `textContent`
 * and safe style properties (zero HTML parsing sinks).
 */
export function renderCoachOverlay(payload: CoachOverlayRenderPayload | null): void {
  latestPayload = payload
    ? {
        ...payload,
        targetRect: payload.targetRect ? { ...payload.targetRect } : null,
        viewport: { ...payload.viewport },
      }
    : null;

  if (typeof document === "undefined") return;
  const root = document.getElementById("coach-overlay-root");
  const ring = document.getElementById("coach-highlight-ring");
  const ringLabel = document.getElementById("coach-highlight-label");
  const card = document.getElementById("coach-step-card");
  const stepBadge = document.getElementById("coach-step-badge");
  const windowBadge = document.getElementById("coach-window-badge");
  const stepTitle = document.getElementById("coach-step-title");
  const stepInstruction = document.getElementById("coach-step-instruction");
  const reanchorNote = document.getElementById("coach-reanchor-note");
  const voiceHints = document.getElementById("coach-voice-hints");
  const ariaLive = document.getElementById("coach-aria-live");

  if (!root || !ring || !ringLabel || !card || !stepBadge || !stepTitle || !stepInstruction) {
    return;
  }

  if (!payload || !payload.active) {
    root.dataset["active"] = "false";
    ring.hidden = true;
    card.hidden = true;
    ringLabel.textContent = "";
    stepBadge.textContent = "";
    stepTitle.textContent = "";
    stepInstruction.textContent = "";
    if (windowBadge) {
      windowBadge.hidden = true;
      windowBadge.textContent = "";
    }
    if (reanchorNote) {
      reanchorNote.hidden = true;
      reanchorNote.textContent = "";
    }
    if (voiceHints) voiceHints.textContent = "";
    if (ariaLive) ariaLive.textContent = "";
    return;
  }

  root.dataset["active"] = "true";
  root.dataset["reanchor"] = payload.reanchorRequired ? "true" : "false";
  root.dataset["verified"] = payload.targetVerified ? "true" : "false";

  const stepNum = Math.max(1, payload.stepIndex + 1);
  const total = Math.max(stepNum, payload.totalSteps);
  stepBadge.textContent = `Step ${stepNum} of ${total} · Read-Only Guide`;
  stepTitle.textContent = payload.label || payload.title;
  stepInstruction.textContent = payload.instruction;

  if (windowBadge) {
    if (payload.windowTitle) {
      windowBadge.hidden = false;
      windowBadge.textContent = payload.windowTitle;
    } else {
      windowBadge.hidden = true;
      windowBadge.textContent = "";
    }
  }

  if (reanchorNote) {
    if (payload.reanchorRequired) {
      reanchorNote.hidden = false;
      reanchorNote.textContent =
        "Target window moved or closed. Bring it back into view and say “repeat” or “next”.";
    } else {
      reanchorNote.hidden = true;
      reanchorNote.textContent = "";
    }
  }

  if (voiceHints) {
    voiceHints.textContent = 'Voice: "next" · "previous" · "repeat" · "stop coaching"';
  }

  if (ariaLive) {
    ariaLive.textContent = payload.ariaAnnouncement;
  }

  if (payload.targetRect && payload.targetVerified && !payload.reanchorRequired) {
    ring.hidden = false;
    ring.style.left = `${Math.round(payload.targetRect.x)}px`;
    ring.style.top = `${Math.round(payload.targetRect.y)}px`;
    ring.style.width = `${Math.round(payload.targetRect.width)}px`;
    ring.style.height = `${Math.round(payload.targetRect.height)}px`;
    ringLabel.textContent = payload.label || payload.title;
  } else {
    ring.hidden = true;
    ringLabel.textContent = "";
  }

  const pos = computeCoachCardPosition(
    payload.targetVerified && !payload.reanchorRequired ? payload.targetRect : null,
    payload.viewport,
  );
  card.hidden = false;
  card.style.left = `${pos.left}px`;
  card.style.top = `${pos.top}px`;
}

export function getCoachOverlayDebugSnapshot(): CoachOverlayDebugSnapshot {
  if (!latestPayload || !latestPayload.active) {
    return {
      active: false,
      stepIndex: 0,
      totalSteps: 0,
      label: "",
      instruction: "",
      windowTitle: null,
      targetRect: null,
      targetVerified: false,
      reanchorRequired: false,
      ariaAnnouncement: "",
    };
  }
  return {
    active: true,
    stepIndex: latestPayload.stepIndex,
    totalSteps: latestPayload.totalSteps,
    label: latestPayload.label,
    instruction: latestPayload.instruction,
    windowTitle: latestPayload.windowTitle,
    targetRect: latestPayload.targetRect ? { ...latestPayload.targetRect } : null,
    targetVerified: latestPayload.targetVerified,
    reanchorRequired: latestPayload.reanchorRequired,
    ariaAnnouncement: latestPayload.ariaAnnouncement,
  };
}

if (typeof window !== "undefined") {
  window.coachOverlayDebug = getCoachOverlayDebugSnapshot;
  const bridge = window.aichanCoachOverlay;
  if (bridge) {
    bridge.onUpdate((payload) => {
      renderCoachOverlay(payload);
    });
    void bridge
      .ready()
      .then((initial) => renderCoachOverlay(initial))
      .catch(() => undefined);
  }
}
