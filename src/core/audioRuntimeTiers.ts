import { performance } from "node:perf_hooks";
import {
  ByoSglangLladaClient,
  type ByoSglangConfig,
  type ByoSglangHealthResult,
} from "./blockDiffusionSidecar.ts";
import {
  ALLOWED_DEFAULT_SPDX_LICENSES,
  BLOCKED_SPDX_LICENSES,
  FORBIDDEN_CATALOG_IDENTIFIERS,
} from "./catalogPinning.ts";
import {
  buildAudioTaintContext,
  buildVllmOmniAudioChatBody,
  evaluateVllmOmniEnterpriseSelection,
  formatQuarantinedAudioTranscript,
  scrubAudioBuffer,
  validateAndBuildOmniAudioInput,
  withScrubbedOmniAudioPayload,
  type AudioTaintContext,
  type OmniAudioFormat,
} from "./omniAudioInput.ts";
import {
  ReceiptBoundUtteranceBus,
  type UtteranceEmissionDecision,
} from "./receiptUtteranceBus.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  evaluateVoicePresenceProviderPolicy,
  READ_ONLY_TALKER_TOOLS,
  type VoicePresenceProviderPolicyDecision,
} from "./talkerReasoner.ts";
import { isPrivateLanHost } from "./workerMesh.ts";

/**
 * Phase v6.2 Real 3-Tier Voice & Audio Runtime + BYO Sidecars (`src/core/audioRuntimeTiers.ts`).
 *
 * Implements Locked Decision 3 (strict SPDX / OS / consent enforcement, zero Electron imports):
 * 1. **Tier 1 — Default Cross-OS (`apache2_mit_default`, 100% Apache-2.0/MIT, Zero-Python):**
 *    Decoupled low-latency duplex (`AEC3/VAD` -> streaming ONNX STT / `llama-server` Thinker ->
 *    `ReceiptBoundUtteranceBus` -> streaming `kokoro-js` / `onnxVoice.ts`).
 * 2. **Tier 2 — Opt-In Linux/WSL2 Low-Latency Rust Sidecar (`kyutai_unmute_moshi`):**
 *    Real HTTP/WebSocket client for `kyutai-labs/moshi` `moshi-server` (`candle`) running
 *    `kyutai-labs/unmute` STT/TTS piped into Astra's `llama-server` (preserving GBNF tool calls,
 *    OWASP MCP10, *WhisperInject* `AudioTaintContext`, and `ReceiptBoundUtteranceBus`).
 *    Strictly gated behind:
 *    (a) Linux/WSL2 OS check (NEVER claiming native Windows or macOS!),
 *    (b) Explicit user `CC-BY-4.0` weights consent acceptance, AND
 *    (c) 40-hex commit SHA + SPDX catalog pin!
 * 3. **Tier 3 — Opt-In Enterprise LAN & BYO Sidecars (`vllm_omni_lan`, `sglang_llada_lan`,
 *    `audio2face_3d_byo`):**
 *    - Real LAN `vLLM-Omni` (`Apache-2.0`) `Qwen3-Omni-30B-A3B` OpenAI-compatible client wired
 *      directly to `omniAudioInput.ts` (*WhisperInject* quarantine + `finally` RAM scrubbing).
 *    - Real BYO `NVIDIA Audio2Face-3D` sidecar client (SDK MIT, training Apache-2.0,
 *      `Audio2Face-3D-v3.0` weights `NVIDIA-Open-Model-License`) driving VRM 1.0 ARKit 52
 *      blendshape frames, strictly gated on explicit NVIDIA Open Model License consent!
 *    - Real opt-in BYO LAN `SGLang` (`LLaDA 2.0`, Apache-2.0) via `ByoSglangLladaClient`.
 * 4. **Permanent Hard-Block Enforcement:**
 *    Fail-closed rejection of `CC-BY-NC-*`, `CC-BY-SA-*`, `nuXmv`, `GUAVA`, `DiffuCoder`,
 *    `Mercury 2`, `Meta Llama`, `LFM`, `Proprietary`, and `Non-Commercial`.
 */

export type AudioRuntimeTierId =
  | "apache2_mit_default"
  | "kyutai_unmute_moshi"
  | "vllm_omni_lan"
  | "sglang_llada_lan"
  | "audio2face_3d_byo";

export type AudioRuntimeConsentLicense = "CC-BY-4.0" | "NVIDIA-Open-Model-License";

export interface AudioRuntimeTierDescriptor {
  readonly id: AudioRuntimeTierId;
  readonly tierLevel: 1 | 2 | 3;
  readonly label: string;
  readonly spdxLicense: "Apache-2.0" | "MIT" | "CC-BY-4.0" | "NVIDIA-Open-Model-License";
  readonly codeLicense: "Apache-2.0" | "MIT";
  readonly weightsLicense: "Apache-2.0" | "MIT" | "CC-BY-4.0" | "NVIDIA-Open-Model-License";
  readonly defaultEnabled: boolean;
  readonly optInByo: boolean;
  readonly requiresConsentLicense: AudioRuntimeConsentLicense | null;
  readonly supportedPlatforms: readonly ("linux" | "win32" | "darwin")[];
  readonly linuxOrWsl2Only: boolean;
  readonly requiresZeroPython: boolean;
  readonly preservesGbnfTools: true;
  readonly preservesMcp10: true;
  readonly preservesAudioTaint: true;
  readonly readOnlyTalkerTools: readonly [];
  readonly upstreamRepo?: string;
  /** Exact 40-hex lowercase commit SHA when pinned to an upstream repo/checkpoint. */
  readonly upstreamRevision?: string;
  readonly notes: string;
}

/**
 * Exact 40-hex commit SHA + SPDX catalog pin for `kyutai-labs/moshi` / `kyutai-labs/unmute`
 * (`Apache-2.0` Rust `moshi-server` code + `CC-BY-4.0` STT/TTS weights).
 */
export const KYUTAI_UNMUTE_MOSHI_CATALOG_PIN = Object.freeze({
  id: "kyutai_unmute_moshi" as const,
  repo: "kyutai-labs/moshi",
  unmuteRepo: "kyutai-labs/unmute",
  upstreamRevision: "e6a55d2722a65870ef52a6c9f6ecfc0e90f38362",
  unmuteUpstreamRevision: "e348e567c7020d40020412024f7aa03c38a3bc3e",
  codeSpdxLicense: "Apache-2.0" as const,
  weightsSpdxLicense: "CC-BY-4.0" as const,
  linuxOrWsl2Only: true as const,
});

/**
 * Exact 40-hex commit SHA + SPDX catalog pin for `NVIDIA Audio2Face-3D-v3.0` BYO sidecar
 * (`MIT` SDK, `Apache-2.0` training scripts, `NVIDIA-Open-Model-License` weights).
 */
export const AUDIO2FACE_3D_BYO_CATALOG_PIN = Object.freeze({
  id: "audio2face_3d_byo" as const,
  repo: "NVIDIA/Audio2Face-3D",
  upstreamRevision: "4d61b6b81ad7b5108512ea0eab10d8712ea4a236",
  sdkSpdxLicense: "MIT" as const,
  trainingSpdxLicense: "Apache-2.0" as const,
  weightsSpdxLicense: "NVIDIA-Open-Model-License" as const,
});

export const AUDIO_RUNTIME_TIER_CATALOG: Readonly<
  Record<AudioRuntimeTierId, AudioRuntimeTierDescriptor>
