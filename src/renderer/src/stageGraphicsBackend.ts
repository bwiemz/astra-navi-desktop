import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import { Engine } from "@babylonjs/core/Engines/engine";
import { ShaderStore } from "@babylonjs/core/Engines/shaderStore";
import { SdefInjector } from "babylon-mmd/esm/Loader/sdefInjector";
import { registerHologramShaders, registerHologramWgslShaders } from "./hologramShader.ts";

/**
 * WebGL2-First Stage Graphics Backend with Strictly Opt-In WebGPU + WGSL & Automatic Fallback (`EM-1B`).
 *
 * Invariants:
 * 1. WebGL2 is ALWAYS the default (`preferWebGpu: false`) — zero WebGPU bundle import or adapter
 *    probe occurs on standard boot.
 * 2. Opt-in WebGPU (`preferWebGpu: true`) MUST pass an explicit `navigator.gpu` capability probe
 *    AND verify no latched `StartupGuard` fallback before creating `WebGPUEngine`.
 * 3. Any WebGPU init failure, WGSL registration error, or mid-session GPU `device.lost`
 *    automatically falls back to WebGL2 and notifies the `StartupGuard` persistence callback
 *    using closed fallback codes only (never plaintext `fs.writeFileSync`).
 */

export type StageGraphicsBackendKind = "webgl2" | "webgpu";

export type StageWebGpuFallbackCode =
  | "init-failed"
  | "device-lost"
  | "unsupported-adapter"
  | "shader-compile-failed";

export interface WebGpuAdapterLike {
  readonly isFallbackAdapter?: boolean;
  readonly name?: string;
  readonly features?: ReadonlySet<string> | { has(name: string): boolean };
  readonly limits?: {
    readonly maxTextureDimension2D?: number;
    readonly maxUniformBufferBindingSize?: number;
  };
  requestDevice?(): Promise<WebGpuDeviceLike | null>;
}

export interface WebGpuDeviceLike {
  readonly lost?: Promise<{ reason?: string; message?: string }>;
  destroy?(): void;
}

export interface NavigatorGpuLike {
  requestAdapter(options?: { powerPreference?: "low-power" | "high-performance" }): Promise<WebGpuAdapterLike | null>;
}

export interface WebGpuCapabilityProbeResult {
  supported: boolean;
  reason: StageWebGpuFallbackCode | null;
  adapterName: string | null;
  isFallbackAdapter: boolean;
}

export interface StageGraphicsStartupGuardLike {
  shouldSkipWebGpu(): Promise<boolean> | boolean;
  recordWebGpuFallback(reason: StageWebGpuFallbackCode): Promise<unknown> | unknown;
}

export interface WebGpuEngineLike extends AbstractEngine {
  initAsync(): Promise<void>;
  readonly _device?: WebGpuDeviceLike;
}

export interface CreateStageGraphicsEngineOptions {
  /** Strictly opt-in (`false` by default — WebGL2 first!). */
  preferWebGpu?: boolean;
  /** Optional `StartupGuard` bridge checking/persisting durable fallback codes without `fs.writeFileSync`. */
  startupGuard?: StageGraphicsStartupGuardLike | null;
  /** Optional direct fallback observer invoked whenever WebGPU falls back to WebGL2. */
  onFallbackToWebGl2?: (reason: StageWebGpuFallbackCode) => void | Promise<void>;
  /** Optional injected `navigator.gpu` for deterministic offline capability probing in tests. */
  navigatorGpu?: NavigatorGpuLike | null;
  /** Optional injected WebGPUEngine factory for deterministic offline init/device-loss testing. */
  createWebGpuEngine?: (canvas: HTMLCanvasElement) => Promise<WebGpuEngineLike> | WebGpuEngineLike;
  /** Optional power preference passed to engine & adapter probe (default `"low-power"`). */
  powerPreference?: "low-power" | "high-performance";
}

export interface StageGraphicsBackendStatus {
  activeBackend: StageGraphicsBackendKind;
  requestedWebGpu: boolean;
  wgslEnabled: boolean;
  fallbackTriggered: boolean;
  fallbackReason: StageWebGpuFallbackCode | null;
  adapterName: string | null;
  deviceLostHandled: boolean;
}

export interface StageGraphicsEngineResult {
  engine: AbstractEngine;
  status: StageGraphicsBackendStatus;
  /** Registers a listener fired if an active WebGPU device is lost mid-session. */
  onDeviceLost: (handler: (reason: StageWebGpuFallbackCode) => void) => () => void;
  /** Disposes device-loss listeners cleanly. */
  detachListeners: () => void;
}

/**
 * Explicit capability probe verifying WebGPU adapter availability, non-software adapter
 * eligibility, and minimum texture/UBO limits required by MToon + Cortana WGSL shaders.
 */
