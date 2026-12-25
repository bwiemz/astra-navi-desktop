import {
  evaluateLayeredSpritePose,
  SafeAssetPathSchema,
  type Avatar2DDriveState,
  type Avatar2DRenderer,
  type EvaluatedSpriteLayer,
  type LayeredSpriteRigManifest,
} from "../../shared/avatar2d.ts";
import { STAGE_FRAME } from "../../shared/spatialStage.ts";

/** Where her feet are, from the top of the canvas (0 to 1). */
const FEET_LINE = 1 - STAGE_FRAME.feet / STAGE_FRAME.height;

/**
 * Zero-WebGL 2D Canvas Layered-Sprite / PNGTuber Renderer (`Avatar2DRenderer`).
 *
 * Designed for low-power laptops, GPU-yield during gaming/heavy inference (`A-7`),
 * virtual machines, or users who choose open MIT 2D sprite rigs.
 * Always draws onto a dedicated 2D canvas (`#stage-2d`) — NEVER calling `getContext("2d")`
 * on the WebGL `#stage` canvas — with real `HTMLImageElement` loading and live blink,
 * visemes, gaze, parallax, and mood updates.
 */

export interface Canvas2DContextLike {
  clearRect(x: number, y: number, w: number, h: number): void;
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(angleRad: number): void;
  scale(x: number, y: number): void;
  drawImage(image: unknown, dx: number, dy: number, dw: number, dh: number): void;
  globalAlpha: number;
  // Optional primitive drawing methods used only by the procedural 2D fallback silhouette.
  beginPath?(): void;
  closePath?(): void;
  arc?(x: number, y: number, r: number, startAngle: number, endAngle: number): void;
  ellipse?(
    x: number,
    y: number,
    rx: number,
    ry: number,
    rot: number,
    startAngle: number,
    endAngle: number,
  ): void;
  moveTo?(x: number, y: number): void;
  lineTo?(x: number, y: number): void;
  fill?(): void;
  stroke?(): void;
  fillStyle?: string | object;
  strokeStyle?: string | object;
  lineWidth?: number;
  lineCap?: "butt" | "round" | "square";
  canvas?: { width: number; height: number };
}

export interface BrowserImageLike {
  src: string;
  decoding?: string;
  complete?: boolean;
  naturalWidth?: number;
  onload: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
}

export interface Canvas2DElementLike {
  id?: string;
  getContext?(contextId: "2d"): unknown;
}

export interface BrowserImageLoaderOptions {
  /** Base URL used to resolve relative sprite paths (e.g. `astranavi://model/1/` or `astranavi://app/avatar2d/`). */
  baseUrl?: string;
  /** Per-image load timeout in milliseconds (default: 8000). */
  timeoutMs?: number;
  /** Optional Image constructor override for deterministic DOM tests. */
  ImageCtor?: new () => BrowserImageLike;
}

/**
 * Resolves a validated relative 2D sprite layer path against a safe local/app `baseUrl`.
 * Rejects path traversal and disallowed schemes before creating an `HTMLImageElement`.
 */
export function resolveSafeSpriteAssetUrl(assetPath: string, baseUrl?: string): string {
  const checked = SafeAssetPathSchema.parse(assetPath.trim().replace(/\\/g, "/"));
  const encodedRel = checked
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  if (!baseUrl) return encodedRel;
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  try {
    const baseParsed = new URL(normalizedBase);
    const resolved = new URL(encodedRel, baseParsed);
    if (resolved.origin !== baseParsed.origin && resolved.protocol !== baseParsed.protocol) {
      throw new Error("Resolved 2D sprite asset URL escaped allowed base origin.");
    }
    return resolved.toString();
  } catch {
    // Support relative URL bases (e.g. `/avatar2d/`) cleanly when running in browser/happy-dom.
    return `${normalizedBase}${encodedRel}`;
  }
}

/**
 * Creates a real browser `HTMLImageElement` loader for 2D layered-sprite rigs.
 * Falls back gracefully to metadata stubs only in headless Node environments lacking `Image`.
 */
export function createBrowserImageAssetLoader(
  options: BrowserImageLoaderOptions = {},
): (assetPath: string) => Promise<unknown> {
  const timeoutMs = Math.max(500, Math.min(30_000, options.timeoutMs ?? 8000));
  const globalImage = (globalThis as unknown as { Image?: new () => BrowserImageLike }).Image;
  const ImageCtor =
    options.ImageCtor ??
    (typeof globalImage === "function" ? globalImage : undefined);

  return async (assetPath: string): Promise<unknown> => {
    const resolvedUrl = resolveSafeSpriteAssetUrl(assetPath, options.baseUrl);
    if (!ImageCtor) {
      return { src: resolvedUrl };
    }
    return new Promise<BrowserImageLike | null>((resolve) => {
      const img = new ImageCtor();
      let settled = false;
      const finish = (value: BrowserImageLike | null): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        img.onload = null;
        img.onerror = null;
        resolve(value);
      };
      const timer =
        typeof setTimeout === "function"
          ? setTimeout(() => finish(null), timeoutMs)
          : null;
      img.decoding = "async";
      img.onload = () => finish(img);
      img.onerror = () => finish(null);
      img.src = resolvedUrl;
      if (img.complete && (img.naturalWidth ?? 0) > 0) {
        finish(img);
      }
    });
  };
}

