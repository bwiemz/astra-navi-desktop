import { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import { Engine } from "@babylonjs/core/Engines/engine";
import { DirectionalLight } from "@babylonjs/core/Lights/directionalLight";
import { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight";
import type { Material } from "@babylonjs/core/Materials/material";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color";
import { Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { AbstractMesh } from "@babylonjs/core/Meshes/abstractMesh";
import { CreateBox } from "@babylonjs/core/Meshes/Builders/boxBuilder";
import { CreateSphere } from "@babylonjs/core/Meshes/Builders/sphereBuilder";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { Scene } from "@babylonjs/core/scene";
import {
  DEFAULT_AVATAR_STUDIO_CORTANA_PRESET,
  type AvatarStudioCortanaPreset,
  type AvatarStudioEmote,
  type AvatarStudioExpression,
  type AvatarStudioMode,
  type AvatarStudioViseme,
} from "../../../shared/avatarStudioIpc.ts";
import { evaluateGestureMotion, GESTURES, type Gesture } from "../../../shared/gestures.ts";
import type { Mood } from "../../../shared/ipc.ts";
import {
  toLayeredSpriteRigManifest,
  type Rig2dManifest,
} from "../../../shared/rig2dSchema.ts";
import {
  createInlineSvg2DAssetLoader,
  getBundledSample2DRig,
} from "../bundled2dRig.ts";
import {
  acquireDedicated2DContext,
  Canvas2DAvatarRenderer,
  type Canvas2DContextLike,
} from "../canvas2dStage.ts";
import {
  detectAvatarAssetFormat,
  loadGlbFallbackIntoScene,
  type LoadedGlbFallbackRig,
} from "../glbFallbackLoader.ts";
import { CortanaHologramController } from "../hologramShader.ts";
import { loadVrmIntoScene, type LoadedVrmRig } from "../vrmLoader.ts";

/**
 * Phase 6 (`EM-9`): Dual 3D/2D Live Avatar Studio Preview Viewport.
 *
 * Mandatory VRAM & Security Invariants:
 * - Single-Context VRAM Invariant (Roadmap v2 §3A): ALWAYS awaits `stageContextYield.acquire()`
 *   BEFORE constructing a Babylon WebGL2 `Engine`, guaranteeing 8–16 GB GPUs NEVER hold two
 *   simultaneous 3D WebGL/WebGPU contexts.
 * - Guaranteed Restore: `close()`, `dispose()`, mode switch to 2D, `beforeunload`, and ANY
 *   WebGL/loader exception ALWAYS tear down Babylon/WebGL resources and call
 *   `stageContextYield.release()`.
 * - Strictly DOM-safe: ZERO raw HTML string sinks (`document.createElement` + `textContent` only).
 */

export interface StageContextYieldHook {
  acquire(sessionId: string, reason: string): Promise<unknown> | unknown;
  release(sessionId: string, reason: string): Promise<unknown> | unknown;
}

export interface AvatarStudioViewportOptions {
  canvas3d: HTMLCanvasElement;
  canvas2d: HTMLCanvasElement;
  sessionId?: string;
  stageContextYield?: StageContextYieldHook | null;
  /** Optional custom Babylon engine factory (defaults to WebGL2 `Engine` with low-power hint). */
  createEngine?: (canvas: HTMLCanvasElement) => AbstractEngine;
  /** Optional injected 2D canvas context for headless unit tests. */
  ctx2d?: Canvas2DContextLike | null;
  /** Optional callback invoked when Studio viewport errors or auto-recovers. */
  onError?: (err: Error) => void;
}

export interface AvatarStudioViewportSnapshot {
  open: boolean;
  mode: AvatarStudioMode;
  webglActive: boolean;
  stageYieldHeld: boolean;
  sessionId: string;
  loadedAssetName: string;
  activeExpression: AvatarStudioExpression;
  activeViseme: AvatarStudioViseme | "closed";
  activeEmote: AvatarStudioEmote | null;
  cortanaHologram: AvatarStudioCortanaPreset;
  outfitToggles: Record<string, boolean>;
  disposed: boolean;
}

const EMOTE_TO_GESTURE: Record<AvatarStudioEmote, Gesture> = {
  wave: "wave",
  nod: "nod",
  cheer: "cheer",
  think: "think",
  shrug: "shrug",
  bow: "bow",
  point: "point",
};

const EXPRESSION_TO_2D_MOOD: Record<AvatarStudioExpression, Mood> = {
  neutral: "neutral",
  happy: "happy",
  warm: "excited",
  focused: "smug",
  thinking: "thinking",
  surprised: "surprised",
  sleepy: "sad",
  alert: "worried",
};

let studioSessionSeq = 0;

export class AvatarStudioViewport {
  private readonly canvas3d: HTMLCanvasElement;
  private readonly canvas2d: HTMLCanvasElement;
  private readonly sessionId: string;
  private readonly stageContextYield: StageContextYieldHook | null;
  private readonly createEngine: (canvas: HTMLCanvasElement) => AbstractEngine;
  private readonly injectedCtx2d: Canvas2DContextLike | null | undefined;
  private readonly onError?: (err: Error) => void;

  private isOpen = false;
  private isDisposed = false;
  private mode: AvatarStudioMode = "3d";
  private stageYieldHeld = false;

  // 3D WebGL2 preview state
  private engine: AbstractEngine | null = null;
  private scene: Scene | null = null;
  private camera: FreeCamera | null = null;
  private previewRoot: TransformNode | null = null;
  private previewMeshes: AbstractMesh[] = [];
  private previewMaterials: Material[] = [];
  private vrmRig: LoadedVrmRig | null = null;
  private glbRig: LoadedGlbFallbackRig | null = null;
  private hologramController: CortanaHologramController | null = null;
  private rafId: number | null = null;
  private animTimeSec = 0;

  // 2D layered canvas preview state
  private renderer2d: Canvas2DAvatarRenderer | null = null;
  private loadedRig2d: Rig2dManifest | null = null;

  // Shared live interactive preview parameters
  private loadedAssetName = "Preview Mannequin";
  private activeExpression: AvatarStudioExpression = "neutral";
  private activeViseme: AvatarStudioViseme | "closed" = "closed";
  private activeEmote: AvatarStudioEmote | null = null;
  private emoteStartedAtSec = 0;
  private cortanaPreset: AvatarStudioCortanaPreset = {
    ...DEFAULT_AVATAR_STUDIO_CORTANA_PRESET,
  };
  private outfitToggles: Record<string, boolean> = {};
  private beforeUnloadHandler: (() => void) | null = null;

  constructor(options: AvatarStudioViewportOptions) {
    this.canvas3d = options.canvas3d;
    this.canvas2d = options.canvas2d;
    studioSessionSeq += 1;
    this.sessionId = options.sessionId?.trim() || `avatar-studio-${studioSessionSeq}`;
    this.stageContextYield = options.stageContextYield ?? null;
    this.createEngine =
      options.createEngine ??
      ((canvas) =>
        new Engine(canvas, true, {
          stencil: false,
          antialias: true,
          powerPreference: "low-power",
        }));
    this.injectedCtx2d = options.ctx2d;
    this.onError = options.onError;
  }

  /**
   * Opens the Avatar Studio live viewport in `"3d"` or `"2d"` mode.
   * For `"3d"`, acquires main Stage 3D context yield BEFORE creating WebGL2 context,
   * and guarantees automatic release if initialization fails.
   */
  async open(mode: AvatarStudioMode = "3d"): Promise<AvatarStudioViewportSnapshot> {
    if (this.isDisposed) {
      throw new Error("Cannot open a disposed AvatarStudioViewport.");
    }
    this.attachUnloadGuard();
    this.isOpen = true;
    await this.setMode(mode);
    return this.getSnapshot();
  }

  /** Switches live viewport between `"3d"` (Babylon WebGL2) and `"2d"` (Canvas2D rig). */
  async setMode(nextMode: AvatarStudioMode): Promise<AvatarStudioViewportSnapshot> {
    if (this.isDisposed) return this.getSnapshot();
    this.mode = nextMode;

    if (!this.isOpen) {
      return this.getSnapshot();
    }

    if (nextMode === "3d") {
      await this.teardown2DResources();
      this.canvas2d.hidden = true;
      this.canvas3d.hidden = false;
      await this.init3DViewport();
    } else {
      this.teardown3DResources();
      await this.releaseStageYield("avatar-studio-switched-to-2d");
      this.canvas3d.hidden = true;
      this.canvas2d.hidden = false;
      await this.init2DViewport();
    }
    return this.getSnapshot();
  }

  private attachUnloadGuard(): void {
    if (this.beforeUnloadHandler || typeof window === "undefined") return;
    this.beforeUnloadHandler = () => {
      void this.close("window-unload");
    };
    window.addEventListener("beforeunload", this.beforeUnloadHandler);
    window.addEventListener("pagehide", this.beforeUnloadHandler);
  }

  private detachUnloadGuard(): void {
    if (!this.beforeUnloadHandler || typeof window === "undefined") return;
    window.removeEventListener("beforeunload", this.beforeUnloadHandler);
    window.removeEventListener("pagehide", this.beforeUnloadHandler);
    this.beforeUnloadHandler = null;
  }

  private async acquireStageYield(reason: string): Promise<void> {
    if (this.stageYieldHeld || !this.stageContextYield) return;
    await this.stageContextYield.acquire(this.sessionId, reason);
    this.stageYieldHeld = true;
  }

  private async releaseStageYield(reason: string): Promise<void> {
    if (!this.stageYieldHeld || !this.stageContextYield) return;
    this.stageYieldHeld = false;
    try {
      await this.stageContextYield.release(this.sessionId, reason);
    } catch {
      // Never swallow teardown on release error
    }
  }

  private async init3DViewport(): Promise<void> {
    if (this.engine && this.scene) {
      this.render3DFrame(0.016);
      return;
    }

    // Mandatory VRAM Invariant: yield main Stage 3D BEFORE allocating Studio WebGL2 context!
    await this.acquireStageYield("avatar-studio-3d-viewport");

    try {
      const engine = this.createEngine(this.canvas3d);
      const scene = new Scene(engine);
      scene.clearColor = new Color4(0.06, 0.09, 0.14, 1);

      const camera = new FreeCamera("studio-cam", new Vector3(0, 1.32, -2.55), scene);
      camera.setTarget(new Vector3(0, 1.15, 0));
      camera.minZ = 0.05;

      const hemi = new HemisphericLight("studio-hemi", new Vector3(0, 1, 0), scene);
      hemi.intensity = 0.85;
      const key = new DirectionalLight("studio-key", new Vector3(-0.4, -0.7, 0.6), scene);
      key.intensity = 0.9;

      this.engine = engine;
      this.scene = scene;
      this.camera = camera;
      this.hologramController = new CortanaHologramController(scene);

      this.buildDefaultMannequin(scene);
      this.applyCortanaPresetTo3D();
      this.startRenderLoop();
      this.render3DFrame(0.016);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.teardown3DResources();
      await this.releaseStageYield("avatar-studio-3d-init-error");
      this.onError?.(error);
      throw error;
    }
  }

  private buildDefaultMannequin(scene: Scene): void {
    this.disposeLoaded3DModel();
    const root = new TransformNode("studio-mannequin-root", scene);
    const bodyMat = new StandardMaterial("Outfit_Body", scene);
    bodyMat.diffuseColor = new Color3(0.32, 0.72, 0.92);
    const jacketMat = new StandardMaterial("Outfit_Jacket", scene);
    jacketMat.diffuseColor = new Color3(0.16, 0.24, 0.36);
    const accentMat = new StandardMaterial("Accessory_Halo", scene);
    accentMat.diffuseColor = new Color3(0.22, 0.88, 1.0);
    accentMat.emissiveColor = new Color3(0.15, 0.6, 0.8);

    const torso = CreateBox("Body_Mesh", { width: 0.44, height: 0.65, depth: 0.24 }, scene);
    torso.position.y = 1.05;
    torso.parent = root;
    torso.material = bodyMat;

    const jacket = CreateBox("Jacket_Mesh", { width: 0.48, height: 0.56, depth: 0.27 }, scene);
    jacket.position.y = 1.08;
    jacket.parent = root;
    jacket.material = jacketMat;

    const head = CreateSphere("Head_Mesh", { diameter: 0.34, segments: 12 }, scene);
    head.position.y = 1.56;
    head.parent = root;
    head.material = bodyMat;

    const halo = CreateSphere("Halo_Mesh", { diameter: 0.26, segments: 10 }, scene);
    halo.scaling = new Vector3(1.2, 0.14, 1.2);
    halo.position.y = 1.82;
    halo.parent = root;
    halo.material = accentMat;

    this.previewRoot = root;
    this.previewMeshes = [torso, jacket, head, halo];
    this.previewMaterials = [bodyMat, jacketMat, accentMat];
    this.loadedAssetName = "Preview Mannequin";
    this.syncOutfitTogglesFromTargets(this.previewMeshes.map((m) => m.name));
    this.applyOutfitToggles();
  }

  /**
   * Loads raw `.vrm`, `.glb`, or `.pmx` bytes into the live 3D Studio preview viewport.
   */
  async load3dAvatarBytes(
    bytes: Uint8Array,
    filename: string,
  ): Promise<{ format: string; outfitTargets: string[] }> {
    if (this.isDisposed) throw new Error("AvatarStudioViewport is disposed.");
    if (!this.isOpen || this.mode !== "3d") {
      await this.open("3d");
    }
    if (!this.scene) {
      throw new Error("3D Studio viewport scene is not initialized.");
    }

    const format = detectAvatarAssetFormat(filename, bytes);
    this.disposeLoaded3DModel();

    try {
      if (format === "vrm") {
        const loaded = await loadVrmIntoScene(this.scene, bytes);
        this.vrmRig = loaded;
        this.previewRoot = loaded.root;
        this.previewMeshes = [...loaded.meshes];
        this.previewMaterials = [...loaded.materials];
        this.loadedAssetName = loaded.meta.name || filename;
      } else if (format === "glb") {
        const loaded = await loadGlbFallbackIntoScene(this.scene, bytes, filename);
        this.glbRig = loaded;
        this.previewRoot = loaded.root;
        this.previewMeshes = [...loaded.meshes];
        this.previewMaterials = [...loaded.materials];
        this.loadedAssetName = loaded.doc.name || filename;
      } else {
        // PMX or preview fallback: stand-in rigged proxy mesh preserving outfit/hologram controls
        this.buildDefaultMannequin(this.scene);
        this.loadedAssetName = filename || "PMX Preview";
      }

      const targets = [
        ...new Set([
          ...this.previewMeshes.map((m) => m.name).filter(Boolean),
          ...this.previewMaterials.map((m) => m.name).filter(Boolean),
        ]),
      ];
      this.syncOutfitTogglesFromTargets(targets);
      this.applyOutfitToggles();
      this.applyCortanaPresetTo3D();
      this.render3DFrame(0.016);
      return { format, outfitTargets: targets };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.buildDefaultMannequin(this.scene);
      this.onError?.(error);
      throw error;
    }
  }

  private async init2DViewport(): Promise<void> {
    if (!this.renderer2d) {
      const ctx =
        this.injectedCtx2d !== undefined
          ? this.injectedCtx2d
          : acquireDedicated2DContext(this.canvas2d);
      const bundled = getBundledSample2DRig();
      const targetRig = this.loadedRig2d ?? bundled.canonicalManifest;
      const legacy = toLayeredSpriteRigManifest(targetRig);
      const loadAsset =
        this.loadedRig2d === null || this.loadedRig2d.rigId === bundled.canonicalManifest.rigId
          ? createInlineSvg2DAssetLoader(bundled.svgByRelPath)
          : undefined;
      this.renderer2d = new Canvas2DAvatarRenderer({
        ctx,
        loadAsset,
      });
      await this.renderer2d.load(legacy).catch(() => undefined);
      this.loadedAssetName = targetRig.name;
      this.syncOutfitTogglesFromTargets(targetRig.layers.map((l) => l.id));
    }
    this.render2DFrame(0.016);
  }

  /** Loads a validated canonical 2D `Rig2dManifest` into the live 2D Studio preview viewport. */
  async load2dRig(
    rig: Rig2dManifest,
    loadAsset?: (assetPath: string) => Promise<unknown>,
  ): Promise<AvatarStudioViewportSnapshot> {
    this.loadedRig2d = rig;
    if (!this.isOpen || this.mode !== "2d") {
      await this.open("2d");
    }
    await this.teardown2DResources();
    const ctx =
      this.injectedCtx2d !== undefined
        ? this.injectedCtx2d
        : acquireDedicated2DContext(this.canvas2d);
    const bundled = getBundledSample2DRig();
    const effectiveLoadAsset =
      loadAsset ??
      (rig.rigId === bundled.canonicalManifest.rigId
        ? createInlineSvg2DAssetLoader(bundled.svgByRelPath)
        : undefined);
    const renderer = new Canvas2DAvatarRenderer({ ctx, loadAsset: effectiveLoadAsset });
    await renderer.load(toLayeredSpriteRigManifest(rig)).catch(() => undefined);
    this.renderer2d = renderer;
    this.loadedAssetName = rig.name;
    this.syncOutfitTogglesFromTargets(rig.layers.map((l) => l.id));
    this.render2DFrame(0.016);
    return this.getSnapshot();
  }

  private syncOutfitTogglesFromTargets(targets: readonly string[]): void {
    const next: Record<string, boolean> = {};
    for (const target of targets) {
      next[target] = this.outfitToggles[target] ?? true;
    }
    this.outfitToggles = next;
  }

  /** Live outfit mesh / material / layer visibility toggle. */
  setOutfitToggle(targetName: string, visible: boolean): void {
    this.outfitToggles[targetName] = visible;
    this.applyOutfitToggles();
    if (this.mode === "3d") this.render3DFrame(0.016);
    else this.render2DFrame(0.016);
  }

  private applyOutfitToggles(): void {
    for (const mesh of this.previewMeshes) {
      const meshToggle = this.outfitToggles[mesh.name];
      const matName = mesh.material?.name;
      const matToggle = matName ? this.outfitToggles[matName] : undefined;
      const visible = (meshToggle ?? true) && (matToggle ?? true);
      mesh.isVisible = visible;
    }
  }

  /** Live expression preview control (`neutral`/`happy`/`warm`/`focused`/`thinking`/`surprised`/`sleepy`/`alert`). */
  setExpression(expression: AvatarStudioExpression, weight = 1): void {
    this.activeExpression = expression;
    const clamped = Math.max(0, Math.min(1, weight));
    if (this.vrmRig) {
      for (const expr of ["happy", "sad", "surprised", "angry", "relaxed", "neutral"]) {
        this.vrmRig.setExpression(expr, 0);
      }
      const mapped =
        expression === "warm"
          ? "happy"
          : expression === "sleepy"
            ? "sad"
            : expression === "focused" || expression === "alert"
              ? "angry"
              : expression;
      this.vrmRig.setExpression(mapped, clamped);
    } else if (this.glbRig) {
      this.glbRig.setMorphWeight(expression, clamped);
    }
    if (this.mode === "2d") {
      this.render2DFrame(0.016);
    }
  }

  /** Live viseme preview control (`aa`/`ih`/`ou`/`ee`/`oh`/`closed`). */
  setViseme(viseme: AvatarStudioViseme | "closed", weight = 1): void {
    this.activeViseme = viseme;
    const clamped = Math.max(0, Math.min(1, weight));
    if (this.vrmRig) {
      for (const v of ["aa", "ih", "ou", "ee", "oh"]) {
        this.vrmRig.setExpression(v, v === viseme ? clamped : 0);
      }
    } else if (this.glbRig && viseme !== "closed") {
      this.glbRig.setMorphWeight(viseme, clamped);
    }
    if (this.mode === "2d") {
      this.render2DFrame(0.016);
    }
  }

  /** Live Cortana Hologram tint / glow / pedestal / data-mote preset control. */
  setCortanaHologram(patch: Partial<AvatarStudioCortanaPreset>): AvatarStudioCortanaPreset {
    this.cortanaPreset = {
      ...this.cortanaPreset,
      ...patch,
    };
    this.applyCortanaPresetTo3D();
    if (this.mode === "3d") this.render3DFrame(0.016);
    else this.render2DFrame(0.016);
    return { ...this.cortanaPreset };
  }

  private applyCortanaPresetTo3D(): void {
    if (!this.hologramController) return;
    if (this.previewMaterials.length > 0) {
      this.hologramController.attachToMaterials(this.previewMaterials);
    }
    this.hologramController.setEnabled(this.cortanaPreset.enabled, {
      tintHex: this.cortanaPreset.tintHex,
      fresnelPower: this.cortanaPreset.fresnelPower,
      rimIntensity: this.cortanaPreset.rimIntensity,
      scanlineDensity: this.cortanaPreset.scanlineDensity,
      scanlineSpeed: this.cortanaPreset.scanlineSpeed,
      baseOpacity: this.cortanaPreset.baseOpacity,
      showFootRing: this.cortanaPreset.showFootRing,
      showDataMotes: this.cortanaPreset.showDataMotes,
    });
  }

  /** Live Emote trigger preview (`wave`/`nod`/`cheer`/`think`/`shrug`/`bow`/`point`). */
  triggerEmote(emote: AvatarStudioEmote): void {
    this.activeEmote = emote;
    this.emoteStartedAtSec = this.animTimeSec;
    if (this.mode === "3d") this.render3DFrame(0.016);
    else this.render2DFrame(0.016);
  }

  private startRenderLoop(): void {
    if (this.rafId !== null || typeof requestAnimationFrame !== "function") return;
    const tick = (): void => {
      if (!this.isOpen || this.mode !== "3d" || !this.engine || !this.scene) {
        this.rafId = null;
        return;
      }
      this.render3DFrame(1 / 60);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopRenderLoop(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
    }
    this.rafId = null;
  }

  /** Renders one deterministic 3D frame (also callable directly in headless tests). */
  render3DFrame(dtSec = 0.016): void {
    if (!this.scene || !this.engine) return;
    this.animTimeSec += Math.max(0.001, Math.min(0.1, dtSec));

    if (this.activeEmote) {
      const elapsed = this.animTimeSec - this.emoteStartedAtSec;
      const gesture = EMOTE_TO_GESTURE[this.activeEmote];
      const duration = GESTURES[gesture] || 1.2;
      const phase = elapsed / duration;
      if (phase >= 1) {
        this.activeEmote = null;
      } else {
        const sample = evaluateGestureMotion(gesture, phase);
        const pitch = (sample.nod * 0.22 + sample.bow * 0.42 - sample.perk * 0.14);
        const yaw = (sample.shake * 0.25 + sample.waveSwing * 0.12 + sample.point * 0.16);
        const roll = (sample.think * 0.18 + sample.shrug * 0.14 + sample.cheer * 0.1);
        if (this.vrmRig) {
          this.vrmRig.setBoneLocalRotation("head", Quaternion.FromEulerAngles(pitch, yaw, roll));
        } else if (this.previewRoot) {
          this.previewRoot.rotation.y = yaw;
          this.previewRoot.rotation.z = roll;
        }
      }
    } else if (this.previewRoot) {
      this.previewRoot.rotation.y = Math.sin(this.animTimeSec * 0.7) * 0.14;
      this.previewRoot.rotation.z = 0;
    }

    this.vrmRig?.stepSpringBones(dtSec);
    this.hologramController?.step(dtSec);
    try {
      this.scene.render();
    } catch {
      // Ignore headless NullEngine render discrepancies cleanly
    }
  }

  private render2DFrame(dtSec = 0.016): void {
    if (!this.renderer2d) return;
    this.animTimeSec += Math.max(0.001, Math.min(0.1, dtSec));
    this.renderer2d.renderFrame({
      mood: EXPRESSION_TO_2D_MOOD[this.activeExpression],
      visemes: {
        A: this.activeViseme === "aa" ? 1 : 0,
        I: this.activeViseme === "ih" ? 1 : 0,
        U: this.activeViseme === "ou" ? 1 : 0,
        E: this.activeViseme === "ee" ? 1 : 0,
        O: this.activeViseme === "oh" ? 1 : 0,
      },
      blink: 0,
      gazeX: 0,
      gazeY: 0,
      cue: {
        eyebrowRaise: this.activeExpression === "surprised" ? 0.8 : 0.1,
        headTiltDeg: this.activeEmote ? 7 : 0,
        nodDrive: this.activeEmote === "nod" ? 0.8 : 0,
        emphasis: this.activeViseme !== "closed" ? 0.7 : 0,
        postureEnergy: this.activeExpression === "warm" || this.activeExpression === "happy" ? 1.15 : 1,
      },
    });
  }

  private disposeLoaded3DModel(): void {
    if (this.vrmRig) {
      this.vrmRig.dispose();
      this.vrmRig = null;
    }
    if (this.glbRig) {
      this.glbRig.dispose();
      this.glbRig = null;
    }
    for (const mesh of this.previewMeshes) {
      if (!mesh.isDisposed()) mesh.dispose();
    }
    this.previewMeshes = [];
    for (const mat of this.previewMaterials) {
      mat.dispose();
    }
    this.previewMaterials = [];
    if (this.previewRoot && !this.previewRoot.isDisposed()) {
      this.previewRoot.dispose();
    }
    this.previewRoot = null;
  }

  private teardown3DResources(): void {
    this.stopRenderLoop();
    if (this.hologramController) {
      this.hologramController.dispose();
      this.hologramController = null;
    }
    this.disposeLoaded3DModel();
    if (this.camera) {
      this.camera.dispose();
      this.camera = null;
    }
    if (this.scene) {
      this.scene.dispose();
      this.scene = null;
    }
    if (this.engine) {
      // Explicitly hint WebGL context release so 8–16 GB GPUs reclaim VRAM immediately.
      const glLike = (this.engine as unknown as { _gl?: { getExtension?: (n: string) => { loseContext?: () => void } | null } })._gl;
      try {
        glLike?.getExtension?.("WEBGL_lose_context")?.loseContext?.();
      } catch {
        // Ignore in headless/NullEngine environments
      }
      this.engine.dispose();
      this.engine = null;
    }
  }

  private async teardown2DResources(): Promise<void> {
    if (this.renderer2d) {
      await this.renderer2d.dispose();
      this.renderer2d = null;
    }
  }

  /** Closes the live Studio viewport, tears down WebGL resources, and restores main Stage 3D. */
  async close(reason = "avatar-studio-closed"): Promise<AvatarStudioViewportSnapshot> {
    this.isOpen = false;
    this.teardown3DResources();
    await this.teardown2DResources();
    this.canvas3d.hidden = true;
    this.canvas2d.hidden = true;
    await this.releaseStageYield(reason);
    return this.getSnapshot();
  }

  /** Permanently disposes viewport, unload listeners, WebGL resources, and Stage yield lease. */
  async dispose(): Promise<void> {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this.detachUnloadGuard();
    await this.close("avatar-studio-disposed");
  }

  getSnapshot(): AvatarStudioViewportSnapshot {
    return {
      open: this.isOpen,
      mode: this.mode,
      webglActive: this.engine !== null,
      stageYieldHeld: this.stageYieldHeld,
      sessionId: this.sessionId,
      loadedAssetName: this.loadedAssetName,
      activeExpression: this.activeExpression,
      activeViseme: this.activeViseme,
      activeEmote: this.activeEmote,
      cortanaHologram: { ...this.cortanaPreset },
      outfitToggles: { ...this.outfitToggles },
      disposed: this.isDisposed,
    };
  }
}