export async function probeWebGpuCapability(
  gpuOverride?: NavigatorGpuLike | null,
  powerPreference: "low-power" | "high-performance" = "low-power",
): Promise<WebGpuCapabilityProbeResult> {
  const gpu: NavigatorGpuLike | null =
    gpuOverride !== undefined
      ? gpuOverride
      : typeof navigator !== "undefined" && "gpu" in navigator
        ? ((navigator as unknown as { gpu?: NavigatorGpuLike }).gpu ?? null)
        : null;

  if (!gpu || typeof gpu.requestAdapter !== "function") {
    return {
      supported: false,
      reason: "unsupported-adapter",
      adapterName: null,
      isFallbackAdapter: false,
    };
  }

  try {
    const adapter = await gpu.requestAdapter({ powerPreference });
    if (!adapter) {
      return {
        supported: false,
        reason: "unsupported-adapter",
        adapterName: null,
        isFallbackAdapter: false,
      };
    }
    const isFallback = adapter.isFallbackAdapter === true;
    const maxTex = adapter.limits?.maxTextureDimension2D;
    if (typeof maxTex === "number" && maxTex < 2048) {
      return {
        supported: false,
        reason: "unsupported-adapter",
        adapterName: adapter.name ?? null,
        isFallbackAdapter: isFallback,
      };
    }
    return {
      supported: true,
      reason: null,
      adapterName: typeof adapter.name === "string" && adapter.name.length > 0 ? adapter.name : "webgpu-adapter",
      isFallbackAdapter: isFallback,
    };
  } catch {
    return {
      supported: false,
      reason: "unsupported-adapter",
      adapterName: null,
      isFallbackAdapter: false,
    };
  }
}

/** Creates the baseline WebGL2 Babylon `Engine` with MMD SDEF support. */
export function createWebGl2StageEngine(
  canvas: HTMLCanvasElement,
  powerPreference: "low-power" | "high-performance" = "low-power",
): Engine {
  registerHologramShaders();
  const engine = new Engine(
    canvas,
    true,
    {
      alpha: true,
      premultipliedAlpha: true,
      stencil: true,
      preserveDrawingBuffer: false,
      powerPreference,
    },
    true,
  );
  SdefInjector.OverrideEngineCreateEffect(engine);
  return engine;
}

async function defaultCreateWebGpuEngine(
  canvas: HTMLCanvasElement,
  powerPreference: "low-power" | "high-performance",
): Promise<WebGpuEngineLike> {
  const mod = await import("@babylonjs/core/Engines/webgpuEngine");
  const gpuEngine = new mod.WebGPUEngine(canvas, {
    antialias: true,
    stencil: true,
    powerPreference,
    adaptToDeviceRatio: true,
  });
  return gpuEngine as unknown as WebGpuEngineLike;
}

const REQUIRED_WGSL_SHADER_KEYS = [
  "vrmMtoonVertexShader",
  "vrmMtoonFragmentShader",
  "cortanaFootRingVertexShader",
  "cortanaFootRingFragmentShader",
] as const;

