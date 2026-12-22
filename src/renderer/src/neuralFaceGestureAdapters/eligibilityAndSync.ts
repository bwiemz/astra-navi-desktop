import type { QuatTuple } from "../../../shared/vrma.ts";
import type {
  NeuralAdapterEligibility,
  NeuralAdapterEligibilityOptions,
} from "./types.ts";

export function clamp01(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

const DEG_TO_RAD = Math.PI / 180;

export function eulerDegToQuat(pitchDeg: number, yawDeg: number, rollDeg: number): QuatTuple {
  const x = pitchDeg * DEG_TO_RAD * 0.5;
  const y = yawDeg * DEG_TO_RAD * 0.5;
  const z = rollDeg * DEG_TO_RAD * 0.5;
  const cx = Math.cos(x);
  const sx = Math.sin(x);
  const cy = Math.cos(y);
  const sy = Math.sin(y);
  const cz = Math.cos(z);
  const sz = Math.sin(z);
  return [
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz - sx * sy * cz,
    cx * cy * cz + sx * sy * sz,
  ];
}

/** Evaluates opt-in eligibility for Audio2Face-3D or DiffSHEG/GestureLSM (0-VRAM heuristic default!). */
export function evaluateNeuralAvatarAdapterEligibilityImpl(
  options: NeuralAdapterEligibilityOptions,
  requirements: { minVramGb: number; minFreeVramGb: number; label: string },
  limits: { max16GbVramCeilingMiB: number; maxPowerDeltaWatts: number },
): NeuralAdapterEligibility {
  if (options.userOptIn !== true) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `${requirements.label} is strictly opt-in (off by default); using 0-VRAM heuristics.`,
    };
  }
  if (options.handsOff === true) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: "Hands-Off active; yielding neural avatar adapter to 0-VRAM heuristics.",
    };
  }
  if (options.gameModeActive === true) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: "Game Mode active; yielding GPU VRAM to game and using 0-VRAM heuristics.",
    };
  }
  if (options.reducedMotion === true) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: "Reduced-motion preference active; keeping calm heuristic motion.",
    };
  }
  if (
    options.modelProfile === "audio2face-3d-v3.0-byo" &&
    options.byoNvidiaLicenseAccepted !== true
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason:
        "Audio2Face-3D v3.0 (NVIDIA Open Model License) is strictly opt-in BYO and requires explicit byoNvidiaLicenseAccepted=true; using 0-VRAM heuristics.",
    };
  }
  if (
    (options.modelProfile === "gesturelsm-byo-beat2" || options.byoGestureCheckpoint === true) &&
    options.byoGestureBeat2LicenseAccepted !== true
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason:
        "BYO GestureLSM/BEAT2 co-speech checkpoint is strictly opt-in and requires explicit byoGestureBeat2LicenseAccepted=true; using 0-VRAM heuristics.",
    };
  }
  // Phase v5.2 ResourceGovernor kill-criterion: fail closed on non-finite/negative or > 40 W power telemetry.
  if (options.incrementalGpuPowerWatts !== undefined) {
    if (
      typeof options.incrementalGpuPowerWatts !== "number" ||
      !Number.isFinite(options.incrementalGpuPowerWatts) ||
      options.incrementalGpuPowerWatts < 0
    ) {
      return {
        eligible: false,
        mode: "heuristic-zero-vram",
        reason: `ResourceGovernor v5.2 fail-closed: invalid incrementalGpuPowerWatts (${String(options.incrementalGpuPowerWatts)}); using 0-VRAM heuristics.`,
      };
    }
    if (options.incrementalGpuPowerWatts > limits.maxPowerDeltaWatts) {
      return {
        eligible: false,
        mode: "heuristic-zero-vram",
        reason: `ResourceGovernor v5.2 kill-criterion tripped: incremental GPU power (${options.incrementalGpuPowerWatts.toFixed(1)} W) exceeds ${limits.maxPowerDeltaWatts} W ceiling; using 0-VRAM heuristics.`,
      };
    }
  }
  // Phase v5.2 ResourceGovernor fail-closed on non-finite/negative projectedTotalVramMiB regardless of tier.
  if (options.projectedTotalVramMiB !== undefined) {
    if (
      typeof options.projectedTotalVramMiB !== "number" ||
      !Number.isFinite(options.projectedTotalVramMiB) ||
      options.projectedTotalVramMiB < 0
    ) {
      return {
        eligible: false,
        mode: "heuristic-zero-vram",
        reason: `ResourceGovernor v5.2 fail-closed: invalid projectedTotalVramMiB (${String(options.projectedTotalVramMiB)}); using 0-VRAM heuristics.`,
      };
    }
  }
  if (options.lanPinnedVerified === true) {
    return {
      eligible: true,
      mode: "neural-opt-in",
      reason: `Approved ${requirements.label} over verified pinned-mTLS LAN.`,
    };
  }
  if (
    options.totalVramGb !== undefined &&
    (typeof options.totalVramGb !== "number" ||
      !Number.isFinite(options.totalVramGb) ||
      options.totalVramGb < 0)
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `Invalid totalVramGb (${String(options.totalVramGb)}); using 0-VRAM heuristics.`,
    };
  }
  if (
    options.freeVramGb !== undefined &&
    options.freeVramGb !== null &&
    (typeof options.freeVramGb !== "number" ||
      !Number.isFinite(options.freeVramGb) ||
      options.freeVramGb < 0)
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `Invalid freeVramGb (${String(options.freeVramGb)}); using 0-VRAM heuristics.`,
    };
  }
  const totalVramGb =
    typeof options.totalVramGb === "number" && Number.isFinite(options.totalVramGb)
      ? options.totalVramGb
      : 0;
  // Phase v5.2 ResourceGovernor kill-criterion: on <= 16 GB consumer GPUs, VRAM projection > 14.5 GB (14,848 MiB) auto-downgrades!
  if (
    totalVramGb <= 16 &&
    options.projectedTotalVramMiB !== undefined &&
    options.projectedTotalVramMiB > limits.max16GbVramCeilingMiB
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `ResourceGovernor v5.2 kill-criterion tripped: projected 16 GB GPU VRAM (${Math.round(options.projectedTotalVramMiB)} MiB) exceeds 14.5 GB (${limits.max16GbVramCeilingMiB} MiB) ceiling; keeping ${requirements.label} disabled (0-VRAM heuristics).`,
    };
  }
  if (totalVramGb < requirements.minVramGb) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `${requirements.label} requires >= ${requirements.minVramGb} GB VRAM (detected ${totalVramGb.toFixed(1)} GB); using 0-VRAM heuristics.`,
    };
  }
  if (
    typeof options.freeVramGb === "number" &&
    Number.isFinite(options.freeVramGb) &&
    options.freeVramGb < requirements.minFreeVramGb
  ) {
    return {
      eligible: false,
      mode: "heuristic-zero-vram",
      reason: `Free VRAM (${options.freeVramGb.toFixed(2)} GB) is below ${requirements.minFreeVramGb.toFixed(1)} GB headroom; using 0-VRAM heuristics.`,
    };
  }
  return {
    eligible: true,
    mode: "neural-opt-in",
    reason: `Approved local ${requirements.label} (${totalVramGb.toFixed(1)} GB VRAM).`,
  };
}
