import type { Avatar2DDriveState, LayeredSpriteRigManifest } from "../../../shared/avatar2d.ts";
import type { Mood } from "../../../shared/ipc.ts";
import type { VisemeWeights } from "../../../shared/visemes.ts";
import { getBundledYield2DOptions } from "../bundled2dRig.ts";
import {
  acquireDedicated2DContext,
  Canvas2DAvatarRenderer,
  createBrowserImageAssetLoader,
  type BrowserImageLike,
  type Canvas2DContextLike,
} from "../canvas2dStage.ts";
import type { MusicReactiveFrame } from "../spatialStage.ts";
import { createCanvas2DLayer, type StageLayer, type StageLayerManager } from "../stageLayers.ts";
import type {
  Rig,
  StageAudioCueSmoothed,
  StageParalinguisticState,
  StageWebcamParallax,
  StageYield2DOptions,
  StageYield2DStatus,
} from "./types.ts";

export function decodePortraitSnapshotDataUrl(dataUrl: string): Promise<unknown | null> {
  if (!dataUrl || !dataUrl.startsWith("data:image/")) {
    return Promise.resolve(null);
  }
  const globalImage = (globalThis as unknown as { Image?: new () => BrowserImageLike }).Image;
  if (typeof globalImage !== "function") {
    return Promise.resolve({ src: dataUrl });
  }
  return new Promise<unknown | null>((resolve) => {
    const img = new globalImage();
    let settled = false;
    const finish = (value: unknown | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(value);
    };
    const timer =
      typeof setTimeout === "function" ? setTimeout(() => finish(null), 2000) : null;
    img.decoding = "async";
    img.onload = () => finish((img.naturalWidth ?? 1) > 0 ? img : null);
    img.onerror = () => finish(null);
    img.src = dataUrl;
    if (img.complete && (img.naturalWidth ?? 0) > 0) {
      finish(img);
    }
  });
}

export function build2DDriveStateFromStage(params: {
  thinking: boolean;
  mood: Mood;
  rig: Rig | null;
  fallbackMouthOpen: number;
  currentBlink: number;
  eyeGaze: { x: number; y: number };
  webcamParallax: StageWebcamParallax;
  attention: number;
  audioCueSmoothed: StageAudioCueSmoothed;
  speechCueBoost: { eyebrowRaise: number; headTiltDeg: number };
  paralinguistic: StageParalinguisticState;
  touchSquishDeg: number;
  lastMusicFrame: MusicReactiveFrame | null;
  talkLevel: number;
}): Avatar2DDriveState {
  const mood: Mood = params.thinking && params.mood === "neutral" ? "thinking" : params.mood;
  const weights = params.rig?.visemeWeights;
  const hasLiveViseme =
    weights !== undefined &&
    (weights.A > 0.015 ||
      weights.I > 0.015 ||
      weights.U > 0.015 ||
      weights.E > 0.015 ||
      weights.O > 0.015);
  const visemes: VisemeWeights = hasLiveViseme
    ? { ...weights }
    : {
        A: Math.min(1, params.fallbackMouthOpen * 0.85),
        I: 0,
        U: 0,
        E: 0,
        O: Math.min(1, params.fallbackMouthOpen * 0.45),
      };
  return {
    mood,
    visemes,
    blink: Math.max(0, Math.min(1, params.currentBlink)),
    gazeX: params.eyeGaze.x,
    gazeY: params.eyeGaze.y,
    parallax: { ...params.webcamParallax },
    cue: {
      eyebrowRaise: Math.max(
        params.attention * 0.35,
        params.audioCueSmoothed.eyebrowRaise * 0.55,
        params.speechCueBoost.eyebrowRaise,
      ),
      headTiltDeg:
        params.paralinguistic.headTiltDeg +
        params.audioCueSmoothed.headTiltDeg * 0.45 +
        params.speechCueBoost.headTiltDeg +
        params.touchSquishDeg * 0.4,
      nodDrive: Math.max(params.lastMusicFrame?.beatPulse ?? 0, params.audioCueSmoothed.nodDrive),
      emphasis: params.talkLevel,
      postureEnergy: params.paralinguistic.energyScale,
    },
  };
}

export interface StageYield2DHost {
  readonly canvas: HTMLCanvasElement;
  readonly canvas2d: HTMLCanvasElement | null;
  readonly layers: StageLayerManager;
  getRig: () => Rig | null;
  isGpuYieldedTo2D: () => boolean;
  setGpuYieldedTo2D: (yielded: boolean) => void;
  syncPhysicsPauseState: () => void;
  step2DFrame: (dt: number) => void;
  canRunLoop: () => boolean;
  scheduleImmediateTick: () => void;
  clearLast2DFrameAt: () => void;
  /** Invoked when switching into 2D yield mode so WebGL resources/buffers can be released. Returns approximate freed bytes. */
  releaseGpuResources?: () => number;
  /** Invoked when restoring 3D rendering so WebGL buffers can be resized back to active dimensions. */
  restoreGpuResources?: () => void;
  stir: () => void;
}

