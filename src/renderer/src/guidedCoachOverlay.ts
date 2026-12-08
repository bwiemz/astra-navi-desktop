/**
 * GuidedCoach Visual Spotlights, Directional Arrows & Opaque-Canvas Fallback (`EM-5b`).
 *
 * Security & DOM safety invariants:
 * - Strictly zero unsafe HTML parsing sinks.
 * - Every SVG element is constructed exclusively via `document.createElementNS(SVG_NS, ...)`
 *   and `setAttribute(...)` / `replaceChildren(...)`.
 * - Automatically falls back to an opaque `<canvas>` renderer when OS compositor transparency
 *   is unavailable (`compositorTransparent === false`), keeping spotlight framing and directional
 *   arrows crisp and legible without requiring transparent window compositing.
 */

export const SVG_NS = "http://www.w3.org/2000/svg" as const;

export interface CoachOverlayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CoachViewportSize {
  width: number;
  height: number;
}

export interface CoachSpotlightCutout {
  x: number;
  y: number;
  width: number;
  height: number;
  rx: number;
}

export interface CoachArrowGeometry {
  startX: number;
  startY: number;
  controlX: number;
  controlY: number;
  endX: number;
  endY: number;
  pathD: string;
  arrowHeadPoints: string;
  headVertices: readonly [readonly [number, number], readonly [number, number], readonly [number, number]];
}

export type GuidedCoachVisualMode = "inactive" | "svg-transparent" | "opaque-canvas";

export interface GuidedCoachVisualRenderResult {
  mode: GuidedCoachVisualMode;
  hasSpotlightCutout: boolean;
  hasDirectionalArrow: boolean;
  cutout: CoachSpotlightCutout | null;
  arrow: CoachArrowGeometry | null;
}

export interface RenderGuidedCoachVisualsOptions {
  active: boolean;
  viewport: CoachViewportSize;
  targetRect: CoachOverlayRect | null;
  targetVerified: boolean;
  reanchorRequired: boolean;
  cardRect: CoachOverlayRect | null;
  label?: string;
  /** Set `false` when OS compositor transparency is unavailable -> uses opaque `<canvas>` fallback. */
  compositorTransparent?: boolean;
  /** Optional explicit padding around target cutout in px (default `6`). */
  cutoutPaddingPx?: number;
}

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

/** Computes a padded, viewport-clamped spotlight cutout rectangle around `targetRect`. */
export function computeCoachSpotlightCutout(
  targetRect: CoachOverlayRect | null,
  viewport: CoachViewportSize,
  paddingPx = 6,
): CoachSpotlightCutout | null {
  if (!targetRect) return null;
  const vw = Math.max(64, Math.round(viewport.width));
  const vh = Math.max(64, Math.round(viewport.height));
  const pad = clamp(paddingPx, 0, 24);
  const x = clamp(Math.round(targetRect.x - pad), 0, vw - 8);
  const y = clamp(Math.round(targetRect.y - pad), 0, vh - 8);
  const width = clamp(Math.round(targetRect.width + pad * 2), 8, vw - x);
  const height = clamp(Math.round(targetRect.height + pad * 2), 8, vh - y);
  return {
    x,
    y,
    width,
    height,
    rx: Math.min(12, Math.floor(Math.min(width, height) / 4)),
  };
}

/**
 * Computes a clean curved directional arrow from the nearest side of the step card
 * toward the nearest side of the spotlight target cutout.
 */
