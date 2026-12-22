import type { SentinelBackendKind } from "../sentinelPlane.ts";
import type { ThermalVramPolicyDirective } from "../thermalVramArbiter.ts";
import { GIB, MIB } from "./tierProfiles.ts";
import type {
  CoWorkingVisionGateDecision,
  CoWorkingVisionGateRequest,
  InternalResourceSlot,
  OnnxPoolSessionSnapshot,
} from "./types.ts";

export const CO_WORKING_TILED_DETECTOR_WORKLOAD = {
  id: "sight-tiled-cowork-detector",
  label: "Sight Tiled Co-Working Change Detector (RAM-only)",
  backend: "deterministic-cpu" as SentinelBackendKind,
  estimatedRamBytes: 4 * MIB,
  requestedVramBytes: 0,
} as const;

export const DEFAULT_SENTINEL_WORKLOADS: readonly {
  id: string;
  label: string;
  backend: SentinelBackendKind;
  estimatedRamBytes: number;
}[] = [
  {
    id: "care-cpu-span-verifier",
    label: "CARE + CpuSpanVerifier Runtime Truth Guard",
    backend: "deterministic-cpu",
    estimatedRamBytes: 12 * MIB,
  },
  {
    id: "vigil-efsm",
    label: "Vigil EFSM & ToolSequenceGuard Sentinel",
    backend: "deterministic-cpu",
    estimatedRamBytes: 8 * MIB,
  },
  {
    id: "conformal-entropy-sentinel",
    label: "Conformal Span-Entropy Calibration Sentinel",
    backend: "deterministic-cpu",
    estimatedRamBytes: 16 * MIB,
  },
];

/**
 * Pure policy evaluation for foreground co-working vision follow-up reads
 * (`accessibility_read`, `cropped_ocr`, `full_vlm`).
 */
export function evaluateCoWorkingVisionGateImpl(
  req: CoWorkingVisionGateRequest,
  context: {
    thermal: ThermalVramPolicyDirective;
    onnxSessions: readonly OnnxPoolSessionSnapshot[];
    slots: Iterable<InternalResourceSlot>;
    getCpuRamCapBytes: () => number;
    getBaselineRamBytes: () => number;
  },
): CoWorkingVisionGateDecision {
  const { thermal } = context;

  if (req.handsOffOrLocked) {
    return {
      allowed: false,
      effectiveKind: "none",
      device: "denied",
      requiresVramBytes: 0,
      thermalState: thermal.state,
      reason: "Hands-Off or vault lock active: co-working visual follow-up denied.",
    };
  }

  if (req.privateWindow) {
    return {
      allowed: false,
      effectiveKind: "none",
      device: "denied",
      requiresVramBytes: 0,
      thermalState: thermal.state,
      reason: "Private or excluded window active: co-working visual follow-up denied.",
    };
  }

  if (req.gameActive) {
    return {
      allowed: false,
      effectiveKind: "none",
      device: "denied",
      requiresVramBytes: 0,
      thermalState: thermal.state,
      reason:
        "Protected Game Mode active: surface capture and vision inference suspended; use permitted external event streams only.",
    };
  }

  if (!req.sessionActive || req.idleDesktop) {
    return {
      allowed: false,
      effectiveKind: "none",
      device: "denied",
      requiresVramBytes: 0,
      thermalState: thermal.state,
      reason:
        "No active foreground co-working session (or desktop idle): continuous background vision inference is forbidden.",
    };
  }

  if (req.requestedKind === "full_vlm") {
    if (!req.explicitUserVlmRequest) {
      return {
        allowed: false,
        effectiveKind: "none",
        device: "denied",
        requiresVramBytes: 0,
        thermalState: thermal.state,
        reason:
          "Automatic full-screen VLM calls are forbidden on tiled visual changes; prefer accessibility read or cropped OCR.",
      };
    }
    if (thermal.yieldAuxiliaryOnnxAndVision || thermal.pauseDreamingAndMissions) {
      return {
        allowed: false,
        effectiveKind: "none",
        device: "denied",
        requiresVramBytes: 0,
        thermalState: thermal.state,
        reason: `GPU thermal/VRAM policy (${thermal.state}) forbids escalating co-working follow-up to full VLM.`,
      };
    }
    return {
      allowed: true,
      effectiveKind: "full_vlm",
      device: "cpu",
      requiresVramBytes: 0,
      thermalState: thermal.state,
      reason: "Explicit user-requested VLM escalation permitted under ResourceGovernor control.",
    };
  }

  if (req.requestedKind === "accessibility_read") {
    return {
      allowed: true,
      effectiveKind: "accessibility_read",
      device: "cpu",
      requiresVramBytes: 0,
      thermalState: thermal.state,
      reason: "OS/accessibility read permitted (0 VRAM, 0 model RAM).",
    };
  }

  // `cropped_ocr`: enforce thermal emergency pause and CPU RAM cap headroom.
  if (thermal.pauseDreamingAndMissions) {
    return {
      allowed: false,
      effectiveKind: "none",
      device: "denied",
      requiresVramBytes: 0,
      thermalState: thermal.state,
      reason:
        "GPU/thermal emergency_pause active: deferring cropped OCR follow-up to protect host responsiveness.",
    };
  }

  const ocrResident = context.onnxSessions.some((s) => s.id === "ocr:ppocrv4");
  const neededRamBytes = ocrResident
    ? 0
    : Math.max(0, Math.round(req.estimatedRamBytes ?? 180 * MIB));
  if (neededRamBytes > 0) {
    const cpuRamCapBytes = context.getCpuRamCapBytes();
    const baselineRam = context.getBaselineRamBytes();
    let reclaimableRam = 0;
    for (const s of context.onnxSessions) {
      if (s.activeUsers === 0 && s.estimatedRamBytes > 0) reclaimableRam += s.estimatedRamBytes;
    }
    for (const s of context.slots) {
      if (s.evictable && s.priority < 50 && s.ramBytes > 0) reclaimableRam += s.ramBytes;
    }
    const availableRam = Math.max(0, cpuRamCapBytes - baselineRam + reclaimableRam);
    if (neededRamBytes > availableRam) {
      return {
        allowed: false,
        effectiveKind: "none",
        device: "denied",
        requiresVramBytes: 0,
        thermalState: thermal.state,
        reason: `CPU RAM cap (${(cpuRamCapBytes / GIB).toFixed(1)} GiB) lacks headroom for cropped OCR follow-up; prefer accessibility events.`,
      };
    }
  }

  return {
    allowed: true,
    effectiveKind: "cropped_ocr",
    device: "cpu",
    requiresVramBytes: 0,
    thermalState: thermal.state,
    reason: "Cropped OCR follow-up permitted on CPU (0 VRAM) within ResourceGovernor RAM cap.",
  };
}