/**
 * Manages GPU-yield 2D fallback rendering (`A-7`), Studio VRAM context-yield leases (`EM-9`),
 * `#stage-2d` canvas visibility/sizing, and 2D sprite rig mounting.
 */
export class StageYield2DController {
  private readonly host: StageYield2DHost;
  private readonly studioContextYieldLeases = new Set<string>();
  private studioYieldOwnedGpu2D = false;
  private studioYieldReason: string | null = null;
  private yield2DRenderer: Canvas2DAvatarRenderer | null = null;
  private yield2DCtx: Canvas2DContextLike | null = null;
  private yield2DPortraitImage: unknown | null = null;
  private yield2DCachedPortraitDataUrl: string | null = null;
  private yield2DSource: StageYield2DStatus["source"] = "none";
  private yield2DManifestName: string | null = null;

  constructor(host: StageYield2DHost) {
    this.host = host;
  }

  getStatus(): StageYield2DStatus {
    return {
      yielded: this.host.isGpuYieldedTo2D(),
      source: this.yield2DSource,
      manifestName: this.yield2DManifestName,
      loadedAssets: this.yield2DRenderer?.getLoadedAssetCount() ?? 0,
    };
  }

  sync2DCanvasBackingSize(): void {
    const canvas2d = this.host.canvas2d;
    if (!canvas2d) return;
    const w = canvas2d.clientWidth || this.host.canvas.clientWidth || 280;
    const h = canvas2d.clientHeight || this.host.canvas.clientHeight || 430;
    if (w > 0 && h > 0 && (canvas2d.width !== w || canvas2d.height !== h)) {
      canvas2d.width = w;
      canvas2d.height = h;
    }
  }

  setCanvasVisibilityForMode(show2D: boolean): void {
    if (this.host.canvas2d) {
      this.host.canvas2d.hidden = !show2D;
    }
    if (
      typeof this.host.canvas === "object" &&
      this.host.canvas !== null &&
      "hidden" in this.host.canvas
    ) {
      this.host.canvas.hidden = show2D && this.host.canvas2d !== null;
    }
  }

  async yieldGpuTo2D(
    options: StageYield2DOptions = {},
  ): Promise<{ yielded: true; mode: "2d-sprite"; webglPaused: true }> {
    const rig = this.host.getRig();
    // Capture an optional 2D portrait snapshot BEFORE hiding the WebGL canvas (zero extra WebGL
    // draw calls) so we have a graceful visual fallback if a 2D manifest ever fails to load.
    if (!this.host.isGpuYieldedTo2D() && rig && rig.kind !== "sprite2d") {
      try {
        if (typeof this.host.canvas.toDataURL === "function") {
          const captured = this.host.canvas.toDataURL("image/png");
          if (typeof captured === "string" && captured.startsWith("data:image/")) {
            this.yield2DCachedPortraitDataUrl = captured;
          }
        }
      } catch {
        // Ignore tainted or headless canvas snapshot errors cleanly.
      }
    }

    this.host.setGpuYieldedTo2D(true);
    this.host.syncPhysicsPauseState();
    this.sync2DCanvasBackingSize();
    this.setCanvasVisibilityForMode(true);
    if (rig?.kind !== "sprite2d") {
      this.host.releaseGpuResources?.();
    }

    if (rig?.kind !== "sprite2d") {
      if (this.yield2DRenderer) {
        await this.yield2DRenderer.dispose();
        this.yield2DRenderer = null;
      }
      this.yield2DPortraitImage = null;
      this.yield2DSource = "none";
      this.yield2DManifestName = null;

      const ctx =
        options.ctx !== undefined ? options.ctx : acquireDedicated2DContext(this.host.canvas2d);
      this.yield2DCtx = ctx;

      let resolvedManifest = options.manifest;
      let resolvedLoadAsset = options.loadAsset;
      if (!resolvedManifest) {
        try {
          const bundled = getBundledYield2DOptions();
          resolvedManifest = bundled.manifest;
          if (!resolvedLoadAsset && !options.baseUrl) {
            resolvedLoadAsset = bundled.loadAsset;
          }
        } catch (error) {
          console.warn("[stage] bundled sample-2d-rig unavailable; using fallback:", error);
        }
      }

      let loadedManifestRenderer: Canvas2DAvatarRenderer | null = null;
      if (resolvedManifest) {
        const candidate = new Canvas2DAvatarRenderer({
          ctx,
          baseUrl: options.baseUrl,
          loadAsset: resolvedLoadAsset,
        });
        try {
          await candidate.load(resolvedManifest);
          if (candidate.getLoadedAssetCount() > 0) {
            loadedManifestRenderer = candidate;
            this.yield2DSource = "manifest";
            this.yield2DManifestName = resolvedManifest.name;
          } else {
            await candidate.dispose();
          }
        } catch (error) {
          console.warn("[stage] 2D yield rig failed to load; falling back:", error);
          await candidate.dispose();
        }
      }

      if (loadedManifestRenderer) {
        this.yield2DRenderer = loadedManifestRenderer;
      } else {
        // Fallback 1: cached 2D avatar portrait snapshot (when available and decodable).
        const snapshotUrl =
          options.portraitSnapshot !== undefined
            ? options.portraitSnapshot
            : this.yield2DCachedPortraitDataUrl;
        const portraitImg = snapshotUrl ? await decodePortraitSnapshotDataUrl(snapshotUrl) : null;
        if (portraitImg) {
          this.yield2DPortraitImage = portraitImg;
          this.yield2DSource = "portrait-snapshot";
          this.yield2DRenderer = null;
        } else {
          // Fallback 2 (last resort): lightweight zero-WebGL procedural 2D companion.
          this.yield2DRenderer = new Canvas2DAvatarRenderer({ ctx });
          this.yield2DSource = "procedural";
        }
      }
    }

    // Draw one immediate 2D frame so `#stage-2d` is never blank on transition.
    this.host.step2DFrame(1 / 30);
    if (this.host.canRunLoop()) {
      this.host.scheduleImmediateTick();
    }
    return { yielded: true, mode: "2d-sprite", webglPaused: true };
  }

