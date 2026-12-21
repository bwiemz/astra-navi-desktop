import type { StageLightingState } from "../shared/spatialStage.ts";

/**
 * Roadmap v9 Phase `v9.3` Track 1 — FLAME-Free `USC-ICT/ICT-FaceKit` (`MIT`) L2
 * Spherical-Harmonic (9-Band) Ambient Room-Probe Relighting Engine
 * (`src/core/ambientRelighting.ts`).
 *
 * Licensing & Compatibility Guarantees:
 * - **100% FLAME-Free:** Zero MPI `FLAME` (`generic_model.pkl`) assets, zero non-commercial
 *   weights, zero `InsightFace` detectors; strictly MIT-compatible (`USC-ICT/ICT-FaceKit` +
 *   VRM 1.0 MToon / MMD / GLB custom-mod compatible).
 * - **Zero-Raw-Video-Retention:** Optional volatile RAM room-probe pixel buffers (`Uint8Array`)
 *   are immediately zeroized (`pixels.fill(0)`) inside `finally` after projecting onto 9 L2
 *   spherical harmonic bands (`Float32Array(27)`).
 * - **Real-Time Budget:** `< 2.0 ms` per frame at `60 FPS` (`16.67 ms` frame interval) with zero
 *   steady-state per-frame allocations in the hot L2 SH projection loop.
 */

export const AMBIENT_RELIGHTING_BUDGET_MS = 2.0 as const;
export const AMBIENT_RELIGHTING_TARGET_FPS = 60 as const;
export const SH_L2_BAND_COUNT = 9 as const;

export const ICT_FACEKIT_RELIGHTING_METADATA = Object.freeze({
  assetFamily: "USC-ICT/ICT-FaceKit" as const,
  spdxLicense: "MIT" as const,
  flameFree: true as const,
  flameHashCount: 0 as const,
  customModCompatible: true as const,
  shOrder: 2 as const,
  shBandCount: SH_L2_BAND_COUNT,
  arkitBlendshapeCount: 52 as const,
  frameBudgetMs: AMBIENT_RELIGHTING_BUDGET_MS,
  targetFps: AMBIENT_RELIGHTING_TARGET_FPS,
});

export interface AmbientRelightingMtoonUniforms {
  readonly lightDir: readonly [number, number, number];
  readonly lightColor: readonly [number, number, number];
  readonly ambientColor: readonly [number, number, number];
}

export interface RoomLightProbeSample {
  /** Normalized direction vector pointing FROM avatar TOWARD light source (`[x, y, z]`). */
  readonly direction: readonly [number, number, number];
  /** Linear RGB radiance `[r, g, b]` (`0..4`). */
  readonly color: readonly [number, number, number];
  /** Angular weight / solid angle contribution (`> 0`). */
  readonly weight: number;
}

export interface VolatileProbeBufferInput {
  /** Downsampled equirectangular RGB/RGBA room probe strictly in volatile RAM. */
  readonly pixels: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly channels?: 3 | 4;
  /** Zeroizes `pixels.fill(0)` in `finally` (default `true`). */
  readonly zeroizeAfterProject?: boolean;
}

export interface AmbientRelightingFrame {
  /** 9 RGB L2 spherical harmonic irradiance coefficients (`[r, g, b]` per band `0..8`). */
  readonly shCoefficientsRgb: readonly (readonly [number, number, number])[];
  /** Dominant key light direction pointing FROM light TOWARD avatar (Babylon DirectionalLight convention). */
  readonly dominantLightDir: readonly [number, number, number];
  readonly dominantLightColor: readonly [number, number, number];
  readonly ambientFillColor: readonly [number, number, number];
  readonly groundBounceColor: readonly [number, number, number];
  readonly rimBounceColor: readonly [number, number, number];
  readonly mtoonUniforms: AmbientRelightingMtoonUniforms;
  readonly stageLightingState: StageLightingState;
  readonly computeMs: number;
  readonly within2MsBudget: boolean;
  readonly zeroizedInputBytes: number;
  readonly frameIndex: number;
  readonly metadata: typeof ICT_FACEKIT_RELIGHTING_METADATA;
}