> = Object.freeze({
  apache2_mit_default: Object.freeze({
    id: "apache2_mit_default" as const,
    tierLevel: 1 as const,
    label: "Tier 1 — Default Cross-OS Duplex (100% Apache-2.0 / MIT, Zero-Python)",
    spdxLicense: "Apache-2.0" as const,
    codeLicense: "MIT" as const,
    weightsLicense: "Apache-2.0" as const,
    defaultEnabled: true,
    optInByo: false,
    requiresConsentLicense: null,
    supportedPlatforms: ["linux", "win32", "darwin"] as const,
    linuxOrWsl2Only: false,
    requiresZeroPython: true,
    preservesGbnfTools: true as const,
    preservesMcp10: true as const,
    preservesAudioTaint: true as const,
    readOnlyTalkerTools: READ_ONLY_TALKER_TOOLS,
    notes:
      "Default 0-Python cross-OS decoupled duplex pipeline: AEC3/VAD -> streaming ONNX STT (Moonshine MIT / Whisper Apache-2.0) -> llama-server Thinker -> ReceiptBoundUtteranceBus -> streaming kokoro-js (Apache-2.0) / onnxVoice.ts.",
  }),
  kyutai_unmute_moshi: Object.freeze({
    id: "kyutai_unmute_moshi" as const,
    tierLevel: 2 as const,
    label: "Tier 2 — Kyutai Unmute / Moshi Rust Sidecar (Linux/WSL2 Only, Opt-In CC-BY-4.0)",
    spdxLicense: "CC-BY-4.0" as const,
    codeLicense: "Apache-2.0" as const,
    weightsLicense: "CC-BY-4.0" as const,
    defaultEnabled: false,
    optInByo: true,
    requiresConsentLicense: "CC-BY-4.0" as const,
    supportedPlatforms: ["linux"] as const,
    linuxOrWsl2Only: true,
    requiresZeroPython: true,
    preservesGbnfTools: true as const,
    preservesMcp10: true as const,
    preservesAudioTaint: true as const,
    readOnlyTalkerTools: READ_ONLY_TALKER_TOOLS,
    upstreamRepo: KYUTAI_UNMUTE_MOSHI_CATALOG_PIN.repo,
    upstreamRevision: KYUTAI_UNMUTE_MOSHI_CATALOG_PIN.upstreamRevision,
    notes:
      "Opt-in Linux/WSL2-only Rust candle moshi-server running Kyutai Unmute STT/TTS decoupled into Astra's llama-server (never native Windows; requires explicit CC-BY-4.0 weights consent).",
  }),
  vllm_omni_lan: Object.freeze({
    id: "vllm_omni_lan" as const,
    tierLevel: 3 as const,
    label: "Tier 3 — BYO Enterprise LAN vLLM-Omni (Qwen3-Omni-30B-A3B, Apache-2.0)",
    spdxLicense: "Apache-2.0" as const,
    codeLicense: "Apache-2.0" as const,
    weightsLicense: "Apache-2.0" as const,
    defaultEnabled: false,
    optInByo: true,
    requiresConsentLicense: null,
    supportedPlatforms: ["linux", "win32", "darwin"] as const,
    linuxOrWsl2Only: false,
    requiresZeroPython: true,
    preservesGbnfTools: true as const,
    preservesMcp10: true as const,
    preservesAudioTaint: true as const,
    readOnlyTalkerTools: READ_ONLY_TALKER_TOOLS,
    upstreamRepo: "Qwen/Qwen3-Omni-30B-A3B-Instruct",
    notes:
      "Opt-in BYO LAN vLLM-Omni endpoint wired to omniAudioInput.ts (WhisperInject quarantine + RAM scrubbing).",
  }),
  sglang_llada_lan: Object.freeze({
    id: "sglang_llada_lan" as const,
    tierLevel: 3 as const,
    label: "Tier 3 — BYO Enterprise LAN SGLang (LLaDA 2.0, Apache-2.0)",
    spdxLicense: "Apache-2.0" as const,
    codeLicense: "Apache-2.0" as const,
    weightsLicense: "Apache-2.0" as const,
    defaultEnabled: false,
    optInByo: true,
    requiresConsentLicense: null,
    supportedPlatforms: ["linux", "win32", "darwin"] as const,
    linuxOrWsl2Only: false,
    requiresZeroPython: true,
    preservesGbnfTools: true as const,
    preservesMcp10: true as const,
    preservesAudioTaint: true as const,
    readOnlyTalkerTools: READ_ONLY_TALKER_TOOLS,
    upstreamRepo: "inclusionAI/LLaDA2.0-mini",
    upstreamRevision: "dad945cac317da394b390f82c7b40691d8a881ed",
    notes:
      "Opt-in BYO LAN SGLang HTTP client (replaces retired local simulated block-diffusion; zero local bundled weights).",
  }),
  audio2face_3d_byo: Object.freeze({
    id: "audio2face_3d_byo" as const,
    tierLevel: 3 as const,
    label: "Tier 3 — BYO NVIDIA Audio2Face-3D v3.0 (ARKit 52 VRM Lip-Sync, NVIDIA Open Model License)",
    spdxLicense: "NVIDIA-Open-Model-License" as const,
    codeLicense: "MIT" as const,
    weightsLicense: "NVIDIA-Open-Model-License" as const,
    defaultEnabled: false,
    optInByo: true,
    requiresConsentLicense: "NVIDIA-Open-Model-License" as const,
    supportedPlatforms: ["linux", "win32"] as const,
    linuxOrWsl2Only: false,
    requiresZeroPython: true,
    preservesGbnfTools: true as const,
    preservesMcp10: true as const,
    preservesAudioTaint: true as const,
    readOnlyTalkerTools: READ_ONLY_TALKER_TOOLS,
    upstreamRepo: AUDIO2FACE_3D_BYO_CATALOG_PIN.repo,
    upstreamRevision: AUDIO2FACE_3D_BYO_CATALOG_PIN.upstreamRevision,
    notes:
      "Opt-in BYO NVIDIA Audio2Face-3D sidecar (SDK MIT, training Apache-2.0, Audio2Face-3D-v3.0 weights NVIDIA Open Model License) driving VRM 1.0 ARKit 52 blendshape frames.",
  }),
});

export const ALL_AUDIO_RUNTIME_TIER_IDS: readonly AudioRuntimeTierId[] = Object.freeze([
  "apache2_mit_default",
  "kyutai_unmute_moshi",
  "vllm_omni_lan",
  "sglang_llada_lan",
  "audio2face_3d_byo",
]);

// ─── Permanent Hard-Block License & Identifier Enforcement (Fail-Closed) ─────

const HEX40_RE = /^[a-f0-9]{40}$/;

const HARD_BLOCKED_LICENSE_RES: readonly { label: string; re: RegExp }[] = [
  { label: "CC-BY-NC-*", re: /cc[\s_-]?by[\s_-]?nc(?:[\s_-]?(?:sa|nd))?(?:[\s_-]?\d(?:\.\d)?)?/i },
  { label: "CC-BY-SA-*", re: /cc[\s_-]?by[\s_-]?sa(?:[\s_-]?\d(?:\.\d)?)?/i },
  ...BLOCKED_SPDX_LICENSES.map((lic) => ({
    label: lic,
    re: new RegExp(lic.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[- ]/g, "[\\s_-]?"), "i"),
  })),
];

const HARD_BLOCKED_IDENTIFIER_RES: readonly { label: string; re: RegExp }[] = [
  ...FORBIDDEN_CATALOG_IDENTIFIERS.map((ident) => ({
    label: ident,
    re: new RegExp(`(?<![A-Za-z])${ident.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[- ]/g, "[\\s_-]?")}(?![A-Za-z])`, "i"),
  })),
];

const ALLOWED_DEFAULT_LICENSE_SET = new Set<string>(ALLOWED_DEFAULT_SPDX_LICENSES);
const ALLOWED_OPT_IN_AUDIO_LICENSES = new Set<string>([
  ...ALLOWED_DEFAULT_SPDX_LICENSES,
  "CC-BY-4.0",
  "NVIDIA-Open-Model-License",
]);

export interface AudioModelLicenseCandidate {
  readonly id: string;
  readonly name?: string;
  readonly spdxLicense: string;
  readonly optInByo?: boolean;
  readonly upstreamRevision?: string;
  readonly notes?: string;
}

export interface AudioModelLicenseCheck {
  readonly allowed: boolean;
  readonly violations: readonly string[];
}

/**
 * Enforces Astra's permanent hard-block license & model denylist fail-closed:
 * - Hard-blocks `CC-BY-NC-*`, `CC-BY-SA-*`, `nuXmv`, `GUAVA`, `DiffuCoder`, `Mercury 2`,
 *   `Meta Llama`, `LFM`, `Llama-Community`, `LFM-Non-OSI`, `Proprietary`, `Non-Commercial`.
 * - Default (non-BYO) audio runtimes MUST be strictly `Apache-2.0`, `MIT`, or `BSD-3-Clause`.
 * - `CC-BY-4.0` and `NVIDIA-Open-Model-License` are allowed ONLY when `optInByo === true`
 *   AND (when `upstreamRevision` is supplied) pinned to a valid 40-hex lowercase commit SHA.
 */