  restoreGpuFrom2D(): { yielded: false; webglPaused: boolean } {
    const rig = this.host.getRig();
    if (!this.host.isGpuYieldedTo2D()) {
      return { yielded: false, webglPaused: rig?.kind === "sprite2d" };
    }
    this.host.setGpuYieldedTo2D(false);
    if (this.yield2DRenderer) {
      void this.yield2DRenderer.dispose();
      this.yield2DRenderer = null;
    }
    this.yield2DCtx = null;
    this.yield2DPortraitImage = null;
    this.yield2DSource = "none";
    this.yield2DManifestName = null;
    const still2D = rig?.kind === "sprite2d";
    this.setCanvasVisibilityForMode(still2D);
    if (!still2D) {
      this.host.restoreGpuResources?.();
    }
    this.host.syncPhysicsPauseState();
    this.host.clearLast2DFrameAt();
    this.host.stir();
    if (this.host.canRunLoop()) {
      this.host.scheduleImmediateTick();
    }
    return { yielded: false, webglPaused: still2D };
  }

  createStageContextYieldHandle(): {
    acquire: (
      sessionId: string,
      reason?: string,
      yieldOptions?: StageYield2DOptions,
    ) => Promise<{ yielded: true; webglPaused: true; activeSessions: string[] }>;
    release: (sessionId: string) => {
      yielded: boolean;
      webglPaused: boolean;
      activeSessions: string[];
    };
    releaseAll: () => { yielded: boolean; webglPaused: boolean; activeSessions: string[] };
    status: () => {
      active: boolean;
      mainStageYielded: boolean;
      activeSessions: string[];
      reason: string | null;
    };
  } {
    return {
      acquire: async (
        sessionId: string,
        reason = "avatar-studio-open",
        yieldOptions?: StageYield2DOptions,
      ): Promise<{ yielded: true; webglPaused: true; activeSessions: string[] }> => {
        const id = sessionId.trim() || "studio-default";
        this.studioContextYieldLeases.add(id);
        this.studioYieldReason = reason;
        if (!this.host.isGpuYieldedTo2D()) {
          this.studioYieldOwnedGpu2D = true;
          await this.yieldGpuTo2D(yieldOptions ?? getBundledYield2DOptions());
        }
        return {
          yielded: true,
          webglPaused: true,
          activeSessions: [...this.studioContextYieldLeases],
        };
      },
      release: (
        sessionId: string,
      ): { yielded: boolean; webglPaused: boolean; activeSessions: string[] } => {
        const id = sessionId.trim() || "studio-default";
        this.studioContextYieldLeases.delete(id);
        if (this.studioContextYieldLeases.size === 0) {
          this.studioYieldReason = null;
          if (this.studioYieldOwnedGpu2D) {
            this.studioYieldOwnedGpu2D = false;
            const restored = this.restoreGpuFrom2D();
            return {
              yielded: restored.yielded,
              webglPaused: restored.webglPaused,
              activeSessions: [],
            };
          }
        }
        return {
          yielded: this.host.isGpuYieldedTo2D(),
          webglPaused:
            this.host.isGpuYieldedTo2D() || this.host.getRig()?.kind === "sprite2d",
          activeSessions: [...this.studioContextYieldLeases],
        };
      },
      releaseAll: (): { yielded: boolean; webglPaused: boolean; activeSessions: string[] } => {
        this.studioContextYieldLeases.clear();
        this.studioYieldReason = null;
        if (this.studioYieldOwnedGpu2D) {
          this.studioYieldOwnedGpu2D = false;
          const restored = this.restoreGpuFrom2D();
          return {
            yielded: restored.yielded,
            webglPaused: restored.webglPaused,
            activeSessions: [],
          };
        }
        return {
          yielded: this.host.isGpuYieldedTo2D(),
          webglPaused:
            this.host.isGpuYieldedTo2D() || this.host.getRig()?.kind === "sprite2d",
          activeSessions: [],
        };
      },
      status: (): {
        active: boolean;
        mainStageYielded: boolean;
        activeSessions: string[];
        reason: string | null;
      } => ({
        active: this.studioContextYieldLeases.size > 0,
        mainStageYielded: this.host.isGpuYieldedTo2D(),
        activeSessions: [...this.studioContextYieldLeases],
        reason: this.studioYieldReason,
      }),
    };
  }