export interface AmbientRelightingTelemetry {
  readonly enabled: boolean;
  readonly flameFree: true;
  readonly flameHashCount: 0;
  readonly spdxLicense: "MIT";
  readonly assetFamily: "USC-ICT/ICT-FaceKit";
  readonly customModCompatible: true;
  readonly shOrder: 2;
  readonly shBandCount: 9;
  readonly targetFps: 60;
  readonly frameBudgetMs: 2.0;
  readonly hasSamples: boolean;
  readonly framesComputed: number;
  readonly lastFrameMs: number | null;
  readonly p50FrameMs: number | null;
  readonly p95FrameMs: number | null;
  readonly maxFrameMs: number | null;
  readonly withinBudgetRate: number | null;
  readonly volatileProbeBytesZeroized: number;
  readonly lastDominantDir: readonly [number, number, number] | null;
  readonly lastAmbientColor: readonly [number, number, number] | null;
}

// Orthonormal real spherical harmonic constants (Ramamoorthi & Hanrahan 2001)
const Y00 = 0.28209479177387814; // 1 / (2 * sqrt(pi))
const Y1 = 0.4886025119029199; // sqrt(3 / (4 * pi))
const Y2_XY = 1.0925484305920792; // sqrt(15 / (4 * pi))
const Y2_Z2 = 0.31539156525252005; // sqrt(5 / (16 * pi))
const Y2_X2Y2 = 0.5462742152960396; // sqrt(15 / (16 * pi))

// Cosine lobe convolution factors divided by PI for unit-albedo Lambertian irradiance
const A0 = 1.0;
const A1 = 2.0 / 3.0;
const A2 = 0.25;

function clamp01(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function clampColor(x: number, max = 1.5): number {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > max ? max : Math.round(x * 10_000) / 10_000;
}

function srgbByteToLinear(byteVal: number): number {
  const s = byteVal / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function normalizeVec3(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z);
  if (!Number.isFinite(len) || len < 1e-6) return [0.35, -0.82, 0.45];
  return [x / len, y / len, z / len];
}

/** Evaluates all 9 real L2 spherical harmonic basis functions at unit direction `(x, y, z)`. */
export function evaluateShL2Basis(
  x: number,
  y: number,
  z: number,
  out: Float32Array = new Float32Array(SH_L2_BAND_COUNT),
): Float32Array {
  out[0] = Y00;
  out[1] = Y1 * y;
  out[2] = Y1 * z;
  out[3] = Y1 * x;
  out[4] = Y2_XY * x * y;
  out[5] = Y2_XY * y * z;
  out[6] = Y2_Z2 * (3 * z * z - 1);
  out[7] = Y2_XY * x * z;
  out[8] = Y2_X2Y2 * (x * x - y * y);
  return out;
}

/** Evaluates cosine-convolved Lambertian RGB irradiance at surface normal `(nx, ny, nz)`. */
export function evaluateShL2Irradiance(
  sh27: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  basisScratch: Float32Array = new Float32Array(SH_L2_BAND_COUNT),
): [number, number, number] {
  const [x, y, z] = normalizeVec3(nx, ny, nz);
  evaluateShL2Basis(x, y, z, basisScratch);
  let r = 0;
  let g = 0;
  let b = 0;
  for (let k = 0; k < SH_L2_BAND_COUNT; k += 1) {
    const conv = k === 0 ? A0 : k <= 3 ? A1 : A2;
    const w = (basisScratch[k] ?? 0) * conv;
    const base = k * 3;
    r += (sh27[base] ?? 0) * w;
    g += (sh27[base + 1] ?? 0) * w;
    b += (sh27[base + 2] ?? 0) * w;
  }
  return [clampColor(r, 1.5), clampColor(g, 1.5), clampColor(b, 1.5)];
}

/** Converts correlated color temperature (Kelvin, `2200..9000 K`) into approximate linear RGB. */
export function kelvinToLinearRgb(kelvin: number): [number, number, number] {
  const k = Math.max(2_200, Math.min(9_000, Number.isFinite(kelvin) ? kelvin : 5_500)) / 100;
  const r = k <= 66 ? 1.0 : clamp01(1.292936186 * (k - 60) ** -0.1332047592);
  const g =
    k <= 66
      ? clamp01(0.3900815787 * Math.log(k) - 0.6318414438)
      : clamp01(1.1298908608 * (k - 60) ** -0.0755148492);
  const b =
    k >= 66 ? 1.0 : k <= 19 ? 0.0 : clamp01(0.5432067891 * Math.log(k - 10) - 1.1962540891);
  return [
    Math.round(r ** 2.2 * 10_000) / 10_000,
    Math.round(g ** 2.2 * 10_000) / 10_000,
    Math.round(b ** 2.2 * 10_000) / 10_000,
  ];
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 10_000) / 10_000;
}