export function computeCoachArrowGeometry(
  cardRect: CoachOverlayRect | null,
  targetRect: CoachOverlayRect | null,
  viewport: CoachViewportSize,
): CoachArrowGeometry | null {
  if (!cardRect || !targetRect) return null;
  const vw = Math.max(64, viewport.width);
  const vh = Math.max(64, viewport.height);

  const cardCx = cardRect.x + cardRect.width * 0.5;
  const cardCy = cardRect.y + cardRect.height * 0.5;
  const targetCx = targetRect.x + targetRect.width * 0.5;
  const targetCy = targetRect.y + targetRect.height * 0.5;

  const dxCenter = targetCx - cardCx;
  const dyCenter = targetCy - cardCy;
  if (Math.hypot(dxCenter, dyCenter) < 16) return null;

  let startX: number;
  let startY: number;
  let endX: number;
  let endY: number;

  if (Math.abs(dyCenter) >= Math.abs(dxCenter)) {
    if (dyCenter < 0) {
      // Target is above card
      startX = clamp(targetCx, cardRect.x + 24, cardRect.x + cardRect.width - 24);
      startY = cardRect.y - 4;
      endX = targetCx;
      endY = targetRect.y + targetRect.height + 10;
    } else {
      // Target is below card
      startX = clamp(targetCx, cardRect.x + 24, cardRect.x + cardRect.width - 24);
      startY = cardRect.y + cardRect.height + 4;
      endX = targetCx;
      endY = targetRect.y - 10;
    }
  } else if (dxCenter > 0) {
    // Target is right of card
    startX = cardRect.x + cardRect.width + 4;
    startY = clamp(targetCy, cardRect.y + 20, cardRect.y + cardRect.height - 20);
    endX = targetRect.x - 10;
    endY = targetCy;
  } else {
    // Target is left of card
    startX = cardRect.x - 4;
    startY = clamp(targetCy, cardRect.y + 20, cardRect.y + cardRect.height - 20);
    endX = targetRect.x + targetRect.width + 10;
    endY = targetCy;
  }

  startX = clamp(startX, 4, vw - 4);
  startY = clamp(startY, 4, vh - 4);
  endX = clamp(endX, 4, vw - 4);
  endY = clamp(endY, 4, vh - 4);

  const midX = (startX + endX) * 0.5;
  const midY = (startY + endY) * 0.5;
  const segDx = endX - startX;
  const segDy = endY - startY;
  const segLen = Math.max(1, Math.hypot(segDx, segDy));
  const curveOffset = Math.min(28, segLen * 0.14);
  // Subtle perpendicular bend so arrow reads cleanly without crossing the card.
  const perpX = -segDy / segLen;
  const perpY = segDx / segLen;
  const controlX = clamp(midX + perpX * curveOffset, 4, vw - 4);
  const controlY = clamp(midY + perpY * curveOffset, 4, vh - 4);

  // Tangent at quadratic bezier endpoint (t = 1) points from control point to end point.
  const tanX = endX - controlX;
  const tanY = endY - controlY;
  const angle = Math.atan2(tanY, tanX);
  const headLen = 13;
  const spread = 0.48;
  const p1: [number, number] = [round1(endX), round1(endY)];
  const p2: [number, number] = [
    round1(endX - headLen * Math.cos(angle - spread)),
    round1(endY - headLen * Math.sin(angle - spread)),
  ];
  const p3: [number, number] = [
    round1(endX - headLen * Math.cos(angle + spread)),
    round1(endY - headLen * Math.sin(angle + spread)),
  ];

  const sx = round1(startX);
  const sy = round1(startY);
  const cx = round1(controlX);
  const cy = round1(controlY);
  const ex = round1(endX);
  const ey = round1(endY);

  return {
    startX: sx,
    startY: sy,
    controlX: cx,
    controlY: cy,
    endX: ex,
    endY: ey,
    pathD: `M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`,
    arrowHeadPoints: `${p1[0]},${p1[1]} ${p2[0]},${p2[1]} ${p3[0]},${p3[1]}`,
    headVertices: [p1, p2, p3],
  };
}

function createSvgEl(doc: Document, tag: string, attrs: Readonly<Record<string, string>>): SVGElement {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, v);
  }
  return node;
}

function ensureSvgLayer(doc: Document, root: HTMLElement): SVGSVGElement {
  const existing = root.querySelector("#coach-spotlight-svg") as SVGSVGElement | null;
  if (existing) return existing;
  const svg = doc.createElementNS(SVG_NS, "svg") as SVGSVGElement;
  svg.setAttribute("id", "coach-spotlight-svg");
  svg.setAttribute("class", "coach-spotlight-svg");
  svg.setAttribute("aria-hidden", "true");
  root.prepend(svg);
  return svg;
}

function ensureOpaqueCanvas(doc: Document, root: HTMLElement): HTMLCanvasElement {
  const existing = root.querySelector("#coach-opaque-fallback-canvas") as HTMLCanvasElement | null;
  if (existing) return existing;
  const canvas = doc.createElement("canvas");
  canvas.id = "coach-opaque-fallback-canvas";
  canvas.className = "coach-opaque-fallback-canvas";
  canvas.setAttribute("aria-hidden", "true");
  root.prepend(canvas);
  return canvas;
}

