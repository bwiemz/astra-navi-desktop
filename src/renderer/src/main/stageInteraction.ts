import { BUILT_IN_EMOTE_PACKS, type IdleLoopPreset } from "../../../shared/avatarMotion.ts";
import type { AichanBridge, Senses, VoiceState } from "../../../shared/ipc.ts";
import { computeDragPan, computeWheelZoom, type ModelFraming } from "../../../shared/spatialStage.ts";
import type { ControlsIslandController } from "../controlsIsland.ts";
import { computeComposedIgnoreMouseEvents, type Stage } from "../stage.ts";
import type { WindowBoxTracker } from "../windowBox.ts";

/** The parts of the page he can point at and press; everything else lets a click through. */
const INTERACTIVE_UI_IDS = [
  "marks-panel",
  "balloon",
  "log",
  "ask",
  "controls-island",
  "controls-more",
  "framing-popover",
  "emote-popover",
  "mission-hud-pill",
  "status-pill",
  "mic",
  "log-toggle",
  "grip",
  "badges",
  "whats-on",
  "coach-overlay",
  "first-run",
  "remote-inference-badge",
  "reflex-hud-overlay",
  "mcp-elicitation-modal",
] as const;

export interface StageInteractionDeps {
  bridge: AichanBridge;
  windowBox: WindowBoxTracker;
  canvas: HTMLCanvasElement;
  canvas2d: HTMLCanvasElement | null;
  askForm: HTMLFormElement;
  askInput: HTMLTextAreaElement;
  tbAvatarOnly: HTMLButtonElement;
  tbQuietTuck: HTMLButtonElement | null;
  tbClickThrough: HTMLButtonElement;
  tbHandsOff: HTMLButtonElement;
  tbSettings: HTMLButtonElement;
  tbMore: HTMLButtonElement;
  controlsMore: HTMLElement;
  statusStop: HTMLButtonElement;
  autoFrameBtn: HTMLButtonElement;
  framingTuneToggle: HTMLButtonElement;
  framingPopover: HTMLElement;
  framingRim: HTMLInputElement;
  framingOutline: HTMLInputElement;
  framingReset: HTMLButtonElement;
  importModelBtn: HTMLElement;
  getStage: () => Stage | null;
  getControlsIsland: () => ControlsIslandController | null;
  getWindowMode: () => "floating" | "solid-docked";
  getClickThrough: () => boolean;
  getSenses: () => Senses | null;
  getVoiceState: () => VoiceState;
  isLogOpen: () => boolean;
  isQuietMode: () => boolean;
  isAvatarOnly: () => boolean;
  /** A question of hers waits for his answer. */
  isAsking: () => boolean;
  setAvatarOnly: (on: boolean) => void;
  setQuietOneHour: (active: boolean) => void;
  setVoice: (on: boolean) => Promise<void>;
  openAsk: () => void;
  closeAsk: () => void;
  updateLayout: () => void;
  updateStatusPill: () => void;
  /** She has another size or place now: what stands over her head follows. */
  onFramed: () => void;
  getLoadedModelHash: () => string | null;
  getLastSilhouettePassThrough: () => boolean | null;
  setLastSilhouettePassThrough: (val: boolean | null) => void;
}