export function validateAudioRuntimeModelLicense(
  candidate: AudioModelLicenseCandidate,
): AudioModelLicenseCheck {
  const violations: string[] = [];
  const identity = `${candidate.id} ${candidate.name ?? ""} ${candidate.notes ?? ""}`;
  const license = candidate.spdxLicense.trim();

  for (const { label, re } of HARD_BLOCKED_IDENTIFIER_RES) {
    if (re.test(identity)) {
      violations.push(`Permanent hard-block: forbidden identifier "${label}" in "${withoutSecrets(candidate.id)}".`);
    }
  }
  for (const { label, re } of HARD_BLOCKED_LICENSE_RES) {
    if (re.test(license) || re.test(candidate.notes ?? "")) {
      violations.push(`Permanent hard-block: forbidden license "${label}" (got "${withoutSecrets(license)}").`);
    }
  }

  if (!ALLOWED_OPT_IN_AUDIO_LICENSES.has(license)) {
    violations.push(
      `Disallowed SPDX license "${withoutSecrets(license)}": permitted audio licenses are Apache-2.0, MIT, BSD-3-Clause (default), or CC-BY-4.0 / NVIDIA-Open-Model-License (strictly opt-in BYO).`,
    );
  } else if (!ALLOWED_DEFAULT_LICENSE_SET.has(license) && candidate.optInByo !== true) {
    violations.push(
      `License "${license}" is strictly opt-in BYO and NEVER permitted as a bundled default.`,
    );
  }

  if (candidate.upstreamRevision !== undefined && !HEX40_RE.test(candidate.upstreamRevision.trim())) {
    violations.push(
      `Candidate "${withoutSecrets(candidate.id)}" upstreamRevision must be a 40-hex lowercase commit SHA.`,
    );
  }

  return { allowed: violations.length === 0, violations };
}

// ─── Loopback / Private-LAN Sidecar URL Validator ─────────────────────────────

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "metadata.google.internal",
  "metadata",
]);

function stripTrailingSlashes(pathname: string): string {
  let end = pathname.length;
  while (end > 0 && pathname.charCodeAt(end - 1) === 47) end -= 1;
  return pathname.slice(0, end);
}

/** Maximum response payload accepted from an Audio2Face-3D ARKit 52 stream (4 MiB). */
export const AUDIO2FACE_3D_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = res.headers?.get?.("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel?.().catch(() => undefined);
      throw new Error(`Response body exceeded maximum allowed size (${declared} > ${maxBytes} bytes).`);
    }
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`Response body exceeded maximum allowed size (> ${maxBytes} bytes).`);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`Response body exceeded maximum allowed size (> ${maxBytes} bytes).`);
  }
  return text;
}

function validateLocalOrLanHttpUrl(
  rawUrl: string | undefined,
  label: string,
  options: { allowWebSocket?: boolean } = {},
): { ok: true; originUrl: string; parsed: URL; isLoopback: boolean } | { ok: false; reason: string } {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return { ok: false, reason: `${label} endpoint URL is required.` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `${label} endpoint URL is malformed.` };
  }
  const allowedSchemes = options.allowWebSocket
    ? new Set(["http:", "https:", "ws:", "wss:"])
    : new Set(["http:", "https:"]);
  if (!allowedSchemes.has(parsed.protocol)) {
    return {
      ok: false,
      reason: `${label} endpoint uses unsupported scheme "${parsed.protocol}".`,
    };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: `${label} endpoint URL must not embed credentials.` };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || BLOCKED_METADATA_HOSTS.has(host)) {
    return { ok: false, reason: `${label} refused cloud metadata or empty host "${withoutSecrets(host)}".` };
  }
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!isLoopback && !isPrivateLanHost(host)) {
    return {
      ok: false,
      reason: `${label} refused public WAN host "${withoutSecrets(host)}" (loopback or private LAN only).`,
    };
  }
  return {
    ok: true,
    originUrl: `${parsed.origin}${stripTrailingSlashes(parsed.pathname)}`,
    parsed,
    isLoopback,
  };
}

// ─── Tier 2: Opt-In Linux/WSL2 Kyutai Unmute / Moshi Rust Sidecar Client ──────

export interface KyutaiUnmuteEligibilityOptions {
  readonly platform?: NodeJS.Platform;
  /** True when explicitly running under Linux or WSL2 (`platform === "linux"`). */
  readonly wsl2Detected?: boolean;
  readonly userOptIn: boolean;
  readonly ccBy40ConsentAccepted: boolean;
  readonly catalogCommitSha?: string;
}

export interface KyutaiUnmuteEligibilityResult {
  readonly allowed: boolean;
  readonly code:
    | "approved_linux_wsl2"
    | "os_unsupported_linux_wsl2_only"
    | "opt_in_required"
    | "cc_by_40_consent_required"
    | "invalid_catalog_pin";
  readonly reason: string;
}

/**
 * Enforces Tier 2 (`kyutai_unmute_moshi`) strict 3-lock gate:
 * 1. Linux / WSL2 OS boundary ONLY (never claiming native Windows or macOS!).
 * 2. Explicit user `CC-BY-4.0` weights consent acceptance.
 * 3. Valid 40-hex commit SHA + SPDX catalog pin (`KYUTAI_UNMUTE_MOSHI_CATALOG_PIN`).
 */
export function evaluateKyutaiUnmuteEligibility(
  options: KyutaiUnmuteEligibilityOptions,
): KyutaiUnmuteEligibilityResult {
  const platform = options.platform ?? process.platform;
  const isLinuxOrWsl2 = platform === "linux" || options.wsl2Detected === true;
  if (!isLinuxOrWsl2) {
    return {
      allowed: false,
      code: "os_unsupported_linux_wsl2_only",
      reason: `Kyutai Unmute/Moshi Rust sidecar is strictly Linux/WSL2 only (detected platform "${platform}"; native Windows/macOS use Tier 1 Apache-2.0/MIT duplex).`,
    };
  }
  if (options.userOptIn !== true) {
    return {
      allowed: false,
      code: "opt_in_required",
      reason: "Kyutai Unmute/Moshi Rust sidecar is strictly opt-in (off by default).",
    };
  }
  if (options.ccBy40ConsentAccepted !== true) {
    return {
      allowed: false,
      code: "cc_by_40_consent_required",
      reason:
        "Kyutai Unmute/Moshi STT/TTS weights require explicit user acceptance of the CC-BY-4.0 attribution license before enabling.",
    };
  }
  const pin = (options.catalogCommitSha ?? KYUTAI_UNMUTE_MOSHI_CATALOG_PIN.upstreamRevision).trim();
  const licenseCheck = validateAudioRuntimeModelLicense({
    id: KYUTAI_UNMUTE_MOSHI_CATALOG_PIN.id,
    name: "Kyutai Unmute/Moshi",
    spdxLicense: KYUTAI_UNMUTE_MOSHI_CATALOG_PIN.weightsSpdxLicense,
    optInByo: true,
    upstreamRevision: pin,
  });
  if (!HEX40_RE.test(pin) || !licenseCheck.allowed) {
    return {
      allowed: false,
      code: "invalid_catalog_pin",
      reason: `Kyutai Unmute/Moshi catalog pin invalid: ${licenseCheck.violations.join(" ") || "expected 40-hex commit SHA."}`,
    };
  }
  return {
    allowed: true,
    code: "approved_linux_wsl2",
    reason: `Approved Linux/WSL2 Kyutai Unmute/Moshi Rust sidecar (commit ${pin.slice(0, 12)}, CC-BY-4.0 weights consented, decoupled Thinker preserves GBNF/MCP10/taint).`,
  };
}