  renderYieldedFrame(drive: Avatar2DDriveState, clock: number): void {
    if (this.yield2DRenderer) {
      this.yield2DRenderer.renderFrame(drive);
    } else if (this.yield2DPortraitImage && this.yield2DCtx) {
      const ctx = this.yield2DCtx;
      const cw = ctx.canvas?.width || this.host.canvas2d?.width || 280;
      const ch = ctx.canvas?.height || this.host.canvas2d?.height || 430;
      ctx.clearRect(0, 0, cw, ch);
      const breathe = 1 + Math.sin(clock * 2.1) * 0.008;
      const px = (drive.parallax?.offsetX ?? 0) * cw * 0.04;
      const py = -(drive.parallax?.offsetY ?? 0) * ch * 0.03;
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.translate(cw * 0.5 + px, ch * 0.5 + py);
      ctx.scale(breathe, breathe);
      ctx.drawImage(this.yield2DPortraitImage, -cw * 0.5, -ch * 0.5, cw, ch);
      ctx.restore();
    }
  }

  async createSprite2DRig(params: {
    manifest: LayeredSpriteRigManifest;
    options: {
      ctx?: Canvas2DContextLike | null;
      baseUrl?: string;
      loadAsset?: (assetPath: string) => Promise<unknown>;
    };
    isSuperseded: () => boolean;
    buildDrive: (mouthOpen: number) => Avatar2DDriveState;
  }): Promise<Rig | null> {
    this.sync2DCanvasBackingSize();
    const resolvedCtx =
      params.options.ctx !== undefined
        ? params.options.ctx
        : acquireDedicated2DContext(this.host.canvas2d);
    const renderer = new Canvas2DAvatarRenderer({
      ctx: resolvedCtx,
      baseUrl: params.options.baseUrl,
      loadAsset:
        params.options.loadAsset ??
        createBrowserImageAssetLoader({ baseUrl: params.options.baseUrl }),
    });
    await renderer.load(params.manifest);
    if (params.isSuperseded()) {
      await renderer.dispose();
      return null;
    }

    const layer = createCanvas2DLayer(
      renderer,
      (frame) => params.buildDrive(frame.mouthOpen),
      { priority: 40, enabled: true },
    );
    const keyedLayer: StageLayer = { ...layer, id: "canvas-2d-avatar" };
    this.host.layers.register(keyedLayer);

    return {
      kind: "sprite2d",
      sprite2dRenderer: renderer,
      morphNames: new Set(),
      talkMorph: null,
      visemeMorphs: { A: null, I: null, U: null, E: null, O: null },
      visemeWeights: { A: 0, I: 0, U: 0, E: 0, O: 0 },
      setMorphWeight: () => undefined,
      setBoneRotation: () => undefined,
      stepPhysics: () => undefined,
      face: new Map(),
      dispose: () => {
        this.host.layers.unregister("canvas-2d-avatar");
        void renderer.dispose();
      },
    };
  }

  dispose(): void {
    if (this.yield2DRenderer) {
      void this.yield2DRenderer.dispose();
      this.yield2DRenderer = null;
    }
    this.yield2DCtx = null;
    this.yield2DPortraitImage = null;
    this.yield2DCachedPortraitDataUrl = null;
    this.yield2DSource = "none";
    this.yield2DManifestName = null;
  }
}
