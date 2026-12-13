import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Matrix, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { StageWorkPresence } from "../../src/shared/workPresence.ts";
import type { PerchTelemetry } from "../../src/shared/ipc.ts";

/**
 * The real `Stage` (`src/renderer/src/stage.ts`) under Babylon's `NullEngine`, with her bundled
 * model loadable through the stage's own load path, for tests that measure where her bones are
 * drawn. The same set-up as `tests/avatarReachStage.test.ts`.
 *
 * The test file mocks the engine and babylon-mmd's wasm and SDEF parts itself (vi.mock is hoisted
 * there):
 *
 *   vi.mock("@babylonjs/core/Engines/engine", async () => {
 *     const { NullEngine } = await import("@babylonjs/core/Engines/nullEngine");
 *     class HeadlessStageEngine extends NullEngine {
 *       override getDeltaTime(): number { return 33; }
 *     }
 *     return { Engine: HeadlessStageEngine };
 *   });
 *   vi.mock("babylon-mmd/esm/Loader/sdefInjector", () => ({
 *     SdefInjector: { OverrideEngineCreateEffect: () => undefined },
 *   }));
 *   vi.mock("babylon-mmd/esm/Runtime/Optimized/mmdWasmInstance", () => ({
 *     GetMmdWasmInstance: () => Promise.reject(new Error("headless test: skip bullet wasm")),
 *   }));
 */

export const STAGE_W = 280;
export const STAGE_H = 430;
export const FRAME_SEC = 0.033;
export const PMX_URL = pathToFileURL(
  join(process.cwd(), "assets/models/ai-navigator/ai-navigator.pmx"),
).href;

/** Babylon loads files with XMLHttpRequest, which Node lacks: this one serves file:// URLs. */
class FileXhr {
  static readonly DONE = 4;
  readyState = 0;
  status = 0;
  statusText = "";
  response: ArrayBuffer | null = null;
  responseText = "";
  responseType = "";
  responseURL = "";
  private url = "";
  private readonly listeners = new Map<string, Set<() => void>>();
  open(_method: string, url: string): void {
    this.url = url;
    this.readyState = 1;
  }
  setRequestHeader(): void {}
  getResponseHeader(): null {
    return null;
  }
  getAllResponseHeaders(): string {
    return "";
  }
  overrideMimeType(): void {}
  addEventListener(type: string, fn: () => void): void {
    const set = this.listeners.get(type) ?? new Set<() => void>();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  abort(): void {}
  send(): void {
    setTimeout(() => {
      try {
        const bytes = readFileSync(fileURLToPath(this.url));
        this.response = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        this.status = 200;
      } catch {
        this.status = 404;
      }
      this.readyState = 4;
      for (const fn of [...(this.listeners.get("readystatechange") ?? [])]) fn();
      for (const fn of [...(this.listeners.get("loadend") ?? [])]) fn();
    }, 0);
  }
}

interface MmdBoneLike {
  name: string;
  getWorldMatrixToRef(target: Matrix): Matrix;
}

interface StageInternals {
  rig: {
    mmdModel?: { runtimeBones: readonly MmdBoneLike[]; mesh: { getWorldMatrix(): Matrix } };
  } | null;
  camera: { getTransformationMatrix(): Matrix };
}

export interface HeadlessStage {
  loadModel(url: string): Promise<boolean>;
  rigKind(): string | null;
  setReducedMotion(reduced: boolean): void;
  setWorkPresence(msg: StageWorkPresence): void;
  setPerchTelemetry(telemetry: PerchTelemetry): void;
  getPerchTelemetry(): PerchTelemetry;
  getTransientPropsState(): { datapad: { active: boolean; triangles: number; drawCalls: number } };
  debugSnapshot(): { info: Record<string, unknown>; image: string };
  dispose(): void;
}

export interface HeadlessCanvas {
  style: { opacity: string };
}

const g = globalThis as unknown as Record<string, unknown>;
const SAVED_KEYS = [
  "window",
  "document",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "XMLHttpRequest",
];
let saved: (readonly [string, unknown])[] = [];

export function restoreGlobals(): void {
  for (const [key, value] of saved) {
    if (value === undefined) Reflect.deleteProperty(g, key);
    else g[key] = value;
  }
  saved = [];
}

function mockCanvas(id: string): Record<string, unknown> & HeadlessCanvas {
  return {
    id,
    width: STAGE_W,
    height: STAGE_H,
    clientWidth: STAGE_W,
    clientHeight: STAGE_H,
    // The headless engine is handed the canvas as its options and reads its size from these.
    renderWidth: STAGE_W,
    renderHeight: STAGE_H,
    hidden: id !== "stage",
    style: { opacity: "" },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: STAGE_W, height: STAGE_H }),
    getContext: () => null,
    toDataURL: () => "data:image/png;base64,",
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

/** A real Stage on mock canvases; `canvas` is the 3D one, whose style the stage may change. */
export async function createHeadlessStage(): Promise<{
  stage: HeadlessStage;
  canvas: HeadlessCanvas;
}> {
  saved = SAVED_KEYS.map((key) => [key, g[key]] as const);
  const canvas = mockCanvas("stage");
  const canvas2d = mockCanvas("stage-2d");
  g["XMLHttpRequest"] = FileXhr;
  g["requestAnimationFrame"] = () => 1;
  g["cancelAnimationFrame"] = () => undefined;
  g["window"] = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  g["document"] = {
    visibilityState: "visible",
    getElementById: (id: string) => (id === "stage-2d" ? canvas2d : id === "stage" ? canvas : null),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  const stageModuleUrl = pathToFileURL(join(process.cwd(), "src/renderer/src/stage.ts")).href;
  const { Stage } = (await import(stageModuleUrl)) as {
    Stage: { create(canvas: unknown, options?: { canvas2d?: unknown }): Promise<HeadlessStage> };
  };
  const stage = await Stage.create(canvas, { canvas2d });
  return { stage, canvas };
}

function internals(stage: HeadlessStage): StageInternals {
  return stage as unknown as StageInternals;
}

/** Where a scene point is drawn on the canvas, in CSS px. */
export function projectToCanvas(stage: HeadlessStage, world: Vector3): { x: number; y: number } {
  const ndc = Vector3.TransformCoordinates(
    world,
    internals(stage).camera.getTransformationMatrix(),
  );
  return { x: (ndc.x * 0.5 + 0.5) * STAGE_W, y: (0.5 - ndc.y * 0.5) * STAGE_H };
}

/** An MMD bone's place in the scene, from the runtime's own matrices (not the code under test). */
export function mmdBoneWorld(stage: HeadlessStage, name: string): Vector3 {
  const model = internals(stage).rig?.mmdModel;
  const bone = model?.runtimeBones.find((b) => b.name === name);
  if (!model || !bone) throw new Error(`no MMD bone ${name}`);
  const local = bone.getWorldMatrixToRef(new Matrix()).getTranslation();
  return Vector3.TransformCoordinates(local, model.mesh.getWorldMatrix());
}

export function mmdBonePx(stage: HeadlessStage, name: string): { x: number; y: number } {
  return projectToCanvas(stage, mmdBoneWorld(stage, name));
}

/** Runs the stage's frame (the render loop's body) for about this long. */
export function frames(stage: HeadlessStage, seconds: number): void {
  const count = Math.round(seconds / FRAME_SEC);
  for (let i = 0; i < count; i += 1) stage.debugSnapshot();
}