/**
 * Renders the SVG spotlight cutout & directional arrow layer strictly via `createElementNS`.
 */
export function renderCoachSpotlightSvg(
  doc: Document,
  root: HTMLElement,
  viewport: CoachViewportSize,
  cutout: CoachSpotlightCutout | null,
  arrow: CoachArrowGeometry | null,
): SVGSVGElement {
  const vw = Math.max(64, Math.round(viewport.width));
  const vh = Math.max(64, Math.round(viewport.height));
  const svg = ensureSvgLayer(doc, root);
  svg.setAttribute("width", String(vw));
  svg.setAttribute("height", String(vh));
  svg.setAttribute("viewBox", `0 0 ${vw} ${vh}`);
  svg.removeAttribute("hidden");
  svg.style.display = "block";

  const children: SVGElement[] = [];
  const defs = createSvgEl(doc, "defs", {});
  const mask = createSvgEl(doc, "mask", {
    id: "coach-spotlight-mask",
    maskUnits: "userSpaceOnUse",
    x: "0",
    y: "0",
    width: String(vw),
    height: String(vh),
  });
  mask.append(
    createSvgEl(doc, "rect", {
      x: "0",
      y: "0",
      width: String(vw),
      height: String(vh),
      fill: "#ffffff",
    }),
  );
  if (cutout) {
    mask.append(
      createSvgEl(doc, "rect", {
        id: "coach-spotlight-cutout-rect",
        x: String(cutout.x),
        y: String(cutout.y),
        width: String(cutout.width),
        height: String(cutout.height),
        rx: String(cutout.rx),
        ry: String(cutout.rx),
        fill: "#000000",
      }),
    );
  }
  defs.append(mask);
  children.push(defs);

  // Semi-transparent dimmer with transparent cutout punched via SVG mask
  children.push(
    createSvgEl(doc, "rect", {
      id: "coach-spotlight-dimmer",
      x: "0",
      y: "0",
      width: String(vw),
      height: String(vh),
      fill: cutout ? "rgba(7, 11, 22, 0.56)" : "rgba(7, 11, 22, 0.24)",
      mask: "url(#coach-spotlight-mask)",
    }),
  );

  if (cutout) {
    children.push(
      createSvgEl(doc, "rect", {
        id: "coach-spotlight-frame",
        x: String(cutout.x),
        y: String(cutout.y),
        width: String(cutout.width),
        height: String(cutout.height),
        rx: String(cutout.rx),
        ry: String(cutout.rx),
        fill: "none",
        stroke: "#38bdf8",
        "stroke-width": "3",
      }),
    );
  }

  if (arrow) {
    const group = createSvgEl(doc, "g", { id: "coach-directional-arrow" });
    group.append(
      createSvgEl(doc, "path", {
        id: "coach-directional-arrow-path",
        d: arrow.pathD,
        fill: "none",
        stroke: "#7dd3fc",
        "stroke-width": "3",
        "stroke-linecap": "round",
      }),
    );
    group.append(
      createSvgEl(doc, "polygon", {
        id: "coach-directional-arrow-head",
        points: arrow.arrowHeadPoints,
        fill: "#38bdf8",
      }),
    );
    children.push(group);
  }

  svg.replaceChildren(...children);
  return svg;
}

/**
 * Renders the opaque-canvas fallback when OS compositor transparency is unavailable (`EM-5b`).
 */