/**
 * Pure MIT-compatible L2 (9-band SH) ambient room-probe relighting engine for
 * `USC-ICT/ICT-FaceKit` + VRM 1.0 avatars.
 */
export class AmbientRelightingEngine {
  private enabled: boolean;
  private readonly emaAlpha: number;
  private readonly currentSh = new Float32Array(SH_L2_BAND_COUNT * 3);
  private readonly scratchSh = new Float32Array(SH_L2_BAND_COUNT * 3);
  private readonly scratchBasis = new Float32Array(SH_L2_BAND_COUNT);
  private initialized = false;
  private frameIndex = 0;
  private readonly recentFrameMs: number[] = [];
  private withinBudgetFrames = 0;
  private volatileProbeBytesZeroized = 0;
  private lastDominantDir: [number, number, number] | null = null;
  private lastAmbientColor: [number, number, number] | null = null;

  constructor(options: { readonly enabled?: boolean; readonly emaAlpha?: number } = {}) {
    this.enabled = options.enabled !== false;
    this.emaAlpha = Math.max(0.05, Math.min(1.0, options.emaAlpha ?? 0.35));
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = Boolean(enabled);
  }

  /**
   * Projects a downsampled equirectangular volatile RAM room probe directly into 9 RGB L2 SH
   * bands (`< 2.0 ms` at `60 FPS`), zeroizing `input.pixels` inside `finally`.
   */
  stepFromVolatileRoomProbe(input: VolatileProbeBufferInput): AmbientRelightingFrame {
    const t0 = performance.now();
    const shouldZeroize = input.zeroizeAfterProject !== false;
    const byteLen = input.pixels.byteLength;
    try {
      this.scratchSh.fill(0);
      const w = Number.isFinite(input.width) ? Math.max(1, Math.min(256, Math.trunc(input.width))) : 1;
      const h = Number.isFinite(input.height) ? Math.max(1, Math.min(128, Math.trunc(input.height))) : 1;
      const ch = input.channels === 3 ? 3 : 4;
      const expected = w * h * ch;
      const usableLen = Math.min(byteLen, expected);

      // Adaptive stride keeps worst-case CPU+GPU prep strictly << 2 ms even for larger probes
      const stepX = w > 64 ? Math.ceil(w / 64) : 1;
      const stepY = h > 32 ? Math.ceil(h / 32) : 1;
      let totalWeight = 0;

      for (let py = 0; py < h; py += stepY) {
        const theta = ((py + 0.5) / h) * Math.PI;
        const sinTheta = Math.sin(theta);
        const cosTheta = Math.cos(theta);
        for (let px = 0; px < w; px += stepX) {
          const offset = (py * w + px) * ch;
          if (offset + 2 >= usableLen) continue;
          const phi = ((px + 0.5) / w) * Math.PI * 2;
          const dx = sinTheta * Math.cos(phi);
          const dy = cosTheta;
          const dz = sinTheta * Math.sin(phi);
          const weight = Math.max(1e-4, sinTheta);
          totalWeight += weight;

          const lr = srgbByteToLinear(input.pixels[offset] ?? 0);
          const lg = srgbByteToLinear(input.pixels[offset + 1] ?? 0);
          const lb = srgbByteToLinear(input.pixels[offset + 2] ?? 0);

          evaluateShL2Basis(dx, dy, dz, this.scratchBasis);
          for (let k = 0; k < SH_L2_BAND_COUNT; k += 1) {
            const bw = (this.scratchBasis[k] ?? 0) * weight;
            const idx = k * 3;
            this.scratchSh[idx] = (this.scratchSh[idx] ?? 0) + lr * bw;
            this.scratchSh[idx + 1] = (this.scratchSh[idx + 1] ?? 0) + lg * bw;
            this.scratchSh[idx + 2] = (this.scratchSh[idx + 2] ?? 0) + lb * bw;
          }
        }
      }

      const norm = totalWeight > 0 ? (4 * Math.PI) / totalWeight : 1;
      for (let i = 0; i < this.scratchSh.length; i += 1) {
        this.scratchSh[i] = (this.scratchSh[i] ?? 0) * norm;
      }

      return this.finalizeFrame(t0, shouldZeroize ? byteLen : 0);
    } finally {
      if (shouldZeroize) {
        input.pixels.fill(0);
        this.volatileProbeBytesZeroized += byteLen;
      }
    }
  }

