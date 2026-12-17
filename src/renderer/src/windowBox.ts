import type { Box } from "../../shared/ipc.ts";
import { cropFor, type StageCropState, type StageDrawnSide } from "../../shared/stageCrop.ts";

/** What the tracker reads of the page's window: `window` itself in the app. */
export interface WindowBoxHost {
  innerWidth: number;
  innerHeight: number;
  addEventListener(type: "resize", listener: () => void): void;
}

/**
 * The part of her page that her window shows, in page pixels. On Linux her page keeps one fixed
 * size and the window shows a moving crop of it (`stage:crop` from main); everything the page
 * shows is laid out in this box. In fill mode (no crop, or a crop of mode "fill") the box is the
 * viewport, as it always was.
 *
 * The crop's size comes from main, which alone knows the window's real size. The side her body is
 * drawn on comes from the page (`setDrawn`), the same state that pins her stage to the box's top
 * or bottom, so the box and her body move together in one frame and her body's place on the page
 * never changes. The `drawn` main reports back is never used for the box.
 */
export class WindowBoxTracker {
  private readonly host: WindowBoxHost;
  /** Main's last crop size, already clamped as main clamps it; null in fill mode. */
  private crop: { width: number; height: number } | null = null;
  private drawn: StageDrawnSide = "bottom";
  private readonly sizeListeners: (() => void)[] = [];

  constructor(host: WindowBoxHost) {
    this.host = host;
    // In crop mode the viewport is the fixed page: its resize says nothing about her window.
    host.addEventListener("resize", () => {
      if (this.crop === null) this.emitSizeChange();
    });
  }

  /** null or mode "fill" → the box is the viewport (today). */
  applyCrop(state: StageCropState | null): void {
    const before = this.size();
    if (state === null || state.mode !== "crop") {
      this.crop = null;
    } else {
      const { width, height } = cropFor(state, this.drawn);
      this.crop = { width, height };
    }
    const after = this.size();
    if (after.width !== before.width || after.height !== before.height) this.emitSizeChange();
  }

  /** The side her body is drawn on; moves the box, never fires a size change. */
  setDrawn(drawn: StageDrawnSide): void {
    this.drawn = drawn;
  }

  isCrop(): boolean {
    return this.crop !== null;
  }

  /** Page px: crop → cropFor(acked size, drawn); fill → { x: 0, y: 0, innerWidth, innerHeight }. */
  box(): Box {
    if (this.crop === null) {
      return { x: 0, y: 0, width: this.host.innerWidth, height: this.host.innerHeight };
    }
    return cropFor(this.crop, this.drawn);
  }

  /** The window's size: crop → the acked size; fill → the viewport. */
  size(): { width: number; height: number } {
    if (this.crop === null) {
      return { width: this.host.innerWidth, height: this.host.innerHeight };
    }
    return { width: this.crop.width, height: this.crop.height };
  }

  /** Fires when the window's size changes: fill → the viewport `resize`; crop → a crop with a new size. */
  onSizeChange(listener: () => void): void {
    this.sizeListeners.push(listener);
  }

  private emitSizeChange(): void {
    for (const listener of this.sizeListeners) listener();
  }
}