/** Safely obtains a 2D rendering context from a dedicated 2D canvas (never from `#stage`). */
export function acquireDedicated2DContext(
  canvas: Canvas2DElementLike | null | undefined,
): Canvas2DContextLike | null {
  if (!canvas || typeof canvas.getContext !== "function") return null;
  if (canvas.id === "stage") {
    // Guardrail: `#stage` owns the WebGL context; never call `getContext("2d")` on it.
    return null;
  }
  return canvas.getContext("2d") as Canvas2DContextLike | null;
}

function moodAccentColor(mood: Avatar2DDriveState["mood"]): string {
  switch (mood) {
    case "happy":
      return "#ffe27a";
    case "excited":
      return "#ff6fa3";
    case "thinking":
      return "#59c8f5";
    case "surprised":
      return "#c9b8ff";
    case "worried":
      return "#ffc2a1";
    case "smug":
      return "#a6ecc4";
    case "sad":
      return "#b9c4e8";
    default:
      return "#8be3ff";
  }
}

/**
 * Draws a lightweight zero-WebGL procedural 2D companion silhouette onto `#stage-2d` when
 * GPU-yield 2D mode is activated without an imported `rig.json` sprite sheet.
 * Reflects live blink, vowel mouth opening, eye gaze, head tilt, and mood color.
 */
export function drawProcedural2DCompanion(
  ctx: Canvas2DContextLike,
  width: number,
  height: number,
  state: Avatar2DDriveState,
): void {
  const w = Math.max(64, width);
  const h = Math.max(64, height);
  ctx.clearRect(0, 0, w, h);
  if (!ctx.beginPath || !ctx.arc || !ctx.fill || !ctx.stroke) return;

  const cx = w * 0.5 + (state.parallax?.offsetX ?? 0) * w * 0.14;
  const r = Math.min(w * 0.3, h * 0.19);
  const cy = h * FEET_LINE - r - (state.parallax?.offsetY ?? 0) * h * 0.1 + (state.cue?.nodDrive ?? 0) * 5;
  const tiltRad = (((state.cue?.headTiltDeg ?? 0) * 0.6) * Math.PI) / 180;
  const openMouth = Math.max(
    state.visemes.A,
    state.visemes.O * 0.85,
    state.visemes.E * 0.7,
    state.visemes.I * 0.55,
    state.visemes.U * 0.5,
  );
  const eyeScaleY = Math.max(0.08, 1 - Math.max(0, Math.min(1, state.blink)));
  const gx = Math.max(-1, Math.min(1, state.gazeX)) * r * 0.14;
  const gy = -Math.max(-1, Math.min(1, state.gazeY)) * r * 0.1;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(tiltRad);

  // Subtle holographic halo / body silhouette
  ctx.globalAlpha = 0.96;
  ctx.fillStyle = moodAccentColor(state.mood);
  ctx.strokeStyle = "#1b1f3b";
  ctx.lineWidth = Math.max(2, r * 0.055);
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  // Eyes (with live blink scaleY and gaze tracking)
  ctx.fillStyle = "#1b1f3b";
  const eyeOffsetX = r * 0.32;
  const eyeY = -r * 0.08 + gy;
  const eyeRx = r * 0.11;
  const eyeRy = Math.max(1.5, r * 0.17 * eyeScaleY);
  for (const dir of [-1, 1]) {
    ctx.save();
    ctx.translate(dir * eyeOffsetX + gx, eyeY);
    ctx.beginPath();
    if (ctx.ellipse) {
      ctx.ellipse(0, 0, eyeRx, eyeRy, 0, 0, Math.PI * 2);
    } else {
      ctx.arc(0, 0, eyeRy, 0, Math.PI * 2);
    }
    ctx.fill();
    ctx.restore();
  }

  // Mouth (live viseme opening)
  ctx.beginPath();
  if (openMouth > 0.1 && ctx.ellipse) {
    ctx.fillStyle = "#1b1f3b";
    ctx.ellipse(gx * 0.35, r * 0.28, r * 0.14, Math.max(2, r * 0.15 * openMouth), 0, 0, Math.PI * 2);
    ctx.fill();
  } else if (ctx.moveTo && ctx.lineTo) {
    ctx.lineCap = "round";
    ctx.moveTo(-r * 0.14 + gx * 0.35, r * 0.27);
    ctx.lineTo(r * 0.14 + gx * 0.35, r * 0.27);
    ctx.stroke();
  }

  ctx.restore();
}