export function renderCoachOpaqueCanvasFallback(
  doc: Document,
  root: HTMLElement,
  viewport: CoachViewportSize,
  cutout: CoachSpotlightCutout | null,
  arrow: CoachArrowGeometry | null,
  label = "",
): HTMLCanvasElement {
  const vw = Math.max(64, Math.round(viewport.width));
  const vh = Math.max(64, Math.round(viewport.height));
  const canvas = ensureOpaqueCanvas(doc, root);
  canvas.width = vw;
  canvas.height = vh;
  canvas.hidden = false;
  canvas.style.display = "block";
  canvas.dataset["opaqueFallback"] = "true";

  let ctx: CanvasRenderingContext2D | null;
  try {
    ctx = canvas.getContext("2d");
  } catch {
    ctx = null;
  }

  if (ctx) {
    // Opaque high-contrast slate backdrop (zero reliance on compositor alpha).
    ctx.fillStyle = "#0b1020";
    ctx.fillRect(0, 0, vw, vh);

    if (cutout) {
      ctx.fillStyle = "#16243d";
      ctx.fillRect(cutout.x, cutout.y, cutout.width, cutout.height);
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = 3;
      ctx.strokeRect(cutout.x, cutout.y, cutout.width, cutout.height);

      if (label) {
        ctx.fillStyle = "#e0f2fe";
        ctx.font = "700 12px sans-serif";
        ctx.fillText(label.slice(0, 64), cutout.x + 8, Math.max(16, cutout.y - 8));
      }
    }

    if (arrow) {
      ctx.beginPath();
      ctx.moveTo(arrow.startX, arrow.startY);
      ctx.quadraticCurveTo(arrow.controlX, arrow.controlY, arrow.endX, arrow.endY);
      ctx.strokeStyle = "#7dd3fc";
      ctx.lineWidth = 3;
      ctx.stroke();

      const [p1, p2, p3] = arrow.headVertices;
      ctx.beginPath();
      ctx.moveTo(p1[0], p1[1]);
      ctx.lineTo(p2[0], p2[1]);
      ctx.lineTo(p3[0], p3[1]);
      ctx.closePath();
      ctx.fillStyle = "#38bdf8";
      ctx.fill();
    }
  }
  return canvas;
}

/**
 * Coordinates SVG spotlight cutout + directional arrow rendering and opaque-canvas fallback
 * on `#coach-overlay-root` with strictly zero unsafe HTML parsing sinks.
 */
export function renderGuidedCoachVisuals(
  root: HTMLElement,
  options: RenderGuidedCoachVisualsOptions,
): GuidedCoachVisualRenderResult {
  const doc = root.ownerDocument;
  const existingSvg = root.querySelector("#coach-spotlight-svg") as SVGSVGElement | null;
  const existingCanvas = root.querySelector("#coach-opaque-fallback-canvas") as HTMLCanvasElement | null;

  if (!options.active) {
    root.dataset["renderMode"] = "inactive";
    root.dataset["fallbackMode"] = "none";
    if (existingSvg) {
      existingSvg.replaceChildren();
      existingSvg.setAttribute("hidden", "");
      existingSvg.style.display = "none";
    }
    if (existingCanvas) {
      existingCanvas.hidden = true;
      existingCanvas.style.display = "none";
    }
    return {
      mode: "inactive",
      hasSpotlightCutout: false,
      hasDirectionalArrow: false,
      cutout: null,
      arrow: null,
    };
  }

  const groundedTarget =
    options.targetRect && options.targetVerified && !options.reanchorRequired
      ? options.targetRect
      : null;
  const cutout = computeCoachSpotlightCutout(
    groundedTarget,
    options.viewport,
    options.cutoutPaddingPx ?? 6,
  );
  const arrow = computeCoachArrowGeometry(options.cardRect, cutout ?? groundedTarget, options.viewport);
  const useOpaqueFallback = options.compositorTransparent === false;

  if (useOpaqueFallback) {
    root.dataset["renderMode"] = "opaque-canvas";
    root.dataset["fallbackMode"] = "opaque-canvas";
    if (existingSvg) {
      existingSvg.replaceChildren();
      existingSvg.setAttribute("hidden", "");
      existingSvg.style.display = "none";
    }
    renderCoachOpaqueCanvasFallback(
      doc,
      root,
      options.viewport,
      cutout,
      arrow,
      options.label ?? "",
    );
    return {
      mode: "opaque-canvas",
      hasSpotlightCutout: cutout !== null,
      hasDirectionalArrow: arrow !== null,
      cutout,
      arrow,
    };
  }

  root.dataset["renderMode"] = "svg-transparent";
  root.dataset["fallbackMode"] = "none";
  if (existingCanvas) {
    existingCanvas.hidden = true;
    existingCanvas.style.display = "none";
  }
  renderCoachSpotlightSvg(doc, root, options.viewport, cutout, arrow);
  return {
    mode: "svg-transparent",
    hasSpotlightCutout: cutout !== null,
    hasDirectionalArrow: arrow !== null,
    cutout,
    arrow,
  };
}
