import type { PinnedDigest } from "../pinnedDigest.ts";

export type HubPinnedFile = PinnedDigest & { readonly size: number };

export interface HubPinnedRepo {
  readonly revision: string;
  readonly files: Readonly<Record<string, HubPinnedFile>>;
}

export type OptInFaceDetectorId = "ultraface-rfb-320" | "blazeface-short-range";

/**
 * Metadata for opt-in, default-OFF, Renderer-WebWorker-only ONNX face detectors (`A-6`).
 *
 * Security & privacy invariants:
 * - Strictly opt-in (`defaultEnabled: false`, `optInOnly: true`) — NEVER downloaded on default boot.
 * - Executes exclusively inside a sandboxed Renderer WebWorker in volatile RAM (`rendererWorkerOnly: true`,
 *   `ramOnly: true`); zero raw RGB webcam frames ever cross Electron IPC to main or daemon.
 * - Weights MUST match the pinned SHA-256 before ONNX Runtime instantiates a session; when weights are
 *   not present or consent is not granted, `HologramWebcamDriver` falls back cleanly to `32x24` luma.
 */
export interface OptInFaceDetectorModelPin {
  readonly id: OptInFaceDetectorId;
  readonly name: string;
  readonly architecture: "ultraface-rfb-320" | "blazeface-short-range";
  readonly license: string;
  readonly repo: string;
  readonly revision: string;
  readonly filePath: string;
  readonly file: HubPinnedFile & { readonly sha256: string };
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly supportsEyeKeypoints: boolean;
  readonly defaultEnabled: false;
  readonly optInOnly: true;
  readonly rendererWorkerOnly: true;
  readonly ramOnly: true;
  /**
   * True ONLY when `revision` and `file.sha256` have been verified against the live upstream
   * release artifacts. Placeholder pins MUST remain `false` so remote downloads fail closed.
   */
  readonly verifiedUpstreamPin: boolean;
}

export type ByoFaceDetectorValidationErrorCode =
  | "consent-required"
  | "empty-path"
  | "control-chars"
  | "remote-uri"
  | "unc-path"
  | "relative-path"
  | "path-traversal"
  | "invalid-extension"
  | "outside-allowed-root"
  | "symlink-disallowed"
  | "not-regular-file"
  | "invalid-size"
  | "invalid-sha256"
  | "unverified-placeholder-pin"
  | "sha256-mismatch"
  | "io-error";

export interface ByoFaceDetectorPathValidationOptions {
  /** Optional root directory the local `.onnx` file MUST stay strictly contained within. */
  allowedRoot?: string;
  /** Optional byte ceiling (defaults to `MAX_BYO_FACE_DETECTOR_ONNX_BYTES`). */
  maxBytes?: number;
}

export type ByoFaceDetectorPathValidationResult =
  | { ok: true; resolvedPath: string; sizeBytes: number }
  | { ok: false; code: ByoFaceDetectorValidationErrorCode; error: string };

export interface LoadVerifiedByoFaceDetectorOptions {
  /** Absolute local path to the user-supplied `.onnx` model file. */
  path: string;
  /** Required 64-hex SHA-256 digest of the local `.onnx` file. */
  expectedSha256: string;
  /** Explicit user opt-in consent (`A-6` is strictly OFF by default). */
  consentGranted: boolean;
  /** Optional containment root directory. */
  allowedRoot?: string;
  /** Optional max byte size (clamped to `MAX_BYO_FACE_DETECTOR_ONNX_BYTES`). */
  maxBytes?: number;
}

export type LoadVerifiedByoFaceDetectorResult =
  | {
      ok: true;
      resolvedPath: string;
      sha256: string;
      byteLength: number;
      bytes: Uint8Array;
    }
  | {
      ok: false;
      code: ByoFaceDetectorValidationErrorCode;
      error: string;
    };

export type OptInVoiceModelId =
  | "smart-turn-v3-int8"
  | "moonshine-v2-streaming-tiny"
  | "moonshine-v2-streaming-small"
  | "moonshine-v2-streaming-medium";

export interface OptInVoiceModelPin {
  readonly id: OptInVoiceModelId;
  readonly name: string;
  readonly role: "semantic-endpointing" | "streaming-asr";
  readonly license: string;
  readonly repo: string;
  readonly revision: string;
  readonly githubRepo?: string;
  readonly githubRevision?: string;
  readonly filePath: string;
  readonly file: {
    readonly size: number;
    readonly sha256: string;
  };
  readonly gpuFilePath?: string;
  readonly gpuFile?: {
    readonly size: number;
    readonly sha256: string;
  };
  readonly sampleRate: 16_000;
  readonly maxWindowSeconds: number;
  readonly defaultEnabled: false;
  readonly optInOnly: true;
  readonly cpuOnly: true;
  /**
   * True ONLY when `revision` and `file.sha256` have been verified against live upstream
   * release artifacts. Placeholder pins MUST remain `false` so remote downloads fail closed.
   */
  readonly verifiedUpstreamPin: boolean;
}

export type OptInGroundingModelPinId =
  | "gta1-7b"
  | "ui-tars-1.5-7b"
  | "opencua-7b"
  | "omniparser-icon-detect-v3";

export interface OptInGroundingModelPin {
  readonly id: OptInGroundingModelPinId;
  readonly name: string;
  readonly role: "grounding-vlm-sidecar" | "grounding-local-convert" | "som-detector-seam";
  readonly spdxLicense: "Apache-2.0" | "MIT";
  readonly upstreamBaseRepo: string;
  readonly upstreamBaseRevision: string;
  readonly ggufRepo?: string;
  readonly ggufRevision?: string;
  readonly githubRepo?: string;
  readonly githubRevision?: string;
  readonly defaultEnabled: false;
  readonly optInOnly: true;
  readonly requiresLocalConversion?: boolean;
  readonly estimatedVramGb: number;
  readonly coordinateSpace: "qwen25-vl-smart-resize" | "normalized-1000" | "normalized-unit";
  readonly ggufModel: {
    readonly fileName: string;
    readonly url: string;
    readonly size: number;
    readonly sha256: string;
  } | null;
  readonly mmprojFiles: readonly {
    readonly variant: "Q8_0" | "f16";
    readonly fileName: string;
    readonly url: string;
    readonly size: number;
    readonly sha256: string;
  }[];
  readonly notes: string;
}

export type OptInReflexModelPinId =
  | "rf-detr"
  | "d-fine-n"
  | "nightwatch-0.8b"
  | "smolvlm2-256m"
  | "smolvlm2-500m"
  | "pykeio-ort";

export interface OptInReflexModelPin {
  readonly id: OptInReflexModelPinId;
  readonly name: string;
  readonly role: "s0-detector" | "s1-watcher" | "s1-micro-vlm-onnx" | "s0-runtime-crate";
  readonly spdxLicense: "Apache-2.0" | "MIT OR Apache-2.0";
  readonly hfRepo?: string;
  readonly hfRevision?: string;
  readonly githubRepo?: string;
  readonly githubRevision?: string;
  readonly upstreamBaseRepo?: string;
  readonly upstreamBaseRevision?: string;
  readonly allowedVariants?: readonly string[];
  readonly onnxOpset?: number;
  readonly crateVersion?: string;
  readonly rustEdition?: "2024";
  readonly rustMsrv?: string;
  readonly defaultEnabled: false;
  readonly optInOnly: true;
  readonly estimatedVramGb: number;
  readonly onnxFile: {
    readonly filePath: string;
    readonly url?: string;
    readonly size: number;
    readonly sha256: string;
  } | null;
  readonly notes: string;
}