  /**
   * Projects explicit directional/bounce room-zone light probes (e.g. ceiling lamp, monitor spill,
   * window light) into 9 RGB L2 SH bands (`< 0.1 ms`).
   */
  stepFromLightProbes(probes: readonly RoomLightProbeSample[]): AmbientRelightingFrame {
    const t0 = performance.now();
    this.scratchSh.fill(0);
    let totalWeight = 0;
    for (const p of probes) {
      const w = Number.isFinite(p.weight) && p.weight > 0 ? p.weight : 0;
      if (w <= 0) continue;
      const cr = Number.isFinite(p.color[0]) ? Math.max(0, Math.min(4, p.color[0])) : 0;
      const cg = Number.isFinite(p.color[1]) ? Math.max(0, Math.min(4, p.color[1])) : 0;
      const cb = Number.isFinite(p.color[2]) ? Math.max(0, Math.min(4, p.color[2])) : 0;
      const [dx, dy, dz] = normalizeVec3(p.direction[0], p.direction[1], p.direction[2]);
      evaluateShL2Basis(dx, dy, dz, this.scratchBasis);
      totalWeight += w;
      for (let k = 0; k < SH_L2_BAND_COUNT; k += 1) {
        const bw = (this.scratchBasis[k] ?? 0) * w;
        const idx = k * 3;
        this.scratchSh[idx] = (this.scratchSh[idx] ?? 0) + cr * bw;
        this.scratchSh[idx + 1] = (this.scratchSh[idx + 1] ?? 0) + cg * bw;
        this.scratchSh[idx + 2] = (this.scratchSh[idx + 2] ?? 0) + cb * bw;
      }
    }
    if (totalWeight > 0) {
      const scale = (4 * Math.PI) / totalWeight;
      for (let i = 0; i < this.scratchSh.length; i += 1) {
        this.scratchSh[i] = (this.scratchSh[i] ?? 0) * scale;
      }
    }
    return this.finalizeFrame(t0, 0);
  }

  /** Synthesizes clean neutral-warm desk room probes from Kelvin temperature + monitor bounce. */
  stepFromRoomEnvironment(options: {
    readonly ceilingKelvin?: number;
    readonly ceilingIntensity?: number;
    readonly monitorRgb?: readonly [number, number, number];
    readonly windowDir?: readonly [number, number, number];
    readonly windowIntensity?: number;
  } = {}): AmbientRelightingFrame {
    const ceilColor = kelvinToLinearRgb(options.ceilingKelvin ?? 4_400);
    const ceilI = Math.max(0.1, Math.min(2.0, options.ceilingIntensity ?? 0.85));
    const mon = options.monitorRgb ?? [0.42, 0.56, 0.78];
    const winDir = options.windowDir ?? [-0.65, 0.42, 0.63];
    const winI = Math.max(0, Math.min(2.0, options.windowIntensity ?? 0.55));
    return this.stepFromLightProbes([
      {
        direction: [0.05, 0.96, 0.27],
        color: [ceilColor[0] * ceilI, ceilColor[1] * ceilI, ceilColor[2] * ceilI],
        weight: 1.6,
      },
      {
        direction: [0.0, -0.15, -0.98],
        color: [mon[0] * 0.65, mon[1] * 0.65, mon[2] * 0.65],
        weight: 0.9,
      },
      {
        direction: winDir,
        color: [0.92 * winI, 0.95 * winI, 1.0 * winI],
        weight: 1.0,
      },
      {
        direction: [0.0, -1.0, 0.0],
        color: [0.22, 0.2, 0.19],
        weight: 0.7,
      },
    ]);
  }

