import type { AichanBridge } from "../../../shared/ipc.ts";
import {
  deserializeMagneticChatState,
  MagneticChatController,
} from "../magneticChat.ts";
import type { WindowBoxTracker } from "../windowBox.ts";

/** Her window at most this tall is short: the log's message box steps aside for a question. */
const SHORT_WINDOW_PX = 760;

/** Writes the box to the page: whether her window is short; in crop mode also its place and size. */
export function renderWindowBoxDom(
  windowBox: WindowBoxTracker,
  windowBoxElement: HTMLElement,
): void {
  if (windowBox.size().height <= SHORT_WINDOW_PX) {
    document.body.dataset["windowShort"] = "true";
  } else {
    delete document.body.dataset["windowShort"];
  }
  const { style } = windowBoxElement;
  if (!windowBox.isCrop()) {
    for (const name of ["left", "top", "width", "height", "--window-height"]) {
      style.removeProperty(name);
    }
    return;
  }
  const box = windowBox.box();
  style.left = `${box.x}px`;
  style.top = `${box.y}px`;
  style.width = `${box.width}px`;
  style.height = `${box.height}px`;
  style.setProperty("--window-height", `${box.height}px`);
}

/** Her stage, in the window box's coordinates (the magnetic chat's). */
export function computeStageRectInBox(
  canvas: HTMLCanvasElement,
  windowBox: WindowBoxTracker,
): { x: number; y: number; width: number; height: number } {
  const rect = canvas.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    const box = windowBox.box();
    return {
      x: Math.round(rect.left - box.x),
      y: Math.round(rect.top - box.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }
  const size = windowBox.size();
  const winW = Math.max(280, size.width || 760);
  const winH = Math.max(430, size.height || 820);
  return { x: Math.max(0, winW - 280), y: Math.max(0, winH - 430), width: 280, height: 430 };
}

export function computeViewportWorkAreas(
  windowBox: WindowBoxTracker,
): { id: string; x: number; y: number; width: number; height: number }[] {
  const size = windowBox.size();
  const width = Math.max(320, size.width || 1280);
  const height = Math.max(430, size.height || 820);
  return [{ id: "viewport", x: 0, y: 0, width, height }];
}

export interface MagneticChatPanelController {
  init(rawSaved?: unknown): void;
  applyToPanel(): void;
  isDragging(): boolean;
}

export function createMagneticChatPanelController(ctx: {
  bridge: AichanBridge;
  logPanel: HTMLElement;
  canvas: HTMLCanvasElement;
  windowBox: WindowBoxTracker;
}): MagneticChatPanelController {
  const { bridge, logPanel, canvas, windowBox } = ctx;
  let magneticChat: MagneticChatController | null = null;
  let magneticDragActive = false;
  let magneticDragPointerId: number | null = null;

  const applyToPanel = (): void => {
    if (!magneticChat) return;
    const snap = magneticChat.snapshot();
    logPanel.dataset["magneticMode"] = snap.mode;
    logPanel.dataset["magneticEdge"] = snap.snappedEdge ?? "";
    if (snap.previewEdge) {
      logPanel.dataset["magneticPreviewEdge"] = snap.previewEdge;
    } else {
      delete logPanel.dataset["magneticPreviewEdge"];
    }
    if (snap.mode === "detached" || snap.dragging) {
      logPanel.style.left = `${snap.drawerBounds.x}px`;
      logPanel.style.top = `${snap.drawerBounds.y}px`;
      logPanel.style.width = `${snap.drawerBounds.width}px`;
      logPanel.style.right = "auto";
      logPanel.style.bottom = "auto";
    } else {
      logPanel.style.left = "";
      logPanel.style.top = "";
      logPanel.style.width = "";
      logPanel.style.right = "";
      logPanel.style.bottom = "";
    }
  };

  const init = (rawSaved?: unknown): void => {
    const restored = deserializeMagneticChatState(rawSaved ?? null);
    const drawerW = logPanel.offsetWidth > 0 ? logPanel.offsetWidth : 340;
    const drawerH = logPanel.offsetHeight > 0 ? logPanel.offsetHeight : 420;
    magneticChat = new MagneticChatController({
      stageBounds: computeStageRectInBox(canvas, windowBox),
      drawerSize: { width: drawerW, height: drawerH },
      workAreas: computeViewportWorkAreas(windowBox),
      restored,
    });
    applyToPanel();
  };

  const logHead = logPanel.querySelector<HTMLElement>(".log-head");
  logHead?.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || (event.target as Element | null)?.closest("button")) return;
    if (!magneticChat) init();
    magneticDragActive = true;
    magneticDragPointerId = event.pointerId;
    magneticChat?.beginDrag(
      event.clientX,
      event.clientY,
      event.timeStamp || performance.now(),
    );
    applyToPanel();
  });
  window.addEventListener("pointermove", (event) => {
    if (!magneticDragActive || !magneticChat) return;
    if (magneticDragPointerId !== null && event.pointerId !== magneticDragPointerId) return;
    magneticChat.updateDrag(
      event.clientX,
      event.clientY,
      event.timeStamp || performance.now(),
      computeStageRectInBox(canvas, windowBox),
      computeViewportWorkAreas(windowBox),
    );
    applyToPanel();
  });
  const finishMagneticDrag = (event: PointerEvent): void => {
    if (!magneticDragActive || !magneticChat) return;
    if (magneticDragPointerId !== null && event.pointerId !== magneticDragPointerId) return;
    magneticDragActive = false;
    magneticDragPointerId = null;
    magneticChat.endDrag(
      computeStageRectInBox(canvas, windowBox),
      computeViewportWorkAreas(windowBox),
    );
    applyToPanel();
    bridge.saveMagneticChatState?.(magneticChat.serialize());
  };
  window.addEventListener("pointerup", finishMagneticDrag);
  window.addEventListener("pointercancel", finishMagneticDrag);
  windowBox.onSizeChange(() => {
    if (!magneticChat) return;
    magneticChat.onStageMoved(
      computeStageRectInBox(canvas, windowBox),
      computeViewportWorkAreas(windowBox),
    );
    applyToPanel();
  });

  return { init, applyToPanel, isDragging: () => magneticDragActive };
}
