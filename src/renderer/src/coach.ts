import "./coach.css";
import type { CoachOverlayRenderPayload } from "../../main/guidedCoachOverlay.ts";
import type { CoachOverlayBridge } from "../../preload/coach.ts";
import {
  renderGuidedCoachVisuals,
  type GuidedCoachVisualMode,
} from "./guidedCoachOverlay.ts";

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
  renderMode: GuidedCoachVisualMode;
  hasSpotlightCutout: boolean;
  hasDirectionalArrow: boolean;
}

let latestPayload: CoachOverlayRenderPayload | null = null;
let latestVisuals: {
  mode: GuidedCoachVisualMode;
  hasSpotlightCutout: boolean;
  hasDirectionalArrow: boolean;
} = {
  mode: "inactive",
  hasSpotlightCutout: false,
  hasDirectionalArrow: false,
};

/** Used where nothing is laid out, so there is nothing to measure. */
const CARD_WIDTH = 400;
const CARD_HEIGHT = 170;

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
  cardWidth = CARD_WIDTH,
  cardHeight = CARD_HEIGHT,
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
  const card = document.getElementById("coach-step-card");
  const stepBadge = document.getElementById("coach-step-badge");
  const windowBadge = document.getElementById("coach-window-badge");
  const stepTitle = document.getElementById("coach-step-title");
  const stepInstruction = document.getElementById("coach-step-instruction");
  const reanchorNote = document.getElementById("coach-reanchor-note");
  const voiceHints = document.getElementById("coach-voice-hints");
  const stopHint = document.getElementById("coach-stop-hint");
  const practiceSay = document.getElementById("coach-practice-say");
  const ariaLive = document.getElementById("coach-aria-live");

  if (!root || !ring || !card || !stepBadge || !stepTitle || !stepInstruction) {
    return;
  }

  if (!payload || !payload.active) {
    root.dataset["active"] = "false";
    ring.hidden = true;
    card.hidden = true;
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
    if (voiceHints) {
      voiceHints.hidden = true;
      voiceHints.textContent = "";
    }
    if (practiceSay) {
      practiceSay.hidden = true;
      practiceSay.textContent = "";
    }
    if (ariaLive) ariaLive.textContent = "";
    const cleared = renderGuidedCoachVisuals(root, {
      active: false,
      viewport: { width: 1280, height: 720 },
      targetRect: null,
      targetVerified: false,
      reanchorRequired: false,
      cardRect: null,
    });
    latestVisuals = {
      mode: cleared.mode,
      hasSpotlightCutout: cleared.hasSpotlightCutout,
      hasDirectionalArrow: cleared.hasDirectionalArrow,
    };
    return;
  }

  root.dataset["active"] = "true";
  root.dataset["reanchor"] = payload.reanchorRequired ? "true" : "false";
  root.dataset["verified"] = payload.targetVerified ? "true" : "false";

  const stepNum = Math.max(1, payload.stepIndex + 1);
  const total = Math.max(stepNum, payload.totalSteps);
  stepBadge.textContent = `Step ${stepNum} of ${total}`;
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
        "I cannot see the window any more. Bring it back to the front, then say “repeat”.";
    } else {
      reanchorNote.hidden = true;
      reanchorNote.textContent = "";
    }
  }

  // A practice says its own words on its card; the generic coach words are not its commands.
  const practice = payload.practice;
  if (voiceHints) {
    voiceHints.hidden = practice !== undefined;
    voiceHints.textContent = practice
      ? ""
      : "You do the clicking. Say “next”, “back” or “repeat”.";
  }
  if (stopHint) {
    stopHint.hidden = false;
    stopHint.textContent = `To stop, say “${practice ? "stop" : "stop coaching"}” or press Stop next to Astra.`;
  }
  if (practiceSay) {
    const line = practice?.say ?? "";
    practiceSay.hidden = line === "";
    practiceSay.textContent = line;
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
  } else {
    ring.hidden = true;
  }

  // The card is as big as its words at the chosen text size, so it is measured, not assumed.
  card.hidden = false;
  const cardWidth = card.offsetWidth || CARD_WIDTH;
  const cardHeight = card.offsetHeight || CARD_HEIGHT;
  const pos = computeCoachCardPosition(
    payload.targetVerified && !payload.reanchorRequired ? payload.targetRect : null,
    payload.viewport,
    cardWidth,
    cardHeight,
  );
  card.style.left = `${pos.left}px`;
  card.style.top = `${pos.top}px`;

  const visuals = renderGuidedCoachVisuals(root, {
    active: true,
    viewport: payload.viewport,
    targetRect: payload.targetRect,
    targetVerified: payload.targetVerified,
    reanchorRequired: payload.reanchorRequired,
    cardRect: { x: pos.left, y: pos.top, width: cardWidth, height: cardHeight },
    label: payload.label || payload.title,
    compositorTransparent: payload.compositorTransparent !== false,
  });
  latestVisuals = {
    mode: visuals.mode,
    hasSpotlightCutout: visuals.hasSpotlightCutout,
    hasDirectionalArrow: visuals.hasDirectionalArrow,
  };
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
      renderMode: "inactive",
      hasSpotlightCutout: false,
      hasDirectionalArrow: false,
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
    renderMode: latestVisuals.mode,
    hasSpotlightCutout: latestVisuals.hasSpotlightCutout,
    hasDirectionalArrow: latestVisuals.hasDirectionalArrow,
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