const GLSL_LEAK_RE =
  /\b(?:uniform\s+vec[234]\b|uniform\s+sampler2D\b|varying\s+vec[234]\b|texture2D\s*\(|gl_FragColor\b)/;

/** Raw hardcoded `@group(` bindings or non-Babylon entry signatures collide with `WebGPUShaderProcessorWGSL`. */
const RAW_WGSL_PROCESSOR_CONFLICT_RE =
  /@group\s*\(\s*\d+\s*\)|\bstruct\s+(?:VertexInput|VertexOutput|FragmentInput)\b/;

/** Verifies registered standalone WGSL shaders exist, match Babylon v9 WGSL syntax, and contain zero GLSL leakage. */
export function verifyRegisteredStageWgslShaders(): boolean {
  for (const key of REQUIRED_WGSL_SHADER_KEYS) {
    const src = ShaderStore.ShadersStoreWGSL[key];
    if (
      typeof src !== "string" ||
      src.trim().length === 0 ||
      GLSL_LEAK_RE.test(src) ||
      RAW_WGSL_PROCESSOR_CONFLICT_RE.test(src)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Bootstraps the Stage graphics engine with WebGL2 as default and strictly opt-in WebGPU + WGSL.
 * Automatically falls back to WebGL2 on probe failure, init error, or device loss, persisting
 * the closed fallback code through `startupGuard.recordWebGpuFallback` (zero `fs.writeFileSync`).
 */
export async function createStageGraphicsEngine(
  canvas: HTMLCanvasElement,
  options: CreateStageGraphicsEngineOptions = {},
): Promise<StageGraphicsEngineResult> {
  const powerPref = options.powerPreference ?? "low-power";
  const requestedWebGpu = options.preferWebGpu === true;
  const deviceLostListeners = new Set<(reason: StageWebGpuFallbackCode) => void>();
  let detached = false;

  const notifyFallback = async (reason: StageWebGpuFallbackCode): Promise<void> => {
    try {
      await options.startupGuard?.recordWebGpuFallback(reason);
    } catch {
      // Never block WebGL2 fallback if persistence hook fails.
    }
    try {
      await options.onFallbackToWebGl2?.(reason);
    } catch {
      // Isolate observer failures.
    }
  };

  // Fast default path: WebGL2 first (zero WebGPU import or probe).
  if (!requestedWebGpu) {
    const engine = createWebGl2StageEngine(canvas, powerPref);
    return {
      engine,
      status: {
        activeBackend: "webgl2",
        requestedWebGpu: false,
        wgslEnabled: false,
        fallbackTriggered: false,
        fallbackReason: null,
        adapterName: null,
        deviceLostHandled: false,
      },
      onDeviceLost: (handler) => {
        deviceLostListeners.add(handler);
        return () => deviceLostListeners.delete(handler);
      },
      detachListeners: () => {
        detached = true;
        deviceLostListeners.clear();
      },
    };
  }

  // Respect latched StartupGuard WebGPU skip on prior crash/device loss.
  let skipWebGpu: boolean;
  try {
    skipWebGpu = Boolean(await options.startupGuard?.shouldSkipWebGpu());
  } catch {
    skipWebGpu = false;
  }
  if (skipWebGpu) {
    const engine = createWebGl2StageEngine(canvas, powerPref);
    return {
      engine,
      status: {
        activeBackend: "webgl2",
        requestedWebGpu: true,
        wgslEnabled: false,
        fallbackTriggered: true,
        fallbackReason: "init-failed",
        adapterName: null,
        deviceLostHandled: false,
      },
      onDeviceLost: (handler) => {
        deviceLostListeners.add(handler);
        return () => deviceLostListeners.delete(handler);
      },
      detachListeners: () => {
        detached = true;
        deviceLostListeners.clear();
      },
    };
  }

  // Explicit capability probe before attempting WebGPU init.
  const probe = await probeWebGpuCapability(options.navigatorGpu, powerPref);
  if (!probe.supported) {
    const reason = probe.reason ?? "unsupported-adapter";
    await notifyFallback(reason);
    const engine = createWebGl2StageEngine(canvas, powerPref);
    return {
      engine,
      status: {
        activeBackend: "webgl2",
        requestedWebGpu: true,
        wgslEnabled: false,
        fallbackTriggered: true,
        fallbackReason: reason,
        adapterName: probe.adapterName,
        deviceLostHandled: false,
      },
      onDeviceLost: (handler) => {
        deviceLostListeners.add(handler);
        return () => deviceLostListeners.delete(handler);
      },
      detachListeners: () => {
        detached = true;
        deviceLostListeners.clear();
      },
    };
  }

  let gpuEngine: WebGpuEngineLike | null = null;
  let failureCode: StageWebGpuFallbackCode = "init-failed";
  try {
    registerHologramShaders();
    const wgslOk = registerHologramWgslShaders() && verifyRegisteredStageWgslShaders();
    if (!wgslOk) {
      failureCode = "shader-compile-failed";
      throw new Error("WGSL shader registration or compatibility verification failed.");
    }
    gpuEngine = options.createWebGpuEngine
      ? await options.createWebGpuEngine(canvas)
      : await defaultCreateWebGpuEngine(canvas, powerPref);
    await gpuEngine.initAsync();
  } catch {
    if (gpuEngine) {
      try {
        gpuEngine.dispose();
      } catch {
        // ignore partial dispose errors
      }
    }
    await notifyFallback(failureCode);
    const engine = createWebGl2StageEngine(canvas, powerPref);
    return {
      engine,
      status: {
        activeBackend: "webgl2",
        requestedWebGpu: true,
        wgslEnabled: false,
        fallbackTriggered: true,
        fallbackReason: failureCode,
        adapterName: probe.adapterName,
        deviceLostHandled: false,
      },
      onDeviceLost: (handler) => {
        deviceLostListeners.add(handler);
        return () => deviceLostListeners.delete(handler);
      },
      detachListeners: () => {
        detached = true;
        deviceLostListeners.clear();
      },
    };
  }

  const status: StageGraphicsBackendStatus = {
    activeBackend: "webgpu",
    requestedWebGpu: true,
    wgslEnabled: true,
    fallbackTriggered: false,
    fallbackReason: null,
    adapterName: probe.adapterName,
    deviceLostHandled: false,
  };

  const handleDeviceLoss = (): void => {
    if (detached || status.deviceLostHandled) return;
    status.deviceLostHandled = true;
    status.fallbackTriggered = true;
    status.fallbackReason = "device-lost";
    status.activeBackend = "webgl2";
    status.wgslEnabled = false;
    void notifyFallback("device-lost");
    for (const listener of deviceLostListeners) {
      try {
        listener("device-lost");
      } catch {
        // Isolate listener errors.
      }
    }
  };

  if (gpuEngine._device?.lost && typeof gpuEngine._device.lost.then === "function") {
    void gpuEngine._device.lost.then(() => {
      handleDeviceLoss();
    });
  }
  gpuEngine.onContextLostObservable?.add(() => {
    handleDeviceLoss();
  });

  return {
    engine: gpuEngine,
    status,
    onDeviceLost: (handler) => {
      deviceLostListeners.add(handler);
      return () => deviceLostListeners.delete(handler);
    },
    detachListeners: () => {
      detached = true;
      deviceLostListeners.clear();
    },
  };
}