  private finalizeFrame(t0: number, zeroizedInputBytes: number): AmbientRelightingFrame {
    const a = this.initialized ? this.emaAlpha : 1.0;
    for (let i = 0; i < this.currentSh.length; i += 1) {
      const cur = this.currentSh[i] ?? 0;
      const nxt = this.scratchSh[i] ?? 0;
      this.currentSh[i] = cur + (nxt - cur) * a;
    }
    this.initialized = true;

    // Optimal linear L1 SH dominant direction (pointing FROM avatar TOWARD brightest room light)
    const lumX =
      0.2126 * (this.currentSh[9] ?? 0) + 0.7152 * (this.currentSh[10] ?? 0) + 0.0722 * (this.currentSh[11] ?? 0);
    const lumY =
      0.2126 * (this.currentSh[3] ?? 0) + 0.7152 * (this.currentSh[4] ?? 0) + 0.0722 * (this.currentSh[5] ?? 0);
    const lumZ =
      0.2126 * (this.currentSh[6] ?? 0) + 0.7152 * (this.currentSh[7] ?? 0) + 0.0722 * (this.currentSh[8] ?? 0);
    const [towardX, towardY, towardZ] = normalizeVec3(lumX, lumY, lumZ);
    // Babylon DirectionalLight direction points FROM light TOWARD scene
    const dominantLightDir: [number, number, number] = [
      Math.round(-towardX * 10_000) / 10_000,
      Math.round(-towardY * 10_000) / 10_000,
      Math.round(-towardZ * 10_000) / 10_000,
    ];

    const keyIrr = evaluateShL2Irradiance(this.currentSh, towardX, towardY, towardZ, this.scratchBasis);
    const skyIrr = evaluateShL2Irradiance(this.currentSh, 0, 1, 0, this.scratchBasis);
    const groundIrr = evaluateShL2Irradiance(this.currentSh, 0, -1, 0, this.scratchBasis);
    const rimIrr = evaluateShL2Irradiance(
      this.currentSh,
      -towardX,
      Math.max(0.2, towardY * 0.5),
      -towardZ,
      this.scratchBasis,
    );

    const dcAmbient: [number, number, number] = [
      clampColor((this.currentSh[0] ?? 0) * Y00 * 0.85 + skyIrr[0] * 0.25, 1.2),
      clampColor((this.currentSh[1] ?? 0) * Y00 * 0.85 + skyIrr[1] * 0.25, 1.2),
      clampColor((this.currentSh[2] ?? 0) * Y00 * 0.85 + skyIrr[2] * 0.25, 1.2),
    ];

    const shCoefficientsRgb: [number, number, number][] = [];
    for (let k = 0; k < SH_L2_BAND_COUNT; k += 1) {
      const idx = k * 3;
      shCoefficientsRgb.push([
        Math.round((this.currentSh[idx] ?? 0) * 10_000) / 10_000,
        Math.round((this.currentSh[idx + 1] ?? 0) * 10_000) / 10_000,
        Math.round((this.currentSh[idx + 2] ?? 0) * 10_000) / 10_000,
      ]);
    }

    const sunPeak = Math.max(keyIrr[0], keyIrr[1], keyIrr[2], 0.01);
    const skyPeak = Math.max(skyIrr[0], skyIrr[1], skyIrr[2], 0.01);
    const stageLightingState: StageLightingState = {
      skyColor: [
        clamp01(skyIrr[0] / skyPeak),
        clamp01(skyIrr[1] / skyPeak),
        clamp01(skyIrr[2] / skyPeak),
      ],
      groundColor: [clamp01(groundIrr[0]), clamp01(groundIrr[1]), clamp01(groundIrr[2])],
      sunColor: [
        clamp01(keyIrr[0] / sunPeak),
        clamp01(keyIrr[1] / sunPeak),
        clamp01(keyIrr[2] / sunPeak),
      ],
      sunDirection: dominantLightDir,
      skyIntensity: Math.round(Math.min(1.0, Math.max(0.2, skyPeak * 0.65)) * 1000) / 1000,
      sunIntensity: Math.round(Math.min(1.25, Math.max(0.35, sunPeak * 0.9)) * 1000) / 1000,
      ambientColor: [clamp01(dcAmbient[0]), clamp01(dcAmbient[1]), clamp01(dcAmbient[2])],
      period: "midday",
    };

    const mtoonUniforms: AmbientRelightingMtoonUniforms = {
      lightDir: dominantLightDir,
      lightColor: keyIrr,
      ambientColor: dcAmbient,
    };

    const computeMs = Math.round((performance.now() - t0) * 10_000) / 10_000;
    const within2MsBudget = computeMs < AMBIENT_RELIGHTING_BUDGET_MS;
    this.frameIndex += 1;
    if (within2MsBudget) this.withinBudgetFrames += 1;
    this.recentFrameMs.push(computeMs);
    if (this.recentFrameMs.length > 240) this.recentFrameMs.shift();
    this.lastDominantDir = dominantLightDir;
    this.lastAmbientColor = dcAmbient;

    return {
      shCoefficientsRgb,
      dominantLightDir,
      dominantLightColor: keyIrr,
      ambientFillColor: dcAmbient,
      groundBounceColor: groundIrr,
      rimBounceColor: rimIrr,
      mtoonUniforms,
      stageLightingState,
      computeMs,
      within2MsBudget,
      zeroizedInputBytes,
      frameIndex: this.frameIndex,
      metadata: ICT_FACEKIT_RELIGHTING_METADATA,
    };
  }