export class Canvas2DAvatarRenderer implements Avatar2DRenderer {
  readonly kind = "layered-sprite" as const;
  private manifest: LayeredSpriteRigManifest | null = null;
  private readonly ctx: Canvas2DContextLike | null;
  private readonly assetCache = new Map<string, unknown>();
  private readonly loadAsset: (assetPath: string) => Promise<unknown>;
  private lastLayers: EvaluatedSpriteLayer[] = [];
  private lastState: Avatar2DDriveState | null = null;
  private loadedAssetCount = 0;

  constructor(
    options: {
      canvas?: Canvas2DElementLike | null;
      ctx?: Canvas2DContextLike | null;
      baseUrl?: string;
      loadAsset?: (assetPath: string) => Promise<unknown>;
    } = {},
  ) {
    this.ctx = options.ctx ?? acquireDedicated2DContext(options.canvas);
    this.loadAsset =
      options.loadAsset ??
      createBrowserImageAssetLoader({ baseUrl: options.baseUrl });
  }

  async load(manifest: LayeredSpriteRigManifest): Promise<void> {
    this.manifest = manifest;
    const needed = new Set<string>(manifest.layers.map((l) => l.asset));
    for (const v of Object.values(manifest.visemeAssets)) if (v) needed.add(v);
    if (manifest.blinkEyeAsset) needed.add(manifest.blinkEyeAsset);
    for (const m of Object.values(manifest.moodOverlays)) if (m) needed.add(m);

    await Promise.all(
      [...needed].map(async (assetPath) => {
        if (!this.assetCache.has(assetPath)) {
          const loaded = await this.loadAsset(assetPath);
          if (loaded !== null && loaded !== undefined) {
            this.assetCache.set(assetPath, loaded);
          }
        }
      }),
    );
    this.loadedAssetCount = this.assetCache.size;
  }

  renderFrame(state: Avatar2DDriveState): void {
    this.lastState = {
      ...state,
      visemes: { ...state.visemes },
      ...(state.parallax ? { parallax: { ...state.parallax } } : {}),
      ...(state.cue ? { cue: { ...state.cue } } : {}),
    };
    if (!this.manifest) {
      if (this.ctx) {
        const cw = this.ctx.canvas?.width || 280;
        const ch = this.ctx.canvas?.height || 430;
        drawProcedural2DCompanion(this.ctx, cw, ch, state);
      }
      return;
    }
    const layers = evaluateLayeredSpritePose(this.manifest, state);
    this.lastLayers = layers;
    if (!this.ctx) return;

    const mw = this.manifest.width;
    const mh = this.manifest.height;
    const cw = this.ctx.canvas?.width || mw;
    const ch = this.ctx.canvas?.height || mh;
    this.ctx.clearRect(0, 0, cw, ch);

    // The picture stands where the 3D character stands: her height, her feet on the ring.
    const bodyHeight = (ch * STAGE_FRAME.bodyHeight) / STAGE_FRAME.height;
    const fitScale = cw > 0 && ch > 0 ? Math.min(cw / mw, bodyHeight / mh) : 1;
    const offsetX = (cw - mw * fitScale) * 0.5;
    const offsetY = ch * FEET_LINE - mh * fitScale;

    this.ctx.save();
    this.ctx.translate(offsetX, offsetY);
    this.ctx.scale(fitScale, fitScale);

    for (const layer of layers) {
      const spec = this.manifest.layers.find((l) => l.id === layer.id);
      const ax = (spec?.anchorX ?? 0.5) * mw;
      const ay = (spec?.anchorY ?? 0.5) * mh;
      const img = this.assetCache.get(layer.asset);
      this.ctx.save();
      this.ctx.globalAlpha = layer.opacity;
      this.ctx.translate(ax + layer.translateX, ay + layer.translateY);
      this.ctx.rotate((layer.rotateDeg * Math.PI) / 180);
      this.ctx.scale(layer.scale, layer.scale);
      if (img) {
        this.ctx.drawImage(img, -ax, -ay, mw, mh);
      }
      this.ctx.restore();
    }

    this.ctx.restore();
  }

  lastEvaluatedLayers(): readonly EvaluatedSpriteLayer[] {
    return this.lastLayers;
  }

  lastDriveState(): Avatar2DDriveState | null {
    return this.lastState;
  }

  getLoadedAssetCount(): number {
    return this.loadedAssetCount;
  }

  async dispose(): Promise<void> {
    this.assetCache.clear();
    this.manifest = null;
    this.lastLayers = [];
    this.lastState = null;
    this.loadedAssetCount = 0;
  }
}