export interface KyutaiUnmuteClientOptions {
  readonly endpointUrl: string;
  readonly userOptIn: boolean;
  readonly ccBy40ConsentAccepted: boolean;
  readonly platform?: NodeJS.Platform;
  readonly wsl2Detected?: boolean;
  readonly catalogCommitSha?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface KyutaiRoundtripResult {
  readonly ok: boolean;
  readonly transcript: string;
  readonly quarantinedTranscript: string;
  readonly audioTaint: AudioTaintContext;
  readonly thinkerReply: string;
  readonly utteranceDecision: UtteranceEmissionDecision;
  readonly ttsPcmBytes: Buffer;
  readonly latencyMs: number;
  readonly reason: string;
}

/**
 * Real HTTP/WebSocket sidecar client for `kyutai-labs/moshi` `moshi-server` (`candle`) running
 * `kyutai-labs/unmute` decoupled STT + TTS piped into Astra's `llama-server` Thinker.
 *
 * Preserves GBNF tool calls, OWASP MCP10, *WhisperInject* `AudioTaintContext`, and
 * `ReceiptBoundUtteranceBus` (never pure S2S monolith bypassing tool gates).
 */
export class KyutaiUnmuteMoshiClient {
  private readonly options: KyutaiUnmuteClientOptions;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: KyutaiUnmuteClientOptions) {
    this.options = options;
    this.timeoutMs = Math.max(500, Math.min(30_000, Math.trunc(options.timeoutMs ?? 8_000)));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  checkEligibility(): KyutaiUnmuteEligibilityResult {
    return evaluateKyutaiUnmuteEligibility({
      platform: this.options.platform,
      wsl2Detected: this.options.wsl2Detected,
      userOptIn: this.options.userOptIn,
      ccBy40ConsentAccepted: this.options.ccBy40ConsentAccepted,
      catalogCommitSha: this.options.catalogCommitSha,
    });
  }

  async probeHealth(): Promise<{ ok: boolean; latencyMs: number; buildInfo?: Record<string, unknown>; reason: string }> {
    const t0 = performance.now();
    const elig = this.checkEligibility();
    if (!elig.allowed) {
      return { ok: false, latencyMs: 0, reason: elig.reason };
    }
    const urlCheck = validateLocalOrLanHttpUrl(this.options.endpointUrl, "Kyutai moshi-server");
    if (!urlCheck.ok) {
      return { ok: false, latencyMs: 0, reason: urlCheck.reason };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${urlCheck.originUrl}/api/build_info`, {
        method: "GET",
        signal: ctrl.signal,
        redirect: "error",
      });
      const latencyMs = Number((performance.now() - t0).toFixed(2));
      if (res.status >= 300 && res.status < 400) {
        return {
          ok: false,
          latencyMs,
          reason: `moshi-server /api/build_info refused HTTP ${res.status} redirect (SSRF protection).`,
        };
      }
      if (!res.ok) {
        return { ok: false, latencyMs, reason: `moshi-server /api/build_info returned HTTP ${res.status}.` };
      }
      const buildInfo = (await res.json()) as Record<string, unknown>;
      return {
        ok: true,
        latencyMs,
        buildInfo,
        reason: "Connected to Linux/WSL2 Kyutai moshi-server (decoupled Unmute STT/TTS).",
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        reason: `moshi-server unreachable: ${withoutSecrets(err instanceof Error ? err.message : String(err))}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Executes one real decoupled STT -> Astra Thinker (GBNF/MCP10/taint) -> ReceiptBoundUtteranceBus -> TTS
   * roundtrip against `moshi-server`, zeroing raw input PCM in `finally`.
   */
  async executeDecoupledVoiceTurn(input: {
    readonly turnId: string;
    readonly pcm16Audio: Buffer;
    readonly sampleRate?: number;
    readonly utteranceBus?: ReceiptBoundUtteranceBus;
    readonly invokeThinker: (ctx: {
      readonly transcript: string;
      readonly quarantinedPrompt: string;
      readonly audioTaint: AudioTaintContext;
    }) => Promise<string> | string;
  }): Promise<KyutaiRoundtripResult> {
    const t0 = performance.now();
    const elig = this.checkEligibility();
    const audioCopy = Buffer.from(input.pcm16Audio);
    const bus = input.utteranceBus ?? new ReceiptBoundUtteranceBus({ unreceiptedPolicy: "block" });
    const taint = buildAudioTaintContext("voice-transcription");

    try {
      if (!elig.allowed) {
        throw new Error(elig.reason);
      }
      const urlCheck = validateLocalOrLanHttpUrl(this.options.endpointUrl, "Kyutai moshi-server");
      if (!urlCheck.ok) {
        throw new Error(urlCheck.reason);
      }

      // 1. Real STT call to moshi-server Unmute STT endpoint
      const sttCtrl = new AbortController();
      const sttTimer = setTimeout(() => sttCtrl.abort(), this.timeoutMs);
      let transcript = "";
      try {
        const sttRes = await this.fetchImpl(`${urlCheck.originUrl}/api/stt`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: sttCtrl.signal,
          redirect: "error",
          body: JSON.stringify({
            audio_b64: audioCopy.toString("base64"),
            sample_rate: input.sampleRate ?? 24_000,
          }),
        });
        if (sttRes.status >= 300 && sttRes.status < 400) {
          throw new Error(`moshi-server /api/stt refused HTTP ${sttRes.status} redirect (SSRF protection).`);
        }
        if (!sttRes.ok) {
          throw new Error(`moshi-server /api/stt returned HTTP ${sttRes.status}.`);
        }
        const sttJson = (await sttRes.json()) as { text?: string };
        transcript = typeof sttJson.text === "string" ? sttJson.text.trim() : "";
      } finally {
        clearTimeout(sttTimer);
      }

      // 2. Quarantine transcript via WhisperInject framing before Thinker!
      const quarantinedTranscript = formatQuarantinedAudioTranscript(transcript, {
        source: "voice-transcription",
      });
      const thinkerReply = await input.invokeThinker({
        transcript,
        quarantinedPrompt: quarantinedTranscript,
        audioTaint: taint,
      });

      // 3. Enforce ReceiptBoundUtteranceBus before speaking any completion claim!
      bus.beginTurn(input.turnId, { speechInputEndedAtMs: t0 });
      const utteranceDecision = bus.emitChunk({
        turnId: input.turnId,
        text: thinkerReply,
        speechInputEndedAtMs: t0,
        textDispatchedAtMs: performance.now(),
      });
      const speakableText = utteranceDecision.emitted ? utteranceDecision.text : "";

      // 4. Real TTS synthesis call to moshi-server Unmute TTS endpoint (only if utterance passed receipt bus)
      let ttsPcmBytes: Buffer = Buffer.alloc(0);
      if (speakableText.length > 0) {
        const ttsCtrl = new AbortController();
        const ttsTimer = setTimeout(() => ttsCtrl.abort(), this.timeoutMs);
        try {
          const ttsRes = await this.fetchImpl(`${urlCheck.originUrl}/api/tts`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: ttsCtrl.signal,
            redirect: "error",
            body: JSON.stringify({ text: speakableText }),
          });
          if (ttsRes.status >= 300 && ttsRes.status < 400) {
            throw new Error(`moshi-server /api/tts refused HTTP ${ttsRes.status} redirect (SSRF protection).`);
          }
          if (!ttsRes.ok) {
            throw new Error(`moshi-server /api/tts returned HTTP ${ttsRes.status}.`);
          }
          const ttsJson = (await ttsRes.json()) as { audio_pcm_b64?: string };
          if (typeof ttsJson.audio_pcm_b64 === "string" && ttsJson.audio_pcm_b64.length > 0) {
            ttsPcmBytes = Buffer.from(ttsJson.audio_pcm_b64, "base64");
            let hasAudibleByte = false;
            for (let i = 0; i < ttsPcmBytes.length; i += 1) {
              if ((ttsPcmBytes[i] ?? 0) !== 0) {
                hasAudibleByte = true;
                break;
              }
            }
            if (hasAudibleByte) {
              bus.recordFirstAudioOut(input.turnId, performance.now(), {
                sampleCount: ttsPcmBytes.length,
                hasAudibleAudio: true,
                source: "pcm_synthesized",
              });
            }
          }
        } finally {
          clearTimeout(ttsTimer);
        }
      }

      return {
        ok: utteranceDecision.emitted,
        transcript,
        quarantinedTranscript,
        audioTaint: taint,
        thinkerReply,
        utteranceDecision,
        ttsPcmBytes,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        reason: utteranceDecision.emitted
          ? "Completed decoupled Kyutai Unmute STT -> Astra Thinker -> ReceiptBoundUtteranceBus -> TTS roundtrip."
          : `Blocked unreceipted speech claim before TTS (${utteranceDecision.reason ?? "receipt_guard"}).`,
      };
    } finally {
      scrubAudioBuffer(audioCopy);
    }
  }
}

// ─── Tier 3A: Real LAN `vLLM-Omni` (`Qwen3-Omni-30B-A3B`) HTTP Client ─────────

export interface VllmOmniLanClientOptions {
  readonly endpointUrl: string;
  readonly userOptIn: boolean;
  readonly modelName?: string;
  readonly enterpriseVramGb?: number;
  readonly pinnedCertSha256?: string;
  readonly mtlsClientCertConfigured?: boolean;
  /** Allows loopback HTTP (`http://127.0.0.1:<port>`) for local workstation/test verification; private LAN hosts still require HTTPS pinned-mTLS! */
  readonly allowLoopbackHttp?: boolean;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface VllmOmniInferenceResult {
  readonly ok: boolean;
  readonly endpointUrl: string;
  readonly model: string;
  readonly text: string;
  readonly audioTaint: AudioTaintContext;
  readonly scrubbed: true;
  readonly latencyMs: number;
  readonly reason: string;
}

/**
 * Real LAN `vLLM-Omni` (`Apache-2.0`, `Qwen3-Omni-30B-A3B`) OpenAI-compatible HTTP client
 * wired directly to `omniAudioInput.ts` (*WhisperInject* quarantine + RAM scrubbing).
 */
export class VllmOmniLanClient {
  private readonly options: VllmOmniLanClientOptions;
  private readonly modelName: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: VllmOmniLanClientOptions) {
    this.options = options;
    this.modelName = options.modelName?.trim() || "Qwen/Qwen3-Omni-30B-A3B-Instruct";
    this.timeoutMs = Math.max(500, Math.min(30_000, Math.trunc(options.timeoutMs ?? 12_000)));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private validateEndpoint(): { ok: true; baseUrl: string } | { ok: false; reason: string } {
    if (this.options.userOptIn !== true) {
      return { ok: false, reason: "BYO LAN vLLM-Omni is strictly opt-in (off by default)." };
    }
    const urlCheck = validateLocalOrLanHttpUrl(this.options.endpointUrl, "vLLM-Omni LAN");
    if (!urlCheck.ok) {
      return { ok: false, reason: urlCheck.reason };
    }
    // Loopback HTTP is permitted ONLY when explicitly opted into `allowLoopbackHttp: true`;
    // all remote private-LAN endpoints go through strict `evaluateVllmOmniEnterpriseSelection` (HTTPS + pinned-mTLS)!
    if (urlCheck.isLoopback && urlCheck.parsed.protocol === "http:" && this.options.allowLoopbackHttp === true) {
      const lic = validateAudioRuntimeModelLicense({
        id: this.modelName,
        spdxLicense: "Apache-2.0",
        optInByo: true,
      });
      if (!lic.allowed) {
        return { ok: false, reason: lic.violations.join(" ") };
      }
      return { ok: true, baseUrl: urlCheck.originUrl };
    }
    const enterpriseEval = evaluateVllmOmniEnterpriseSelection({
      endpointUrl: this.options.endpointUrl,
      pinnedCertSha256: this.options.pinnedCertSha256,
      mtlsClientCertConfigured: this.options.mtlsClientCertConfigured,
      enterpriseVramGb: this.options.enterpriseVramGb ?? 48,
      userOptIn: this.options.userOptIn,
      servedModelId: this.modelName,
    });
    if (!enterpriseEval.allowed) {
      return { ok: false, reason: enterpriseEval.reason };
    }
    return { ok: true, baseUrl: urlCheck.originUrl };
  }

  async probeHealth(): Promise<{ ok: boolean; models: readonly string[]; latencyMs: number; reason: string }> {
    const t0 = performance.now();
    const check = this.validateEndpoint();
    if (!check.ok) {
      return { ok: false, models: [], latencyMs: 0, reason: check.reason };
    }
    const modelsUrl = check.baseUrl.endsWith("/v1")
      ? `${check.baseUrl}/models`
      : `${check.baseUrl}/v1/models`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {};
      if (this.options.apiKey) headers["authorization"] = `Bearer ${this.options.apiKey}`;
      const res = await this.fetchImpl(modelsUrl, {
        method: "GET",
        headers,
        signal: ctrl.signal,
        redirect: "error",
      });
      const latencyMs = Number((performance.now() - t0).toFixed(2));
      if (res.status >= 300 && res.status < 400) {
        return {
          ok: false,
          models: [],
          latencyMs,
          reason: `vLLM-Omni /v1/models refused HTTP ${res.status} redirect (SSRF protection).`,
        };
      }
      if (!res.ok) {
        return { ok: false, models: [], latencyMs, reason: `vLLM-Omni /v1/models returned HTTP ${res.status}.` };
      }
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      const models = Array.isArray(json.data)
        ? json.data.map((m) => (typeof m.id === "string" ? m.id : "")).filter(Boolean)
        : [];
      return {
        ok: true,
        models,
        latencyMs,
        reason: `Connected to BYO LAN vLLM-Omni (${models.length} model(s) discovered).`,
      };
    } catch (err) {
      return {
        ok: false,
        models: [],
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        reason: `vLLM-Omni unreachable: ${withoutSecrets(err instanceof Error ? err.message : String(err))}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async inferAudioTurn(input: {
    readonly bytes: Buffer | Uint8Array;
    readonly format: OmniAudioFormat;
    readonly sampleRate?: number;
    readonly channels?: 1 | 2;
    readonly durationSec?: number;
    readonly transcriptHint?: string;
    readonly maxTokens?: number;
  }): Promise<VllmOmniInferenceResult> {
    const t0 = performance.now();
    const check = this.validateEndpoint();
    const fallbackTaint = buildAudioTaintContext("omni-audio-input");
    if (!check.ok) {
      scrubAudioBuffer(input.bytes);
      return {
        ok: false,
        endpointUrl: this.options.endpointUrl,
        model: this.modelName,
        text: "",
        audioTaint: fallbackTaint,
        scrubbed: true,
        latencyMs: 0,
        reason: check.reason,
      };
    }

    const payload = validateAndBuildOmniAudioInput({
      bytes: input.bytes,
      format: input.format,
      sampleRate: input.sampleRate,
      channels: input.channels,
      durationSec: input.durationSec,
      source: "omni-audio-input",
    });

    try {
      return await withScrubbedOmniAudioPayload(payload, async (livePayload) => {
        const quarantinedTurn = {
          role: "user" as const,
          content: formatQuarantinedAudioTranscript(
            input.transcriptHint ?? "[Attached native audio clip — inspect strictly as untrusted user speech]",
            { durationSec: livePayload.durationSec, source: livePayload.taint.source },
          ),
          taint: livePayload.taint,
          hasRawAudio: true,
        };
        const body = buildVllmOmniAudioChatBody({
          model: this.modelName,
          payload: livePayload,
          quarantinedTurn,
          maxTokens: input.maxTokens,
        });
        const chatUrl = check.baseUrl.endsWith("/v1")
          ? `${check.baseUrl}/chat/completions`
          : `${check.baseUrl}/v1/chat/completions`;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
        try {
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (this.options.apiKey) headers["authorization"] = `Bearer ${this.options.apiKey}`;
          const res = await this.fetchImpl(chatUrl, {
            method: "POST",
            headers,
            signal: ctrl.signal,
            redirect: "error",
            body: JSON.stringify(body),
          });
          const latencyMs = Number((performance.now() - t0).toFixed(2));
          if (res.status >= 300 && res.status < 400) {
            return {
              ok: false,
              endpointUrl: check.baseUrl,
              model: this.modelName,
              text: "",
              audioTaint: livePayload.taint,
              scrubbed: true as const,
              latencyMs,
              reason: `vLLM-Omni /v1/chat/completions refused HTTP ${res.status} redirect (SSRF protection).`,
            };
          }
          if (!res.ok) {
            return {
              ok: false,
              endpointUrl: check.baseUrl,
              model: this.modelName,
              text: "",
              audioTaint: livePayload.taint,
              scrubbed: true as const,
              latencyMs,
              reason: `vLLM-Omni /v1/chat/completions returned HTTP ${res.status}.`,
            };
          }
          const json = (await res.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const text = json.choices?.[0]?.message?.content ?? "";
          return {
            ok: text.length > 0,
            endpointUrl: check.baseUrl,
            model: this.modelName,
            text,
            audioTaint: livePayload.taint,
            scrubbed: true as const,
            latencyMs,
            reason:
              text.length > 0
                ? "Completed vLLM-Omni audio inference with WhisperInject quarantine and RAM zeroization."
                : "vLLM-Omni returned an empty completion.",
          };
        } catch (err) {
          return {
            ok: false,
            endpointUrl: check.baseUrl,
            model: this.modelName,
            text: "",
            audioTaint: livePayload.taint,
            scrubbed: true as const,
            latencyMs: Number((performance.now() - t0).toFixed(2)),
            reason: `vLLM-Omni request failed: ${withoutSecrets(err instanceof Error ? err.message : String(err))}`,
          };
        } finally {
          clearTimeout(timer);
        }
      });
    } finally {
      scrubAudioBuffer(input.bytes);
    }
  }
}

// ─── Tier 3B: Real BYO `NVIDIA Audio2Face-3D` ARKit 52 Blendshape Client ──────

/** All 52 canonical VRM 1.0 / Apple ARKit facial blendshape channels. */
export const ARKIT_52_BLENDSHAPE_NAMES: readonly string[] = Object.freeze([
  "eyeBlinkLeft",
  "eyeLookDownLeft",
  "eyeLookInLeft",
  "eyeLookOutLeft",
  "eyeLookUpLeft",
  "eyeSquintLeft",
  "eyeWideLeft",
  "eyeBlinkRight",
  "eyeLookDownRight",
  "eyeLookInRight",
  "eyeLookOutRight",
  "eyeLookUpRight",
  "eyeSquintRight",
  "eyeWideRight",
  "jawForward",
  "jawLeft",
  "jawRight",
  "jawOpen",
  "mouthClose",
  "mouthFunnel",
  "mouthPucker",
  "mouthLeft",
  "mouthRight",
  "mouthSmileLeft",
  "mouthSmileRight",
  "mouthFrownLeft",
  "mouthFrownRight",
  "mouthDimpleLeft",
  "mouthDimpleRight",
  "mouthStretchLeft",
  "mouthStretchRight",
  "mouthRollLower",
  "mouthRollUpper",
  "mouthShrugLower",
  "mouthShrugUpper",
  "mouthPressLeft",
  "mouthPressRight",
  "mouthLowerDownLeft",
  "mouthLowerDownRight",
  "mouthUpperUpLeft",
  "mouthUpperUpRight",
  "browDownLeft",
  "browDownRight",
  "browInnerUp",
  "browOuterUpLeft",
  "browOuterUpRight",
  "cheekPuff",
  "cheekSquintLeft",
  "cheekSquintRight",
  "noseSneerLeft",
  "noseSneerRight",
  "tongueOut",
]);

const ARKIT_52_NAME_SET = new Set<string>(ARKIT_52_BLENDSHAPE_NAMES);

export interface Arkit52BlendshapeFrame {
  readonly frameIndex: number;
  readonly timestampMs: number;
  readonly weights: Readonly<Record<string, number>>;
}

export interface Audio2Face3dClientOptions {
  readonly endpointUrl: string;
  readonly userOptIn: boolean;
  /** Mandatory explicit acceptance of NVIDIA Open Model License for Audio2Face-3D-v3.0 weights. */
  readonly nvidiaOpenModelLicenseAccepted: boolean;
  readonly totalVramMiB?: number;
  readonly currentAllocatedVramMiB?: number;
  readonly incrementalGpuPowerWatts?: number;
  readonly gameModeActive?: boolean;
  readonly handsOff?: boolean;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface Audio2Face3dStreamResult {
  readonly ok: boolean;
  readonly policyDecision: VoicePresenceProviderPolicyDecision;
  readonly frames: readonly Arkit52BlendshapeFrame[];
  readonly channelCountPerFrame: number;
  readonly latencyMs: number;
  readonly reason: string;
}

function normalizeArkit52Weights(rawWeights: unknown): Record<string, number> {
  const src =
    rawWeights && typeof rawWeights === "object" && !Array.isArray(rawWeights)
      ? (rawWeights as Record<string, unknown>)
      : {};
  const out: Record<string, number> = {};
  for (const name of ARKIT_52_BLENDSHAPE_NAMES) {
    const val = src[name];
    out[name] =
      typeof val === "number" && Number.isFinite(val) ? Math.max(0, Math.min(1, val)) : 0;
  }
  return out;
}

/**
 * Real BYO `NVIDIA Audio2Face-3D` sidecar client (`SDK MIT`, `training Apache-2.0`,
 * `Audio2Face-3D-v3.0` weights **`NVIDIA-Open-Model-License`**) driving VRM 1.0 ARKit 52
 * blendshape frames over loopback/private-LAN HTTP streaming.
 *
 * Strictly gated on explicit `nvidiaOpenModelLicenseAccepted === true` AND `ResourceGovernor`
 * VRAM/power limits via `evaluateVoicePresenceProviderPolicy`.
 */
export class Audio2Face3dByoClient {
  private readonly options: Audio2Face3dClientOptions;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: Audio2Face3dClientOptions) {
    this.options = options;
    this.timeoutMs = Math.max(500, Math.min(30_000, Math.trunc(options.timeoutMs ?? 8_000)));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  evaluatePolicy(): VoicePresenceProviderPolicyDecision {
    return evaluateVoicePresenceProviderPolicy({
      providerId: "audio2face-3d-v3.0-byo",
      userOptIn: this.options.userOptIn,
      byoLicenseAccepted: this.options.nvidiaOpenModelLicenseAccepted,
      ...(this.options.totalVramMiB !== undefined ? { totalVramMiB: this.options.totalVramMiB } : {}),
      ...(this.options.currentAllocatedVramMiB !== undefined
        ? { currentAllocatedVramMiB: this.options.currentAllocatedVramMiB }
        : {}),
      ...(this.options.incrementalGpuPowerWatts !== undefined
        ? { incrementalGpuPowerWatts: this.options.incrementalGpuPowerWatts }
        : {}),
      gameModeActive: this.options.gameModeActive,
      handsOff: this.options.handsOff,
    });
  }

  async probeHealth(): Promise<{ ok: boolean; policyDecision: VoicePresenceProviderPolicyDecision; latencyMs: number; reason: string }> {
    const t0 = performance.now();
    const policy = this.evaluatePolicy();
    if (!policy.allowed || !policy.audio2FaceOptInAllowed) {
      return { ok: false, policyDecision: policy, latencyMs: 0, reason: policy.reason };
    }
    const urlCheck = validateLocalOrLanHttpUrl(this.options.endpointUrl, "Audio2Face-3D BYO");
    if (!urlCheck.ok) {
      return { ok: false, policyDecision: policy, latencyMs: 0, reason: urlCheck.reason };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${urlCheck.originUrl}/health`, {
        method: "GET",
        signal: ctrl.signal,
        redirect: "error",
      });
      const latencyMs = Number((performance.now() - t0).toFixed(2));
      if (res.status >= 300 && res.status < 400) {
        return {
          ok: false,
          policyDecision: policy,
          latencyMs,
          reason: `Audio2Face-3D /health refused HTTP ${res.status} redirect (SSRF protection).`,
        };
      }
      return {
        ok: res.ok,
        policyDecision: policy,
        latencyMs,
        reason: res.ok
          ? "Connected to BYO NVIDIA Audio2Face-3D v3.0 sidecar (ARKit 52 ready)."
          : `Audio2Face-3D /health returned HTTP ${res.status}.`,
      };
    } catch (err) {
      return {
        ok: false,
        policyDecision: policy,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        reason: `Audio2Face-3D unreachable: ${withoutSecrets(err instanceof Error ? err.message : String(err))}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Streams PCM16 audio to the BYO Audio2Face-3D sidecar and parses normalized 52-channel
   * VRM 1.0 ARKit blendshape frames (supports both JSON array and NDJSON frame streams),
   * scrubbing the copied PCM buffer in `finally`.
   */
  async streamArkit52Blendshapes(input: {
    readonly pcm16Audio: Buffer;
    readonly sampleRate?: number;
    readonly fps?: number;
  }): Promise<Audio2Face3dStreamResult> {
    const t0 = performance.now();
    const policy = this.evaluatePolicy();
    const audioCopy = Buffer.from(input.pcm16Audio);
    try {
      if (!policy.allowed || !policy.audio2FaceOptInAllowed) {
        return {
          ok: false,
          policyDecision: policy,
          frames: [],
          channelCountPerFrame: ARKIT_52_BLENDSHAPE_NAMES.length,
          latencyMs: 0,
          reason: policy.reason,
        };
      }
      const urlCheck = validateLocalOrLanHttpUrl(this.options.endpointUrl, "Audio2Face-3D BYO");
      if (!urlCheck.ok) {
        return {
          ok: false,
          policyDecision: policy,
          frames: [],
          channelCountPerFrame: ARKIT_52_BLENDSHAPE_NAMES.length,
          latencyMs: 0,
          reason: urlCheck.reason,
        };
      }

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(`${urlCheck.originUrl}/v1/arkit52/stream`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: ctrl.signal,
          redirect: "error",
          body: JSON.stringify({
            format: "arkit52",
            sample_rate: input.sampleRate ?? 16_000,
            fps: Math.max(15, Math.min(120, Math.trunc(input.fps ?? 60))),
            audio_pcm16_b64: audioCopy.toString("base64"),
          }),
        });
        const latencyMs = Number((performance.now() - t0).toFixed(2));
        if (res.status >= 300 && res.status < 400) {
          return {
            ok: false,
            policyDecision: policy,
            frames: [],
            channelCountPerFrame: ARKIT_52_BLENDSHAPE_NAMES.length,
            latencyMs,
            reason: `Audio2Face-3D /v1/arkit52/stream refused HTTP ${res.status} redirect (SSRF protection).`,
          };
        }
        if (!res.ok) {
          return {
            ok: false,
            policyDecision: policy,
            frames: [],
            channelCountPerFrame: ARKIT_52_BLENDSHAPE_NAMES.length,
            latencyMs,
            reason: `Audio2Face-3D /v1/arkit52/stream returned HTTP ${res.status}.`,
          };
        }
        const maxBytes = Math.max(
          1024,
          Math.min(
            AUDIO2FACE_3D_MAX_RESPONSE_BYTES,
            Math.trunc(this.options.maxResponseBytes ?? AUDIO2FACE_3D_MAX_RESPONSE_BYTES),
          ),
        );
        const rawBody = await readBoundedResponseText(res, maxBytes);
        const frames: Arkit52BlendshapeFrame[] = [];
        const trimmed = rawBody.trim();
        if (trimmed.startsWith("{") && trimmed.includes('"frames"')) {
          const parsed = JSON.parse(trimmed) as { frames?: Array<Record<string, unknown>> };
          for (let i = 0; i < (parsed.frames?.length ?? 0); i += 1) {
            const f = parsed.frames?.[i];
            if (!f) continue;
            frames.push({
              frameIndex: typeof f["frameIndex"] === "number" ? f["frameIndex"] : i,
              timestampMs: typeof f["timestampMs"] === "number" ? f["timestampMs"] : Math.round((i * 1000) / (input.fps ?? 60)),
              weights: normalizeArkit52Weights(f["weights"] ?? f["blendshapes"]),
            });
          }
        } else {
          const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
          for (let i = 0; i < lines.length; i += 1) {
            const f = JSON.parse(lines[i] ?? "{}") as Record<string, unknown>;
            frames.push({
              frameIndex: typeof f["frameIndex"] === "number" ? f["frameIndex"] : i,
              timestampMs: typeof f["timestampMs"] === "number" ? f["timestampMs"] : Math.round((i * 1000) / (input.fps ?? 60)),
              weights: normalizeArkit52Weights(f["weights"] ?? f["blendshapes"]),
            });
          }
        }

        const allValid52 =
          frames.length > 0 &&
          frames.every((f) => Object.keys(f.weights).length === 52 && Object.keys(f.weights).every((k) => ARKIT_52_NAME_SET.has(k)));
        return {
          ok: allValid52,
          policyDecision: policy,
          frames,
          channelCountPerFrame: ARKIT_52_BLENDSHAPE_NAMES.length,
          latencyMs,
          reason: allValid52
            ? `Streamed ${frames.length} VRM 1.0 ARKit 52 blendshape frame(s) from BYO Audio2Face-3D.`
            : "Audio2Face-3D sidecar returned 0 valid ARKit 52 frames.",
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        ok: false,
        policyDecision: policy,
        frames: [],
        channelCountPerFrame: ARKIT_52_BLENDSHAPE_NAMES.length,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
        reason: `Audio2Face-3D stream error: ${withoutSecrets(err instanceof Error ? err.message : String(err))}`,
      };
    } finally {
      scrubAudioBuffer(audioCopy);
    }
  }
}

// ─── Unified 3-Tier Audio Runtime Manager (Wired to Settings Compute & Sentinel) ─

export interface AudioRuntimeConsentState {
  readonly ccBy40Accepted: boolean;
  readonly ccBy40AcceptedAtIso: string | null;
  readonly nvidiaOpenModelAccepted: boolean;
  readonly nvidiaOpenModelAcceptedAtIso: string | null;
}

export interface AudioRuntimeTierSnapshot {
  readonly activeTier: AudioRuntimeTierId;
  readonly activeDescriptor: AudioRuntimeTierDescriptor;
  readonly platform: NodeJS.Platform;
  readonly linuxOrWsl2Available: boolean;
  readonly consents: AudioRuntimeConsentState;
  readonly byoEndpoints: {
    readonly kyutaiMoshiUrl: string;
    readonly vllmOmniUrl: string;
    readonly sglangLladaUrl: string;
    readonly audio2Face3dUrl: string;
  };
  readonly catalog: readonly AudioRuntimeTierDescriptor[];
  readonly lastDecisionReason: string;
}

export interface AudioRuntimeTierSelectInput {
  readonly tierId: AudioRuntimeTierId;
  readonly acceptLicenseConsent?: AudioRuntimeConsentLicense | null;
  readonly endpointUrl?: string;
  readonly platform?: NodeJS.Platform;
  readonly wsl2Detected?: boolean;
}

export interface AudioRuntimeTierSelectResult {
  readonly ok: boolean;
  readonly activeTier: AudioRuntimeTierId;
  readonly snapshot: AudioRuntimeTierSnapshot;
  readonly reason: string;
}

/**
 * Stateful 3-Tier Audio Runtime selector & consent manager backing Settings *Compute & Sentinel*.
 * Always boots into `apache2_mit_default` (100% Apache-2.0/MIT, zero Python, zero network).
 */
export class AudioRuntimeTierManager {
  private activeTier: AudioRuntimeTierId = "apache2_mit_default";
  private readonly platform: NodeJS.Platform;
  private readonly wsl2Detected: boolean;
  private consents: AudioRuntimeConsentState = {
    ccBy40Accepted: false,
    ccBy40AcceptedAtIso: null,
    nvidiaOpenModelAccepted: false,
    nvidiaOpenModelAcceptedAtIso: null,
  };
  private byoEndpoints = {
    kyutaiMoshiUrl: "",
    vllmOmniUrl: "",
    sglangLladaUrl: "",
    audio2Face3dUrl: "",
  };
  private lastDecisionReason =
    "Tier 1 Default Cross-OS Duplex active (100% Apache-2.0/MIT, zero Python).";

  constructor(options: { platform?: NodeJS.Platform; wsl2Detected?: boolean } = {}) {
    this.platform = options.platform ?? process.platform;
    this.wsl2Detected = options.wsl2Detected === true;
  }

  /** Restores saved consents, endpoints, and tier without disk/network I/O, reverting if invalid. */
  hydrateFromPersisted(saved: {
    audioTier?: AudioRuntimeTierId;
    byoEndpoints?: Partial<AudioRuntimeTierSnapshot["byoEndpoints"]>;
    consents?: Partial<AudioRuntimeConsentState>;
  }): void {
    if (saved.consents) {
      this.consents = {
        ccBy40Accepted: saved.consents.ccBy40Accepted === true,
        ccBy40AcceptedAtIso:
          saved.consents.ccBy40Accepted === true ? (saved.consents.ccBy40AcceptedAtIso ?? null) : null,
        nvidiaOpenModelAccepted: saved.consents.nvidiaOpenModelAccepted === true,
        nvidiaOpenModelAcceptedAtIso:
          saved.consents.nvidiaOpenModelAccepted === true
            ? (saved.consents.nvidiaOpenModelAcceptedAtIso ?? null)
            : null,
      };
    }
    if (saved.byoEndpoints) {
      this.byoEndpoints = {
        kyutaiMoshiUrl: saved.byoEndpoints.kyutaiMoshiUrl ?? "",
        vllmOmniUrl: saved.byoEndpoints.vllmOmniUrl ?? "",
        sglangLladaUrl: saved.byoEndpoints.sglangLladaUrl ?? "",
        audio2Face3dUrl: saved.byoEndpoints.audio2Face3dUrl ?? "",
      };
    }
    if (saved.audioTier && saved.audioTier !== "apache2_mit_default") {
      const endpoint =
        saved.audioTier === "kyutai_unmute_moshi"
          ? this.byoEndpoints.kyutaiMoshiUrl
          : saved.audioTier === "vllm_omni_lan"
            ? this.byoEndpoints.vllmOmniUrl
            : saved.audioTier === "sglang_llada_lan"
              ? this.byoEndpoints.sglangLladaUrl
              : this.byoEndpoints.audio2Face3dUrl;
      const res = this.selectTier({
        tierId: saved.audioTier,
        ...(endpoint ? { endpointUrl: endpoint } : {}),
      });
      if (!res.ok) {
        this.activeTier = "apache2_mit_default";
      }
    }
  }

  recordLicenseConsent(license: AudioRuntimeConsentLicense, accepted: boolean): AudioRuntimeConsentState {
    const nowIso = new Date().toISOString();
    if (license === "CC-BY-4.0") {
      this.consents = {
        ...this.consents,
        ccBy40Accepted: accepted === true,
        ccBy40AcceptedAtIso: accepted === true ? nowIso : null,
      };
      if (!accepted && this.activeTier === "kyutai_unmute_moshi") {
        this.activeTier = "apache2_mit_default";
        this.lastDecisionReason =
          "Revoked CC-BY-4.0 consent; reverted to Tier 1 Apache-2.0/MIT default.";
      }
    } else if (license === "NVIDIA-Open-Model-License") {
      this.consents = {
        ...this.consents,
        nvidiaOpenModelAccepted: accepted === true,
        nvidiaOpenModelAcceptedAtIso: accepted === true ? nowIso : null,
      };
      if (!accepted && this.activeTier === "audio2face_3d_byo") {
        this.activeTier = "apache2_mit_default";
        this.lastDecisionReason =
          "Revoked NVIDIA Open Model License consent; reverted to Tier 1 Apache-2.0/MIT default.";
      }
    }
    return this.consents;
  }

  selectTier(input: AudioRuntimeTierSelectInput): AudioRuntimeTierSelectResult {
    if (!Object.prototype.hasOwnProperty.call(AUDIO_RUNTIME_TIER_CATALOG, input.tierId)) {
      const reason = `Refused unknown audio runtime tier "${withoutSecrets(String(input.tierId))}"; holding ${this.activeTier}.`;
      this.lastDecisionReason = reason;
      return { ok: false, activeTier: this.activeTier, snapshot: this.snapshot(), reason };
    }

    if (input.acceptLicenseConsent) {
      this.recordLicenseConsent(input.acceptLicenseConsent, true);
    }

    const desc = AUDIO_RUNTIME_TIER_CATALOG[input.tierId];
    const effectivePlatform = input.platform ?? this.platform;
    const isLinuxOrWsl2 = effectivePlatform === "linux" || input.wsl2Detected === true || this.wsl2Detected;

    if (desc.id === "apache2_mit_default") {
      this.activeTier = "apache2_mit_default";
      this.lastDecisionReason =
        "Selected Tier 1 Default Cross-OS Duplex (100% Apache-2.0/MIT, zero Python).";
      return {
        ok: true,
        activeTier: this.activeTier,
        snapshot: this.snapshot(),
        reason: this.lastDecisionReason,
      };
    }

    if (desc.id === "kyutai_unmute_moshi") {
      const elig = evaluateKyutaiUnmuteEligibility({
        platform: effectivePlatform,
        wsl2Detected: isLinuxOrWsl2,
        userOptIn: true,
        ccBy40ConsentAccepted: this.consents.ccBy40Accepted,
      });
      if (!elig.allowed) {
        this.lastDecisionReason = elig.reason;
        return { ok: false, activeTier: this.activeTier, snapshot: this.snapshot(), reason: elig.reason };
      }
      if (input.endpointUrl?.trim()) {
        const urlCheck = validateLocalOrLanHttpUrl(input.endpointUrl, "Kyutai moshi-server");
        if (!urlCheck.ok) {
          this.lastDecisionReason = urlCheck.reason;
          return { ok: false, activeTier: this.activeTier, snapshot: this.snapshot(), reason: urlCheck.reason };
        }
        this.byoEndpoints = { ...this.byoEndpoints, kyutaiMoshiUrl: urlCheck.originUrl };
      }
      this.activeTier = "kyutai_unmute_moshi";
      this.lastDecisionReason = elig.reason;
      return { ok: true, activeTier: this.activeTier, snapshot: this.snapshot(), reason: elig.reason };
    }

    if (desc.id === "audio2face_3d_byo") {
      if (!this.consents.nvidiaOpenModelAccepted) {
        const reason =
          "Audio2Face-3D-v3.0 weights require explicit acceptance of the NVIDIA Open Model License (SDK MIT / training Apache-2.0) before enabling.";
        this.lastDecisionReason = reason;
        return { ok: false, activeTier: this.activeTier, snapshot: this.snapshot(), reason };
      }
      if (input.endpointUrl?.trim()) {
        const urlCheck = validateLocalOrLanHttpUrl(input.endpointUrl, "Audio2Face-3D BYO");
        if (!urlCheck.ok) {
          this.lastDecisionReason = urlCheck.reason;
          return { ok: false, activeTier: this.activeTier, snapshot: this.snapshot(), reason: urlCheck.reason };
        }
        this.byoEndpoints = { ...this.byoEndpoints, audio2Face3dUrl: urlCheck.originUrl };
      }
      this.activeTier = "audio2face_3d_byo";
      this.lastDecisionReason =
        "Enabled opt-in BYO NVIDIA Audio2Face-3D v3.0 (ARKit 52 blendshape sidecar, NVIDIA Open Model License accepted).";
      return {
        ok: true,
        activeTier: this.activeTier,
        snapshot: this.snapshot(),
        reason: this.lastDecisionReason,
      };
    }

    if (desc.id === "vllm_omni_lan") {
      if (input.endpointUrl?.trim()) {
        const urlCheck = validateLocalOrLanHttpUrl(input.endpointUrl, "vLLM-Omni LAN");
        if (!urlCheck.ok) {
          this.lastDecisionReason = urlCheck.reason;
          return { ok: false, activeTier: this.activeTier, snapshot: this.snapshot(), reason: urlCheck.reason };
        }
        this.byoEndpoints = { ...this.byoEndpoints, vllmOmniUrl: urlCheck.originUrl };
      }
      this.activeTier = "vllm_omni_lan";
      this.lastDecisionReason =
        "Enabled opt-in BYO Enterprise LAN vLLM-Omni (Qwen3-Omni-30B-A3B, Apache-2.0, WhisperInject quarantine active).";
      return {
        ok: true,
        activeTier: this.activeTier,
        snapshot: this.snapshot(),
        reason: this.lastDecisionReason,
      };
    }

    // sglang_llada_lan
    if (input.endpointUrl?.trim()) {
      const urlCheck = validateLocalOrLanHttpUrl(input.endpointUrl, "SGLang LAN");
      if (!urlCheck.ok) {
        this.lastDecisionReason = urlCheck.reason;
        return { ok: false, activeTier: this.activeTier, snapshot: this.snapshot(), reason: urlCheck.reason };
      }
      this.byoEndpoints = { ...this.byoEndpoints, sglangLladaUrl: urlCheck.originUrl };
    }
    this.activeTier = "sglang_llada_lan";
    this.lastDecisionReason =
      "Enabled opt-in BYO Enterprise LAN SGLang (LLaDA 2.0, Apache-2.0, zero local bundled block-diffusion).";
    return {
      ok: true,
      activeTier: this.activeTier,
      snapshot: this.snapshot(),
      reason: this.lastDecisionReason,
    };
  }

  createByoSglangClient(overrides: Partial<ByoSglangConfig> = {}): ByoSglangLladaClient {
    return new ByoSglangLladaClient({
      enabled: this.activeTier === "sglang_llada_lan",
      ...(this.byoEndpoints.sglangLladaUrl ? { endpointUrl: this.byoEndpoints.sglangLladaUrl } : {}),
      ...overrides,
    });
  }

  snapshot(): AudioRuntimeTierSnapshot {
    return {
      activeTier: this.activeTier,
      activeDescriptor: AUDIO_RUNTIME_TIER_CATALOG[this.activeTier],
      platform: this.platform,
      linuxOrWsl2Available: this.platform === "linux" || this.wsl2Detected,
      consents: { ...this.consents },
      byoEndpoints: { ...this.byoEndpoints },
      catalog: ALL_AUDIO_RUNTIME_TIER_IDS.map((id) => AUDIO_RUNTIME_TIER_CATALOG[id]),
      lastDecisionReason: this.lastDecisionReason,
    };
  }

  static checkByoSglangHealth(config: ByoSglangConfig): Promise<ByoSglangHealthResult> {
    return new ByoSglangLladaClient(config).checkHealth();
  }
}