export interface StageInteractionHandle {
  syncFramingInputs(framing: ModelFraming): void;
  reportReachGeometry(): void;
  wireEmotePopover(): void;
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function isPointOverInteractiveUi(clientX: number, clientY: number): boolean {
  // A menu may reach past the edge of the panel it belongs to.
  const under = document.elementFromPoint?.(clientX, clientY);
  if (under?.closest('[role="menu"]')) return true;
  for (const id of INTERACTIVE_UI_IDS) {
    const el = document.getElementById(id);
    if (!el || el.hidden) continue;
    if (
      id === "controls-island" &&
      el.dataset["dockVisible"] === "false" &&
      document.body.dataset["framingOpen"] !== "true"
    ) {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      return true;
    }
  }
  return false;
}

export function wireStageInteractions(deps: StageInteractionDeps): StageInteractionHandle {
  const {
    bridge,
    windowBox,
    canvas,
    canvas2d,
    askForm,
    askInput,
    tbAvatarOnly,
    tbQuietTuck,
    tbClickThrough,
    tbHandsOff,
    tbSettings,
    tbMore,
    controlsMore,
    statusStop,
    autoFrameBtn,
    framingTuneToggle,
    framingPopover,
    framingRim,
    framingOutline,
    framingReset,
    importModelBtn,
  } = deps;

  let reachGeometryQueued = false;
  let framingSaveTimer: number | null = null;
  let lastSilhouetteCheckAt = 0;
  let stageDrag: {
    x: number;
    y: number;
    moved: boolean;
    region: "head" | "cheek" | "torso" | "none";
    patTriggered: boolean;
    shiftKey: boolean;
  } | null = null;
  let suppressNextStageClick = false;
  let lastCheekTapAt = 0;

  function syncFramingInputs(framing: ModelFraming): void {
    framingRim.value = String(framing.rimLight);
    framingOutline.value = String(framing.outlineThickness);
  }

  function reportReachGeometry(): void {
    const geometry = deps.getStage()?.getReachGeometry?.();
    if (geometry) bridge.reportReachGeometry?.(geometry);
  }

  function queueReachGeometryReport(): void {
    if (reachGeometryQueued) return;
    reachGeometryQueued = true;
    requestAnimationFrame(() => {
      reachGeometryQueued = false;
      reportReachGeometry();
    });
  }
  windowBox.onSizeChange(() => queueReachGeometryReport());

  function scheduleFramingSave(framing: ModelFraming): void {
    queueReachGeometryReport();
    deps.onFramed();
    const loadedModelHash = deps.getLoadedModelHash();
    if (!loadedModelHash) return;
    const targetHash = loadedModelHash;
    if (framingSaveTimer !== null) window.clearTimeout(framingSaveTimer);
    framingSaveTimer = window.setTimeout(() => {
      framingSaveTimer = null;
      bridge.saveModelFraming(targetHash, framing);
    }, 350);
  }

  tbAvatarOnly.addEventListener("click", () => {
    deps.setAvatarOnly(!deps.isAvatarOnly());
    deps.updateLayout();
    deps.updateStatusPill();
  });
  tbQuietTuck?.addEventListener("click", () => {
    deps.setQuietOneHour(!deps.isQuietMode());
  });
  tbClickThrough.addEventListener("click", () => bridge.setClickThrough(!deps.getClickThrough()));
  tbHandsOff.addEventListener("click", () =>
    bridge.setHandsOff(!(deps.getSenses()?.handsOff ?? false)),
  );
  tbSettings.addEventListener("click", () => bridge.openSettings());
  statusStop.addEventListener("click", () => {
    bridge.interrupt();
    if (deps.getVoiceState() !== "off") void deps.setVoice(false);
  });

  autoFrameBtn.addEventListener("click", () => {
    const stage = deps.getStage();
    if (!stage) return;
    const reset = stage.autoFrame();
    syncFramingInputs(reset);
    scheduleFramingSave(reset);
  });
  framingReset.addEventListener("click", () => {
    const stage = deps.getStage();
    if (!stage) return;
    const reset = stage.autoFrame();
    syncFramingInputs(reset);
    scheduleFramingSave(reset);
  });
  const emotePopover = document.getElementById("emote-popover");
  const emoteToggle = document.getElementById("emote-popover-toggle");
  /** The panels that open over her: "More", and what it leads to. One at a time. */
  const stagePanels: readonly (readonly [panel: HTMLElement | null, button: HTMLElement | null])[] = [
    [controlsMore, tbMore],
    [framingPopover, framingTuneToggle],
    [emotePopover, emoteToggle],
  ];

  /** Shows one of them, or none; the buttons above her head stay while one is open. */
  function openStagePanel(wanted: HTMLElement | null): void {
    for (const [panel, button] of stagePanels) {
      if (panel) panel.hidden = panel !== wanted;
      button?.setAttribute("aria-expanded", String(panel !== null && panel === wanted));
    }
    document.body.dataset["framingOpen"] = String(wanted !== null);
    deps.getControlsIsland()?.setPopoverPinned(wanted !== null);
  }
  const closeStagePopovers = (): void => {
    if (stagePanels.some(([panel]) => panel?.hidden === false)) openStagePanel(null);
  };
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !stagePanels.some(([panel]) => panel?.hidden === false)) return;
    // One press, one step back: it closes the panel and nothing behind it.
    event.stopPropagation();
    const wasInside = stagePanels.some(([panel]) => panel?.contains(document.activeElement));
    closeStagePopovers();
    if (wasInside) tbMore.focus();
  });
  document.addEventListener("click", (event) => {
    const target = event.target as Node | null;
    if (!target || stagePanels.some((each) => each.some((part) => part?.contains(target)))) return;
    closeStagePopovers();
  });
  // Both take away what he pressed them on.
  for (const button of [tbAvatarOnly, tbClickThrough]) {
    button.addEventListener("click", closeStagePopovers);
  }
  for (const [panel, button] of stagePanels) {
    if (!panel) continue;
    button?.addEventListener("click", (event) => {
      const opens = panel.hidden !== false;
      openStagePanel(opens ? panel : null);
      // With the keyboard he goes on inside it.
      if (opens && event.detail === 0) panel.querySelector<HTMLElement>("button, input, select")?.focus();
    });
  }

  framingRim.addEventListener("input", () => {
    const stage = deps.getStage();
    if (!stage) return;
    const updated = stage.setFraming({ rimLight: Number(framingRim.value) });
    scheduleFramingSave(updated);
  });
  framingOutline.addEventListener("input", () => {
    const stage = deps.getStage();
    if (!stage) return;
    const updated = stage.setFraming({ outlineThickness: Number(framingOutline.value) });
    scheduleFramingSave(updated);
  });

  function activeStageCanvas(): HTMLCanvasElement {
    return canvas2d && !canvas2d.hidden ? canvas2d : canvas;
  }

  function normalizedCanvasCoords(clientX: number, clientY: number): { nx: number; ny: number } {
    const target = activeStageCanvas();
    const rect = target.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : target.clientWidth || 280;
    const height = rect.height > 0 ? rect.height : target.clientHeight || 430;
    return {
      nx: Math.max(0, Math.min(1, (clientX - rect.left) / width)),
      ny: Math.max(0, Math.min(1, (clientY - rect.top) / height)),
    };
  }

  function updateSilhouetteClickThrough(clientX: number, clientY: number): void {
    if (typeof bridge.setSilhouettePassThrough !== "function") return;
    const now = performance.now();
    if (now - lastSilhouetteCheckAt < 33) return;
    lastSilhouetteCheckAt = now;
    const stage = deps.getStage();
    const decision = computeComposedIgnoreMouseEvents({
      userLock: false,
      perchDodging: false,
      windowMode: deps.getWindowMode(),
      overInteractiveUi: isPointOverInteractiveUi(clientX, clientY),
      overAvatarSilhouette: Boolean(stage?.hitTestSilhouette?.(clientX, clientY)),
      hasModel: Boolean(stage?.hasModel),
    });
    if (decision.ignore !== deps.getLastSilhouettePassThrough()) {
      deps.setLastSilhouettePassThrough(decision.ignore);
      bridge.setSilhouettePassThrough(decision.ignore);
    }
  }

  const onStageWheel = (event: WheelEvent): void => {
    const stage = deps.getStage();
    if (!stage || !stage.hasModel) return;
    event.preventDefault();
    const scale = computeWheelZoom(stage.getFraming().scale, event.deltaY);
    const updated = stage.setFraming({ scale });
    scheduleFramingSave(updated);
  };

  const onStagePointerDown = (event: PointerEvent): void => {
    const stage = deps.getStage();
    if (event.button !== 0 || !stage?.hasModel) return;
    const { nx, ny } = normalizedCanvasCoords(event.clientX, event.clientY);
    const region =
      typeof stage.handlePointerDown === "function"
        ? stage.handlePointerDown(nx, ny, event.timeStamp || performance.now())
        : "torso";
    stageDrag = {
      x: event.clientX,
      y: event.clientY,
      moved: false,
      region,
      patTriggered: false,
      shiftKey: event.shiftKey,
    };
  };

  canvas.addEventListener("wheel", onStageWheel, { passive: false });
  canvas.addEventListener("pointerdown", onStagePointerDown);
  canvas2d?.addEventListener("wheel", onStageWheel, { passive: false });
  canvas2d?.addEventListener("pointerdown", onStagePointerDown);

  window.addEventListener("pointermove", (event) => {
    const box = windowBox.box();
    const gx = ((event.clientX - box.x) / Math.max(1, box.width)) * 2 - 1;
    const gy = ((event.clientY - box.y) / Math.max(1, box.height)) * 2 - 1;
    const stage = deps.getStage();
    stage?.lookAt(gx, gy);
    stage?.setDesktopCursorDirection?.(gx, -gy);
    updateSilhouetteClickThrough(event.clientX, event.clientY);
    if (!stageDrag || !stage) return;

    if (stageDrag.region === "head" && !stageDrag.shiftKey) {
      const { nx, ny } = normalizedCanvasCoords(event.clientX, event.clientY);
      const reaction = stage.handlePointerMove?.(nx, ny, event.timeStamp || performance.now());
      if (reaction?.kind === "head-pat") {
        stageDrag.patTriggered = true;
        suppressNextStageClick = true;
      }
      return;
    }

    const dx = event.clientX - stageDrag.x;
    const dy = event.clientY - stageDrag.y;
    if (!stageDrag.moved && Math.hypot(dx, dy) < 5) return;
    stageDrag.moved = true;
    suppressNextStageClick = true;
    stageDrag.x = event.clientX;
    stageDrag.y = event.clientY;
    const cur = stage.getFraming();
    const panned = computeDragPan(
      { offsetX: cur.offsetX, offsetY: cur.offsetY },
      dx,
      dy,
      activeStageCanvas().clientHeight || 430,
      cur.scale,
    );
    stage.setFraming(panned);
  });

  const finishStageDrag = (event?: PointerEvent): void => {
    if (!stageDrag) return;
    const drag = stageDrag;
    stageDrag = null;
    const stage = deps.getStage();
    if (drag.moved && stage) {
      scheduleFramingSave(stage.getFraming());
      return;
    }
    if (!stage || !event) return;
    const now = event.timeStamp || performance.now();
    const { nx, ny } = normalizedCanvasCoords(event.clientX, event.clientY);
    if (drag.patTriggered) {
      stage.handlePointerUp?.(nx, ny, now);
      suppressNextStageClick = true;
      return;
    }
    if (drag.region === "cheek") {
      stage.handlePointerUp?.(nx, ny, now);
      if (now - lastCheekTapAt <= 420) {
        lastCheekTapAt = 0;
        stage.triggerPlayfulCheekReaction?.();
      } else {
        lastCheekTapAt = now;
      }
      suppressNextStageClick = true;
      return;
    }
    if (drag.region === "head") {
      const reaction = stage.handlePointerUp?.(nx, ny, now);
      if (reaction) suppressNextStageClick = true;
    }
  };
  window.addEventListener("pointerup", finishStageDrag);
  window.addEventListener("pointercancel", () => finishStageDrag());

  const onStageClick = (): void => {
    if (suppressNextStageClick) {
      suppressNextStageClick = false;
      return;
    }
    if (deps.isQuietMode()) deps.setQuietOneHour(false);
    else if (deps.isAvatarOnly()) {
      deps.setAvatarOnly(false);
      deps.updateStatusPill();
      deps.updateLayout();
      // What waited is what he came for.
      if (deps.isAsking()) return;
    }
    if (deps.isLogOpen()) askInput.focus();
    else if (askForm.hidden) deps.openAsk();
    else deps.closeAsk();
  };
  canvas.addEventListener("click", onStageClick);
  canvas2d?.addEventListener("click", onStageClick);
  document.documentElement.addEventListener("pointerleave", () => deps.getStage()?.lookAt(0, 0));
  importModelBtn.addEventListener("click", () => bridge.importModel());

  function wireEmotePopover(): void {
    const idleSelect = document.getElementById("emote-idle-preset") as HTMLSelectElement | null;
    const grid = document.getElementById("emote-grid");
    const loadClipBtn = document.getElementById("emote-load-clip") as HTMLButtonElement | null;
    const stopClipBtn = document.getElementById("emote-stop-clip") as HTMLButtonElement | null;
    const loopClipBox = document.getElementById("emote-loop-clip") as HTMLInputElement | null;
    const statusEl = document.getElementById("emote-status");
    if (!grid) return;

    if (idleSelect) {
      idleSelect.addEventListener("change", () => {
        const preset = idleSelect.value as IdleLoopPreset;
        deps.getStage()?.setIdleLoopPreset(preset);
        if (statusEl) {
          statusEl.textContent = `At rest: ${idleSelect.selectedOptions[0]?.textContent ?? preset}`;
        }
      });
    }

    const pack = BUILT_IN_EMOTE_PACKS[0];
    if (pack) {
      grid.replaceChildren(
        ...pack.emotes.map((emote) => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "emote-btn";
          btn.textContent = emote.label;
          btn.addEventListener("click", () => {
            const stage = deps.getStage();
            if (!stage) {
              if (statusEl) statusEl.textContent = "She can't move right now: there is no 3D picture of her.";
              return;
            }
            stage.playEmote(emote);
            if (statusEl) statusEl.textContent = emote.label;
          });
          return btn;
        }),
      );
    }

    if (loadClipBtn) {
      loadClipBtn.addEventListener("click", () => {
        loadClipBtn.disabled = true;
        if (statusEl) statusEl.textContent = "Choose a motion file (.vrma or .vmd)…";
        void bridge
          .pickMotionClip()
          .then(async (picked) => {
            if (!picked.ok) {
              if (statusEl) {
                statusEl.textContent = picked.canceled ? "" : (picked.error ?? "That file could not be opened.");
              }
              return;
            }
            const stage = deps.getStage();
            if (!stage) {
              if (statusEl) statusEl.textContent = "She can't move right now: there is no 3D picture of her.";
              return;
            }
            const bytes = decodeBase64Bytes(picked.bytesBase64);
            const result = await stage.playMotionBytes(bytes, {
              name: picked.name,
              format: picked.format,
              loop: loopClipBox?.checked === true,
            });
            if (result.ok) {
              if (stopClipBtn) stopClipBtn.hidden = false;
              if (statusEl) {
                statusEl.textContent = `Playing ${result.name}`;
              }
            } else if (statusEl) {
              statusEl.textContent = result.reason;
            }
          })
          .catch((error: unknown) => {
            if (statusEl) {
              statusEl.textContent = error instanceof Error ? error.message : String(error);
            }
          })
          .finally(() => {
            loadClipBtn.disabled = false;
          });
      });
    }

    if (stopClipBtn) {
      stopClipBtn.addEventListener("click", () => {
        deps.getStage()?.stopMotionClip();
        stopClipBtn.hidden = true;
        if (statusEl) statusEl.textContent = "";
      });
    }
  }

  return {
    syncFramingInputs,
    reportReachGeometry,
    wireEmotePopover,
  };
}