  getTelemetry(): AmbientRelightingTelemetry {
    const lastFrameMs =
      this.recentFrameMs.length > 0 ? (this.recentFrameMs[this.recentFrameMs.length - 1] ?? null) : null;
    const maxFrameMs =
      this.recentFrameMs.length > 0
        ? Math.round(Math.max(...this.recentFrameMs) * 10_000) / 10_000
        : null;
    return {
      enabled: this.enabled,
      flameFree: true,
      flameHashCount: 0,
      spdxLicense: "MIT",
      assetFamily: "USC-ICT/ICT-FaceKit",
      customModCompatible: true,
      shOrder: 2,
      shBandCount: SH_L2_BAND_COUNT,
      targetFps: AMBIENT_RELIGHTING_TARGET_FPS,
      frameBudgetMs: AMBIENT_RELIGHTING_BUDGET_MS,
      hasSamples: this.frameIndex > 0,
      framesComputed: this.frameIndex,
      lastFrameMs,
      p50FrameMs: percentile(this.recentFrameMs, 50),
      p95FrameMs: percentile(this.recentFrameMs, 95),
      maxFrameMs,
      withinBudgetRate:
        this.frameIndex > 0
          ? Math.round((this.withinBudgetFrames / this.frameIndex) * 10_000) / 10_000
          : null,
      volatileProbeBytesZeroized: this.volatileProbeBytesZeroized,
      lastDominantDir: this.lastDominantDir ? [...this.lastDominantDir] : null,
      lastAmbientColor: this.lastAmbientColor ? [...this.lastAmbientColor] : null,
    };
  }

  reset(): void {
    this.currentSh.fill(0);
    this.scratchSh.fill(0);
    this.initialized = false;
    this.frameIndex = 0;
    this.withinBudgetFrames = 0;
    this.volatileProbeBytesZeroized = 0;
    this.recentFrameMs.length = 0;
    this.lastDominantDir = null;
    this.lastAmbientColor = null;
  }
}
