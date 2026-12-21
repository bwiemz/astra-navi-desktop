/**
 * Phase v5.0 Catalog Upstream Revision-SHA & Allowed SPDX License Pinning.
 *
 * Security & Licensing Guardrails (Locked):
 * - 100% of `ROLLING_MODEL_CATALOG` entries must pin an exact 40-hex lowercase upstream
 *   commit SHA (`upstreamRevision`) matching the commit in `model.url` (and `mmproj.url`).
 * - Default (non-BYO) entries must use strictly permissive OSI SPDX licenses:
 *   `Apache-2.0`, `MIT`, `BSD-3-Clause`, or `BSD-2-Clause`.
 * - `NVIDIA-Open-Model-License` is permitted ONLY when `optInByo === true` and `recommended !== true`.
 * - Hard-block denylist rejects `AGPL-3.0`, `GPL-3.0`, `CC-BY-NC-SA-4.0`, `CC-BY-NC-*`,
 *   `CC-BY-SA-4.0`, `apple-amlr`, `BSL-1.1`, `PML-1.0`, `Llama-Community`, `LFM-Non-OSI`,
 *   `Proprietary`, `Non-Commercial`, and forbidden identifiers (`DiffuCoder`, `Mercury 2`,
 *   `nuXmv`, `GUAVA`, `Meta Llama`, `LFM`, `LiveKit Turn Detector`, `Screenpipe`,
 *   `OpenRecall`, `Alita`, `FLAME`).
 */

import { withoutUnseen } from "./unseen.ts";

export const ALLOWED_DEFAULT_SPDX_LICENSES = [
  "Apache-2.0",
  "MIT",
  "BSD-3-Clause",
  "BSD-2-Clause",
] as const;
export type AllowedDefaultSpdxLicense = (typeof ALLOWED_DEFAULT_SPDX_LICENSES)[number];

export const OPT_IN_BYO_SPDX_LICENSES = ["NVIDIA-Open-Model-License"] as const;
export type OptInByoSpdxLicense = (typeof OPT_IN_BYO_SPDX_LICENSES)[number];

export const ALLOWED_SPDX_LICENSES = [
  ...ALLOWED_DEFAULT_SPDX_LICENSES,
  ...OPT_IN_BYO_SPDX_LICENSES,
] as const;
export type AllowedSpdxLicense = (typeof ALLOWED_SPDX_LICENSES)[number];

export const BLOCKED_SPDX_LICENSES = [
  "AGPL-3.0",
  "GPL-3.0",
  "CC-BY-NC-SA-4.0",
  "CC-BY-NC-4.0",
  "CC-BY-NC-ND-4.0",
  "CC-BY-SA-4.0",
  "CC BY-NC-SA",
  "CC BY-SA",
  "apple-amlr",
  "BSL-1.1",
  "PML-1.0",
  "Llama-Community",
  "LFM-Non-OSI",
  "Proprietary",
  "Non-Commercial",
] as const;

export const FORBIDDEN_CATALOG_IDENTIFIERS = [
  "DiffuCoder",
  "Mercury 2",
  "nuXmv",
  "GUAVA",
  "Meta Llama",
  "LFM",
  "LiveKit Turn Detector",
  "Screenpipe",
  "OpenRecall",
  "Alita",
  "FLAME",
  "YOLOv8",
  "OmniParser v2",
  "GUI-Actor",
  "FastVLM",
  "Moondream 3",
  "rfdetr[plus]",
  "YOLOE",
  "YOLO-World",
  "Ultralytics",
  "YOLOv11",
  "YOLOv12",
  "HOV-SG",
  "MonoGS",
  "RTG-SLAM",
  "generic_model.pkl",
  "InsightFace",
] as const;

/** Phase v7.0–v7.5 Hard SPDX & Upstream Artifact Ban List (fail-closed in CI and catalog audits). */
export const V7_HARD_SPDX_BAN_LIST = {
  licenses: [
    "AGPL-3.0",
    "GPL-3.0",
    "CC-BY-NC-SA-4.0",
    "CC-BY-NC-*",
    "apple-amlr",
    "BSL-1.1",
    "PML-1.0",
  ],
  identifiers: [
    "LiveKit Turn Detector",
    "Screenpipe",
    "OpenRecall",
    "Alita",
    "FLAME",
    "YOLOv8",
    "OmniParser v2",
    "GUI-Actor",
    "FastVLM",
    "Moondream 3",
    "rfdetr[plus]",
    "YOLOE",
    "YOLO-World",
    "Ultralytics",
    "YOLOv11",
    "YOLOv12",
  ],
} as const;

export interface CatalogPinCandidate {
  readonly presetId: string;
  readonly family: string;
  readonly recommended: boolean;
  readonly upstreamRevision?: string;
  readonly spdxLicense?: string;
  readonly optInByo?: boolean;
  readonly notes?: string;
  readonly model: {
    readonly label: string;
    readonly fileName: string;
    readonly url: string;
    readonly sha256: string;
    readonly mmproj?: {
      readonly fileName: string;
      readonly url: string;
      readonly sha256: string;
    };
  };
}

export interface CatalogPinViolation {
  readonly presetId: string;
  readonly code:
    | "missing_or_invalid_revision_sha"
    | "url_not_commit_pinned"
    | "revision_url_mismatch"
    | "mmproj_revision_mismatch"
    | "invalid_file_sha256"
    | "blocked_license"
    | "disallowed_license"
    | "byo_license_not_opt_in"
    | "forbidden_identifier";
  readonly detail: string;
}

export interface CatalogPinAuditReport {
  readonly ok: boolean;
  readonly checkedEntries: number;
  readonly pinnedCount: number;
  readonly violations: readonly CatalogPinViolation[];
}

const HEX40_RE = /^[a-f0-9]{40}$/;
const HEX64_RE = /^[a-f0-9]{64}$/;
const HF_PINNED_URL_RE =
  /^https:\/\/huggingface\.co\/([^/]+\/[^/]+)\/resolve\/([a-f0-9]{40})\/((?:[^/]+\/)*[^/]+)$/;

const ALLOWED_DEFAULT_SET = new Set<string>(ALLOWED_DEFAULT_SPDX_LICENSES);
const ALLOWED_ALL_SET = new Set<string>(ALLOWED_SPDX_LICENSES);

const BLOCKED_LICENSE_RES: readonly { label: string; re: RegExp }[] = [
  { label: "AGPL-3.0", re: /(?<![A-Za-z])AGPL(?:[\s_-]?3(?:\.0)?(?:[\s_-]?(?:only|or[\s_-]?later))?|v3)?(?![A-Za-z])/i },
  { label: "GPL-3.0", re: /(?<![A-Za-z])GPL(?:[\s_-]?3(?:\.0)?(?:[\s_-]?(?:only|or[\s_-]?later))?|v3)(?![A-Za-z])/i },
  { label: "CC-BY-NC-SA", re: /(?<![A-Za-z])CC[\s_-]?BY[\s_-]?NC[\s_-]?SA(?![A-Za-z])/i },
  { label: "CC-BY-NC-*", re: /(?<![A-Za-z])CC[\s_-]?BY[\s_-]?NC(?:[\s_-]?[A-Za-z0-9.*-]+)?(?![A-Za-z])/i },
  { label: "CC-BY-SA", re: /(?<![A-Za-z])CC[\s_-]?BY[\s_-]?SA(?![A-Za-z])/i },
  { label: "apple-amlr", re: /(?<![A-Za-z])apple[\s_-]?amlr(?![A-Za-z])/i },
  { label: "BSL-1.1", re: /(?<![A-Za-z])BSL[\s_-]?1\.1(?![A-Za-z])/i },
  { label: "PML-1.0", re: /(?<![A-Za-z])PML[\s_-]?1\.0(?![A-Za-z])/i },
  { label: "Llama-Community", re: /(?<![A-Za-z])Llama[\s_-]?Community(?![A-Za-z])/i },
  { label: "LFM-Non-OSI", re: /(?<![A-Za-z])LFM[\s_-]?Non[\s_-]?OSI(?![A-Za-z])/i },
  { label: "Proprietary", re: /(?<![A-Za-z])Proprietary(?![A-Za-z])/i },
  { label: "Non-Commercial", re: /(?<![A-Za-z])Non[\s_-]?Commercial(?![A-Za-z])/i },
];

const FORBIDDEN_IDENTIFIER_RES: readonly { label: string; re: RegExp }[] = [
  { label: "DiffuCoder", re: /(?<![A-Za-z])DiffuCoder(?![A-Za-z])/i },
  { label: "Mercury 2", re: /(?<![A-Za-z])Mercury[\s_-]?2(?![A-Za-z])/i },
  { label: "nuXmv", re: /(?<![A-Za-z])nuXmv(?![A-Za-z])/i },
  { label: "GUAVA", re: /(?<![A-Za-z])GUAVA(?![A-Za-z])/i },
  { label: "Meta Llama", re: /(?<![A-Za-z])Meta[\s_-]?Llama(?![A-Za-z])/i },
  { label: "LFM", re: /(?<![A-Za-z])LFM(?![A-Za-z])/i },
  { label: "LiveKit Turn Detector", re: /(?<![A-Za-z])LiveKit[\s_-]+Turn[\s_-]+Detector(?![A-Za-z])/i },
  { label: "Screenpipe", re: /(?<![A-Za-z])Screenpipe(?![A-Za-z])/i },
  { label: "OpenRecall", re: /(?<![A-Za-z])OpenRecall(?![A-Za-z])/i },
  { label: "Alita", re: /(?<![A-Za-z])Alita(?![A-Za-z])/i },
  { label: "FLAME", re: /(?<![A-Za-z])FLAME(?![A-Za-z])/i },
  { label: "YOLOv8", re: /(?<![A-Za-z])YOLOv8(?![A-Za-z0-9])/i },
  { label: "OmniParser v2", re: /(?<![A-Za-z])OmniParser[\s_-]?v?2(?![A-Za-z0-9])/i },
  { label: "GUI-Actor", re: /(?<![A-Za-z])GUI[\s_-]?Actor(?![A-Za-z])/i },
  { label: "FastVLM", re: /(?<![A-Za-z])Fast[\s_-]?VLM(?![A-Za-z])/i },
  { label: "Moondream 3", re: /(?<![A-Za-z])Moondream[\s_-]?3(?![A-Za-z0-9])/i },
  {
    label: "rfdetr[plus]",
    re: /(?<![A-Za-z])rf[\s_-]?detr(?:\[plus\]|[\s_-]?(?:plus|atto|femto|pico|xl|2xl))(?![A-Za-z0-9])/i,
  },
  { label: "YOLOE", re: /(?<![A-Za-z])YOLOE(?![A-Za-z0-9])/i },
  { label: "YOLO-World", re: /(?<![A-Za-z])YOLO[\s_-]?World(?![A-Za-z])/i },
  { label: "Ultralytics", re: /(?<![A-Za-z])Ultralytics(?![A-Za-z])/i },
  { label: "YOLOv11", re: /(?<![A-Za-z])YOLO[\s_-]?v?11(?![A-Za-z0-9])/i },
  { label: "YOLOv12", re: /(?<![A-Za-z])YOLO[\s_-]?v?12(?![A-Za-z0-9])/i },
  { label: "HOV-SG", re: /(?<![A-Za-z])HOV[\s_-]?SG(?![A-Za-z])/i },
  { label: "MonoGS", re: /(?<![A-Za-z])Mono[\s_-]?GS(?![A-Za-z])/i },
  { label: "RTG-SLAM", re: /(?<![A-Za-z])RTG[\s_-]?SLAM(?![A-Za-z])/i },
  { label: "generic_model.pkl", re: /(?<![A-Za-z0-9_])generic_model\.pkl(?![A-Za-z0-9_])/i },
  { label: "InsightFace", re: /(?<![A-Za-z])Insight[\s_-]?Face(?![A-Za-z])/i },
];

/** Blocks standalone Llama model families in identity/artifact fields without flagging `managed-llama` in prose notes. */
const FORBIDDEN_MODEL_IDENTITY_RES: readonly { label: string; re: RegExp }[] = [
  { label: "Meta Llama", re: /(?<![A-Za-z])Llama(?![A-Za-z])/i },
];

/** Extracts `{ repo, revision, fileName }` from a commit-pinned Hugging Face resolve URL. */
export function extractHfRepoAndRevision(
  url: string,
): { repo: string; revision: string; fileName: string } | null {
  const m = HF_PINNED_URL_RE.exec(url.trim());
  if (!m || !m[1] || !m[2] || !m[3]) return null;
  return { repo: m[1], revision: m[2], fileName: m[3] };
}

/** Validates a single catalog entry's upstream commit SHA, file SHA-256, SPDX license, and denylist. */
export function validateCatalogEntryPin(entry: CatalogPinCandidate): CatalogPinViolation[] {
  const violations: CatalogPinViolation[] = [];
  const id = entry.presetId || "<unknown>";

  // 1. Upstream revision SHA (40-hex lowercase)
  const rev = entry.upstreamRevision?.trim() ?? "";
  if (!HEX40_RE.test(rev)) {
    violations.push({
      presetId: id,
      code: "missing_or_invalid_revision_sha",
      detail: `Entry "${id}" must declare a 40-hex lowercase upstreamRevision (got "${rev}").`,
    });
  }

  // 2. Model URL commit pin & exact match with upstreamRevision
  const parsedUrl = extractHfRepoAndRevision(entry.model.url);
  if (!parsedUrl) {
    violations.push({
      presetId: id,
      code: "url_not_commit_pinned",
      detail: `Entry "${id}" model.url is not pinned to a 40-hex Hugging Face commit: ${entry.model.url}`,
    });
  } else if (HEX40_RE.test(rev) && parsedUrl.revision !== rev) {
    violations.push({
      presetId: id,
      code: "revision_url_mismatch",
      detail: `Entry "${id}" upstreamRevision (${rev}) does not match model.url commit (${parsedUrl.revision}).`,
    });
  }

  // 3. Model SHA-256 & optional mmproj pin
  if (!HEX64_RE.test(entry.model.sha256)) {
    violations.push({
      presetId: id,
      code: "invalid_file_sha256",
      detail: `Entry "${id}" model.sha256 is not a valid 64-hex lowercase SHA-256.`,
    });
  }
  if (entry.model.mmproj) {
    const parsedMm = extractHfRepoAndRevision(entry.model.mmproj.url);
    if (!parsedMm) {
      violations.push({
        presetId: id,
        code: "url_not_commit_pinned",
        detail: `Entry "${id}" mmproj.url is not pinned to a 40-hex Hugging Face commit.`,
      });
    } else if (HEX40_RE.test(rev) && parsedMm.revision !== rev) {
      violations.push({
        presetId: id,
        code: "mmproj_revision_mismatch",
        detail: `Entry "${id}" mmproj.url commit (${parsedMm.revision}) does not match upstreamRevision (${rev}).`,
      });
    }
    if (!HEX64_RE.test(entry.model.mmproj.sha256)) {
      violations.push({
        presetId: id,
        code: "invalid_file_sha256",
        detail: `Entry "${id}" mmproj.sha256 is not a valid 64-hex lowercase SHA-256.`,
      });
    }
  }

  // 4. SPDX license allowlist & denylist + opt-in BYO rule for NVIDIA Open Model License
  const license = entry.spdxLicense?.trim() ?? "";
  const blockedHit = BLOCKED_LICENSE_RES.find(({ re }) => re.test(license));
  if (blockedHit) {
    violations.push({
      presetId: id,
      code: "blocked_license",
      detail: `Entry "${id}" uses hard-blocked license "${license}" (${blockedHit.label}).`,
    });
  } else if (!ALLOWED_ALL_SET.has(license)) {
    violations.push({
      presetId: id,
      code: "disallowed_license",
      detail: `Entry "${id}" spdxLicense "${license}" is not in allowed SPDX list (${ALLOWED_SPDX_LICENSES.join(", ")}).`,
    });
  } else if (!ALLOWED_DEFAULT_SET.has(license)) {
    if (entry.optInByo !== true || entry.recommended === true) {
      violations.push({
        presetId: id,
        code: "byo_license_not_opt_in",
        detail: `Entry "${id}" uses "${license}" which is strictly opt-in BYO (requires optInByo: true and recommended: false).`,
      });
    }
  }

  // 5. Forbidden identifier & blocked-license text scan across entry & mmproj metadata
  const identityFields = [
    entry.presetId,
    entry.family,
    entry.model.label,
    entry.model.fileName,
    entry.model.url,
    entry.model.mmproj?.fileName ?? "",
    entry.model.mmproj?.url ?? "",
  ];
  const combinedIdentity = identityFields.join(" ");
  const combinedAll = `${combinedIdentity} ${entry.notes ?? ""}`;
  const seenForbidden = new Set<string>();
  for (const { label, re } of FORBIDDEN_IDENTIFIER_RES) {
    if (re.test(combinedAll) && !seenForbidden.has(label)) {
      seenForbidden.add(label);
      violations.push({
        presetId: id,
        code: "forbidden_identifier",
        detail: `Entry "${id}" matches hard-blocked identifier "${label}".`,
      });
    }
  }
  for (const { label, re } of FORBIDDEN_MODEL_IDENTITY_RES) {
    if (re.test(combinedIdentity) && !seenForbidden.has(label)) {
      seenForbidden.add(label);
      violations.push({
        presetId: id,
        code: "forbidden_identifier",
        detail: `Entry "${id}" model identity matches hard-blocked identifier "${label}".`,
      });
    }
  }
  for (const { label, re } of BLOCKED_LICENSE_RES) {
    if (re.test(entry.notes ?? "")) {
      violations.push({
        presetId: id,
        code: "blocked_license",
        detail: `Entry "${id}" notes reference hard-blocked license "${label}".`,
      });
    }
  }

  return violations;
}

/** Audits every entry in a rolling model catalog and returns structured pin/SPDX violations. */
export function auditRollingModelCatalog(
  entries: readonly CatalogPinCandidate[],
): CatalogPinAuditReport {
  const violations: CatalogPinViolation[] = [];
  let pinnedCount = 0;

  for (const entry of entries) {
    const entryViolations = validateCatalogEntryPin(entry);
    if (entryViolations.length === 0) {
      pinnedCount += 1;
    } else {
      violations.push(...entryViolations);
    }
  }

  return {
    ok: entries.length > 0 && violations.length === 0,
    checkedEntries: entries.length,
    pinnedCount,
    violations,
  };
}

/** Throws an Error listing every catalog pin/license violation if any entry fails. */
export function assertCatalogPinsValid(entries: readonly CatalogPinCandidate[]): void {
  const report = auditRollingModelCatalog(entries);
  if (!report.ok) {
    const lines = report.violations.map((v) => `[${v.code}] ${v.detail}`);
    throw new Error(`Catalog pin & SPDX license verification failed:\n${lines.join("\n")}`);
  }
}

export interface OptInVoicePinAuditCandidate {
  readonly id: string;
  readonly name: string;
  readonly license: string;
  readonly repo: string;
  readonly revision: string;
  readonly githubRepo?: string;
  readonly githubRevision?: string;
  readonly filePath: string;
  readonly file: { readonly size: number; readonly sha256: string };
  readonly gpuFilePath?: string;
  readonly gpuFile?: { readonly size: number; readonly sha256: string };
  readonly verifiedUpstreamPin: boolean;
}

/**
 * Audits opt-in voice ONNX model pins against the v7 Hard SPDX Ban List and, for entries marked
 * `verifiedUpstreamPin: true`, enforces exact 40-hex commit SHAs (HF + optional GitHub) and
 * 64-hex SHA-256 file digests.
 */
export function auditOptInVoiceModelPins(
  entries: readonly OptInVoicePinAuditCandidate[],
): CatalogPinAuditReport {
  const violations: CatalogPinViolation[] = [];
  let pinnedCount = 0;

  for (const entry of entries) {
    const entryViolations: CatalogPinViolation[] = [];
    const id = entry.id || "<unknown>";
    const license = entry.license.trim();

    const blockedHit = BLOCKED_LICENSE_RES.find(({ re }) => re.test(license));
    if (blockedHit) {
      entryViolations.push({
        presetId: id,
        code: "blocked_license",
        detail: `Opt-in voice pin "${id}" uses hard-blocked license "${license}" (${blockedHit.label}).`,
      });
    } else if (!ALLOWED_DEFAULT_SET.has(license)) {
      entryViolations.push({
        presetId: id,
        code: "disallowed_license",
        detail: `Opt-in voice pin "${id}" license "${license}" is not in allowed permissive OSI SPDX list (${ALLOWED_DEFAULT_SPDX_LICENSES.join(", ")}).`,
      });
    }

    const identity = [
      entry.id,
      entry.name,
      entry.repo,
      entry.githubRepo ?? "",
      entry.filePath,
      entry.gpuFilePath ?? "",
    ].join(" ");
    for (const { label, re } of FORBIDDEN_IDENTIFIER_RES) {
      if (re.test(identity)) {
        entryViolations.push({
          presetId: id,
          code: "forbidden_identifier",
          detail: `Opt-in voice pin "${id}" matches hard-blocked identifier "${label}".`,
        });
      }
    }

    if (entry.verifiedUpstreamPin) {
      if (!HEX40_RE.test(entry.revision) || /^0{40}$/.test(entry.revision)) {
        entryViolations.push({
          presetId: id,
          code: "missing_or_invalid_revision_sha",
          detail: `Verified opt-in voice pin "${id}" must pin a real 40-hex HF revision SHA.`,
        });
      }
      if (
        entry.githubRevision !== undefined &&
        (!HEX40_RE.test(entry.githubRevision) || /^0{40}$/.test(entry.githubRevision))
      ) {
        entryViolations.push({
          presetId: id,
          code: "missing_or_invalid_revision_sha",
          detail: `Verified opt-in voice pin "${id}" must pin a real 40-hex GitHub revision SHA.`,
        });
      }
      if (!HEX64_RE.test(entry.file.sha256) || !Number.isInteger(entry.file.size) || entry.file.size <= 0) {
        entryViolations.push({
          presetId: id,
          code: "invalid_file_sha256",
          detail: `Verified opt-in voice pin "${id}" file digest/size is invalid.`,
        });
      }
      if (
        entry.gpuFile !== undefined &&
        (!HEX64_RE.test(entry.gpuFile.sha256) ||
          !Number.isInteger(entry.gpuFile.size) ||
          entry.gpuFile.size <= 0)
      ) {
        entryViolations.push({
          presetId: id,
          code: "invalid_file_sha256",
          detail: `Verified opt-in voice pin "${id}" GPU file digest/size is invalid.`,
        });
      }
    }

    if (entryViolations.length === 0) {
      pinnedCount += 1;
    } else {
      violations.push(...entryViolations);
    }
  }

  return {
    ok: entries.length > 0 && violations.length === 0,
    checkedEntries: entries.length,
    pinnedCount,
    violations,
  };
}

export interface OptInVisualMemoryPinAuditCandidate {
  readonly key: string;
  readonly name: string;
  readonly repo: string;
  readonly upstreamBaseRepo: string;
  readonly upstreamBaseRevision: string;
  readonly revision: string;
  readonly spdxLicense: string;
  readonly optInByo: boolean;
  readonly recommended: boolean;
  readonly onnxFile: {
    readonly filePath: string;
    readonly size: number;
    readonly sha256: string;
  } | null;
}

/**
 * Audits Phase v7.1 opt-in visual episodic & PII ONNX helper specs:
 * - Enforces exact 40-hex commit SHAs on both ONNX repo and upstream base repo.
 * - Enforces strictly permissive OSI SPDX (`Apache-2.0`/`MIT`/`BSD-2-Clause`/`BSD-3-Clause`)
 *   for default/recommended helpers.
 * - Enforces `NVIDIA-Open-Model-License` ONLY when `optInByo === true && recommended === false`.
 * - Enforces 64-hex SHA-256 + positive byte size on every pinned ONNX artifact.
 */
export function auditOptInVisualMemoryPins(
  entries: readonly OptInVisualMemoryPinAuditCandidate[],
): CatalogPinAuditReport {
  const violations: CatalogPinViolation[] = [];
  let pinnedCount = 0;

  for (const entry of entries) {
    const entryViolations: CatalogPinViolation[] = [];
    const id = entry.key || "<unknown>";
    const license = entry.spdxLicense.trim();

    const blockedHit = BLOCKED_LICENSE_RES.find(({ re }) => re.test(license));
    if (blockedHit) {
      entryViolations.push({
        presetId: id,
        code: "blocked_license",
        detail: `Visual helper "${id}" uses hard-blocked license "${license}" (${blockedHit.label}).`,
      });
    } else if (!ALLOWED_ALL_SET.has(license)) {
      entryViolations.push({
        presetId: id,
        code: "disallowed_license",
        detail: `Visual helper "${id}" license "${license}" is not in allowed SPDX list (${ALLOWED_SPDX_LICENSES.join(", ")}).`,
      });
    } else if (!ALLOWED_DEFAULT_SET.has(license)) {
      if (entry.optInByo !== true || entry.recommended === true) {
        entryViolations.push({
          presetId: id,
          code: "byo_license_not_opt_in",
          detail: `Visual helper "${id}" uses non-OSI license "${license}" and MUST declare optInByo: true and recommended: false.`,
        });
      }
    }

    const identity = [entry.key, entry.name, entry.repo, entry.upstreamBaseRepo].join(" ");
    for (const { label, re } of FORBIDDEN_IDENTIFIER_RES) {
      if (re.test(identity)) {
        entryViolations.push({
          presetId: id,
          code: "forbidden_identifier",
          detail: `Visual helper "${id}" matches hard-blocked identifier "${label}".`,
        });
      }
    }

    if (!HEX40_RE.test(entry.revision) || /^0{40}$/.test(entry.revision)) {
      entryViolations.push({
        presetId: id,
        code: "missing_or_invalid_revision_sha",
        detail: `Visual helper "${id}" must pin a real 40-hex HF revision SHA.`,
      });
    }
    if (!HEX40_RE.test(entry.upstreamBaseRevision) || /^0{40}$/.test(entry.upstreamBaseRevision)) {
      entryViolations.push({
        presetId: id,
        code: "missing_or_invalid_revision_sha",
        detail: `Visual helper "${id}" must pin a real 40-hex upstream base revision SHA.`,
      });
    }
    if (entry.onnxFile !== null) {
      if (
        !HEX64_RE.test(entry.onnxFile.sha256) ||
        !Number.isInteger(entry.onnxFile.size) ||
        entry.onnxFile.size <= 0
      ) {
        entryViolations.push({
          presetId: id,
          code: "invalid_file_sha256",
          detail: `Visual helper "${id}" ONNX file digest/size is invalid.`,
        });
      }
    }

    if (entryViolations.length === 0) {
      pinnedCount += 1;
    } else {
      violations.push(...entryViolations);
    }
  }

  return {
    ok: entries.length > 0 && violations.length === 0,
    checkedEntries: entries.length,
    pinnedCount,
    violations,
  };
}

export interface OptInGroundingPinAuditCandidate {
  readonly id: string;
  readonly name: string;
  readonly role: "grounding-vlm-sidecar" | "grounding-local-convert" | "som-detector-seam";
  readonly spdxLicense: string;
  readonly upstreamBaseRepo: string;
  readonly upstreamBaseRevision: string;
  readonly ggufRepo?: string;
  readonly ggufRevision?: string;
  readonly githubRepo?: string;
  readonly githubRevision?: string;
  readonly requiresNonGgufActorHead?: boolean;
  readonly ggufModel?: {
    readonly fileName: string;
    readonly url: string;
    readonly size: number;
    readonly sha256: string;
  } | null;
  readonly mmprojFiles?: readonly {
    readonly fileName: string;
    readonly url: string;
    readonly size: number;
    readonly sha256: string;
  }[];
  readonly notes?: string;
}

/**
 * Audits Phase v7.2 opt-in visual grounding sidecar pins & Set-of-Mark detector seams:
 * - Hard-bans AGPL-3.0 YOLOv8 / OmniParser v2 and non-GGUF `<ACTOR>` head models (GUI-Actor).
 * - Enforces permissive OSI SPDX (`Apache-2.0`/`MIT`/`BSD-2-Clause`/`BSD-3-Clause`).
 * - Enforces exact 40-hex commit SHAs on base/GGUF/GitHub repos and 64-hex SHA-256 digests
 *   matching commit-pinned Hugging Face resolve URLs for every GGUF & mmproj artifact.
 * - Permits clean `MIT`-only `OmniParser icon_detect_v3` Set-of-Mark detector seam.
 */
export function auditOptInGroundingModelPins(
  entries: readonly OptInGroundingPinAuditCandidate[],
): CatalogPinAuditReport {
  const violations: CatalogPinViolation[] = [];
  let pinnedCount = 0;

  for (const entry of entries) {
    const entryViolations: CatalogPinViolation[] = [];
    const id = entry.id || "<unknown>";
    const license = entry.spdxLicense.trim();

    const blockedHit = BLOCKED_LICENSE_RES.find(({ re }) => re.test(license));
    if (blockedHit) {
      entryViolations.push({
        presetId: id,
        code: "blocked_license",
        detail: `Grounding model "${id}" uses hard-blocked license "${license}" (${blockedHit.label}).`,
      });
    } else if (!ALLOWED_DEFAULT_SET.has(license)) {
      entryViolations.push({
        presetId: id,
        code: "disallowed_license",
        detail: `Grounding model "${id}" license "${license}" is not in permissive OSI SPDX allowlist (${ALLOWED_DEFAULT_SPDX_LICENSES.join(", ")}).`,
      });
    }

    if (entry.requiresNonGgufActorHead === true) {
      entryViolations.push({
        presetId: id,
        code: "forbidden_identifier",
        detail: `Grounding model "${id}" requires a non-GGUF custom <ACTOR> head incompatible with llama-server.`,
      });
    }

    const identity = [
      entry.id,
      entry.name,
      entry.upstreamBaseRepo,
      entry.ggufRepo ?? "",
      entry.githubRepo ?? "",
      entry.ggufModel?.fileName ?? "",
      entry.ggufModel?.url ?? "",
      ...(entry.mmprojFiles ?? []).flatMap((m) => [m.fileName, m.url]),
      entry.notes ?? "",
    ].join(" ");
    for (const { label, re } of FORBIDDEN_IDENTIFIER_RES) {
      if (re.test(identity)) {
        entryViolations.push({
          presetId: id,
          code: "forbidden_identifier",
          detail: `Grounding model "${id}" matches hard-blocked identifier "${label}".`,
        });
      }
    }
    for (const { label, re } of BLOCKED_LICENSE_RES) {
      if (re.test(entry.notes ?? "")) {
        entryViolations.push({
          presetId: id,
          code: "blocked_license",
          detail: `Grounding model "${id}" notes reference hard-blocked license "${label}".`,
        });
      }
    }

    if (entry.role !== "som-detector-seam") {
      if (!HEX40_RE.test(entry.upstreamBaseRevision) || /^0{40}$/.test(entry.upstreamBaseRevision)) {
        entryViolations.push({
          presetId: id,
          code: "missing_or_invalid_revision_sha",
          detail: `Grounding model "${id}" must pin a real 40-hex upstreamBaseRevision.`,
        });
      }
    }
    if (
      entry.ggufRevision !== undefined &&
      (!HEX40_RE.test(entry.ggufRevision) || /^0{40}$/.test(entry.ggufRevision))
    ) {
      entryViolations.push({
        presetId: id,
        code: "missing_or_invalid_revision_sha",
        detail: `Grounding model "${id}" must pin a real 40-hex ggufRevision.`,
      });
    }
    if (
      entry.githubRevision !== undefined &&
      (!HEX40_RE.test(entry.githubRevision) || /^0{40}$/.test(entry.githubRevision))
    ) {
      entryViolations.push({
        presetId: id,
        code: "missing_or_invalid_revision_sha",
        detail: `Grounding model "${id}" must pin a real 40-hex githubRevision.`,
      });
    }

    if (entry.ggufModel) {
      const parsed = extractHfRepoAndRevision(entry.ggufModel.url);
      if (!parsed) {
        entryViolations.push({
          presetId: id,
          code: "url_not_commit_pinned",
          detail: `Grounding model "${id}" ggufModel.url is not commit-pinned.`,
        });
      } else if (entry.ggufRevision && parsed.revision !== entry.ggufRevision) {
        entryViolations.push({
          presetId: id,
          code: "revision_url_mismatch",
          detail: `Grounding model "${id}" ggufModel.url commit (${parsed.revision}) does not match ggufRevision (${entry.ggufRevision}).`,
        });
      }
      if (
        !HEX64_RE.test(entry.ggufModel.sha256) ||
        !Number.isInteger(entry.ggufModel.size) ||
        entry.ggufModel.size <= 0
      ) {
        entryViolations.push({
          presetId: id,
          code: "invalid_file_sha256",
          detail: `Grounding model "${id}" ggufModel digest/size is invalid.`,
        });
      }
    }

    for (const mm of entry.mmprojFiles ?? []) {
      const parsed = extractHfRepoAndRevision(mm.url);
      if (!parsed) {
        entryViolations.push({
          presetId: id,
          code: "url_not_commit_pinned",
          detail: `Grounding model "${id}" mmproj "${mm.fileName}" URL is not commit-pinned.`,
        });
      } else if (entry.ggufRevision && parsed.revision !== entry.ggufRevision) {
        entryViolations.push({
          presetId: id,
          code: "mmproj_revision_mismatch",
          detail: `Grounding model "${id}" mmproj "${mm.fileName}" commit (${parsed.revision}) does not match ggufRevision (${entry.ggufRevision}).`,
        });
      }
      if (!HEX64_RE.test(mm.sha256) || !Number.isInteger(mm.size) || mm.size <= 0) {
        entryViolations.push({
          presetId: id,
          code: "invalid_file_sha256",
          detail: `Grounding model "${id}" mmproj "${mm.fileName}" digest/size is invalid.`,
        });
      }
    }

    if (entryViolations.length === 0) {
      pinnedCount += 1;
    } else {
      violations.push(...entryViolations);
    }
  }

  return {
    ok: entries.length > 0 && violations.length === 0,
    checkedEntries: entries.length,
    pinnedCount,
    violations,
  };
}

export interface OptInReflexPinAuditCandidate {
  readonly id: string;
  readonly name: string;
  readonly role:
    | "s0-detector"
    | "s1-watcher"
    | "s1-micro-vlm-onnx"
    | "s0-runtime-crate";
  readonly spdxLicense: string;
  readonly hfRepo?: string;
  readonly hfRevision?: string;
  readonly githubRepo?: string;
  readonly githubRevision?: string;
  readonly allowedVariants?: readonly string[];
  readonly onnxOpset?: number;
  readonly onnxFile?: {
    readonly filePath: string;
    readonly url?: string;
    readonly size: number;
    readonly sha256: string;
  } | null;
  readonly notes?: string;
}

const ALLOWED_REFLEX_SPDX_SET = new Set<string>([
  ...ALLOWED_DEFAULT_SPDX_LICENSES,
  "MIT OR Apache-2.0",
]);

/**
 * Audits Phase v7.5 real-time reflex perception, watcher, micro-VLM, and runtime pins:
 * - Hard-bans FastVLM (`apple-amlr`), Moondream 3 (`BSL-1.1`), `rfdetr[plus]` (`Atto/Femto/Pico/XL/2XL`,
 *   `PML-1.0`), `YOLOE` (`AGPL-3.0`), `YOLO-World` (`GPL-3.0`), and Ultralytics `YOLOv8/11/12` (`AGPL-3.0`).
 * - Enforces permissive OSI SPDX (`Apache-2.0`, `MIT`, `BSD-2-Clause`, `BSD-3-Clause`, `MIT OR Apache-2.0`).
 * - Enforces exact 40-hex commit SHAs on HF and/or GitHub repos and 64-hex SHA-256 + positive size on ONNX files.
 */
export function auditOptInReflexModelPins(
  entries: readonly OptInReflexPinAuditCandidate[],
): CatalogPinAuditReport {
  const violations: CatalogPinViolation[] = [];
  let pinnedCount = 0;

  for (const entry of entries) {
    const entryViolations: CatalogPinViolation[] = [];
    const id = entry.id || "<unknown>";
    const license = withoutUnseen(entry.spdxLicense.normalize("NFKC")).trim();

    const blockedHit = BLOCKED_LICENSE_RES.find(({ re }) => re.test(license));
    if (blockedHit) {
      entryViolations.push({
        presetId: id,
        code: "blocked_license",
        detail: `Reflex pin "${id}" uses hard-blocked license "${license}" (${blockedHit.label}).`,
      });
    } else if (!ALLOWED_REFLEX_SPDX_SET.has(license)) {
      entryViolations.push({
        presetId: id,
        code: "disallowed_license",
        detail: `Reflex pin "${id}" license "${license}" is not in allowed permissive OSI SPDX list.`,
      });
    }

    const identity = withoutUnseen(
      [
        entry.id,
        entry.name,
        entry.hfRepo ?? "",
        entry.githubRepo ?? "",
        ...(entry.allowedVariants ?? []),
        entry.onnxFile?.filePath ?? "",
        entry.onnxFile?.url ?? "",
        entry.notes ?? "",
      ]
        .join(" ")
        .normalize("NFKC"),
    );
    const cleanNotes = withoutUnseen((entry.notes ?? "").normalize("NFKC"));
    for (const { label, re } of FORBIDDEN_IDENTIFIER_RES) {
      if (re.test(identity)) {
        entryViolations.push({
          presetId: id,
          code: "forbidden_identifier",
          detail: `Reflex pin "${id}" matches hard-blocked identifier "${label}".`,
        });
      }
    }
    // Explicitly enforce RF-DETR Apache-2.0 variant allowlist: reject rfdetr[plus] variants
    // (plus, atto, femto, pico, xl, 2xl) even when listed non-adjacently inside `allowedVariants`.
    if (/(?<![A-Za-z])rf[\s_-]?detr(?![A-Za-z])/i.test(identity)) {
      const forbiddenRfDetrVariants = new Set(["plus", "atto", "femto", "pico", "xl", "2xl"]);
      for (const rawVariant of entry.allowedVariants ?? []) {
        const cleanVariant = withoutUnseen(rawVariant.normalize("NFKC")).trim().toLowerCase();
        if (forbiddenRfDetrVariants.has(cleanVariant) || cleanVariant.includes("plus")) {
          entryViolations.push({
            presetId: id,
            code: "forbidden_identifier",
            detail: `Reflex pin "${id}" declares PML-1.0 rfdetr[plus] variant "${rawVariant}" in allowedVariants.`,
          });
        }
      }
      const onnxRef = withoutUnseen(
        `${entry.onnxFile?.filePath ?? ""} ${entry.onnxFile?.url ?? ""}`.normalize("NFKC"),
      ).toLowerCase();
      if (/(?:^|[/_.-])(?:plus|atto|femto|pico|xl|2xl)(?:[/_.-]|$)/.test(onnxRef)) {
        entryViolations.push({
          presetId: id,
          code: "forbidden_identifier",
          detail: `Reflex pin "${id}" ONNX artifact references a PML-1.0 rfdetr[plus] variant.`,
        });
      }
    }
    for (const { label, re } of BLOCKED_LICENSE_RES) {
      if (re.test(cleanNotes)) {
        entryViolations.push({
          presetId: id,
          code: "blocked_license",
          detail: `Reflex pin "${id}" notes reference hard-blocked license "${label}".`,
        });
      }
    }

    const hasHfRev = entry.hfRevision !== undefined;
    const hasGhRev = entry.githubRevision !== undefined;
    if (!hasHfRev && !hasGhRev) {
      entryViolations.push({
        presetId: id,
        code: "missing_or_invalid_revision_sha",
        detail: `Reflex pin "${id}" must pin at least one 40-hex HF or GitHub revision SHA.`,
      });
    }
    if (hasHfRev && (!HEX40_RE.test(entry.hfRevision ?? "") || /^0{40}$/.test(entry.hfRevision ?? ""))) {
      entryViolations.push({
        presetId: id,
        code: "missing_or_invalid_revision_sha",
        detail: `Reflex pin "${id}" must pin a real 40-hex HF revision SHA.`,
      });
    }
    if (
      hasGhRev &&
      (!HEX40_RE.test(entry.githubRevision ?? "") || /^0{40}$/.test(entry.githubRevision ?? ""))
    ) {
      entryViolations.push({
        presetId: id,
        code: "missing_or_invalid_revision_sha",
        detail: `Reflex pin "${id}" must pin a real 40-hex GitHub revision SHA.`,
      });
    }

    if (entry.onnxFile) {
      if (
        !HEX64_RE.test(entry.onnxFile.sha256) ||
        !Number.isInteger(entry.onnxFile.size) ||
        entry.onnxFile.size <= 0
      ) {
        entryViolations.push({
          presetId: id,
          code: "invalid_file_sha256",
          detail: `Reflex pin "${id}" ONNX artifact digest/size is invalid.`,
        });
      }
      if (entry.onnxFile.url) {
        const parsed = extractHfRepoAndRevision(entry.onnxFile.url);
        if (!parsed) {
          entryViolations.push({
            presetId: id,
            code: "url_not_commit_pinned",
            detail: `Reflex pin "${id}" onnxFile.url is not commit-pinned.`,
          });
        } else if (entry.hfRevision && parsed.revision !== entry.hfRevision) {
          entryViolations.push({
            presetId: id,
            code: "revision_url_mismatch",
            detail: `Reflex pin "${id}" onnxFile.url commit (${parsed.revision}) does not match hfRevision (${entry.hfRevision}).`,
          });
        }
      }
    }

    if (entryViolations.length === 0) {
      pinnedCount += 1;
    } else {
      violations.push(...entryViolations);
    }
  }

  return {
    ok: entries.length > 0 && violations.length === 0,
    checkedEntries: entries.length,
    pinnedCount,
    violations,
  };
}

// ─── Phase v8.2 Track 1: next-gen execution-engine weight pins ──────────────────

export type NextGenEngineFamily = "rwkv7-recurrent" | "block-diffusion";
export type NextGenEngineAuditStatus = "verified" | "refused";

export interface NextGenEngineWeightPin {
  readonly id: string;
  readonly name: string;
  readonly family: NextGenEngineFamily;
  readonly paperRef: string;
  readonly spdxLicense: string;
  readonly hfRepo: string;
  readonly hfRevision: string;
  /** Optional single GGUF artifact pinned by commit URL + SHA-256 + size. */
  readonly ggufFile?: {
    readonly url: string;
    readonly sha256: string;
    readonly size: number;
  } | null;
  /** Whether a mainline zero-Python `llama-server` can execute these weights. */
  readonly mainlineLlamaServerRuntime: "supported-arch" | "unsupported";
  /** Always opt-in: next-gen engines never replace the speculative-AR default by pin alone. */
  readonly optInOnly: true;
  readonly notes?: string;
}

/**
 * Audited pins (HF API `sha` + `license` tags read 2026-12-19). RWKV-7 G1 weights are Apache-2.0
 * and the RWKV-7 architecture loads in mainline llama.cpp; Fast-dLLM v2 / LLaDA 2.0 weights are
 * Apache-2.0 but have no mainline `llama-server` block-diffusion decoding path.
 */
export const NEXT_GEN_ENGINE_WEIGHT_PINS: readonly NextGenEngineWeightPin[] = Object.freeze([
  {
    id: "rwkv7-g1-upstream",
    name: "RWKV-7 G1 (BlinkDL upstream .pth weights)",
    family: "rwkv7-recurrent",
    paperRef: "arXiv:2503.14456",
    spdxLicense: "Apache-2.0",
    hfRepo: "BlinkDL/rwkv7-g1",
    hfRevision: "c7065857e53a6680ae48cfa0646a9143d02fa126",
    ggufFile: null,
    mainlineLlamaServerRuntime: "supported-arch",
    optInOnly: true,
    notes: "Upstream checkpoints; convert to GGUF or use a pinned GGUF below.",
  },
  {
    id: "rwkv7-g1-0.4b-gguf-q4km",
    name: "RWKV-7 G1 0.4B GGUF Q4_K_M (mradermacher)",
    family: "rwkv7-recurrent",
    paperRef: "arXiv:2503.14456",
    spdxLicense: "Apache-2.0",
    hfRepo: "mradermacher/rwkv7-0.4B-g1-GGUF",
    hfRevision: "774bf8252e2e7e9ed632c60e2eb185842632a496",
    ggufFile: {
      url: "https://huggingface.co/mradermacher/rwkv7-0.4B-g1-GGUF/resolve/774bf8252e2e7e9ed632c60e2eb185842632a496/rwkv7-0.4B-g1.Q4_K_M.gguf",
      sha256: "8e06ad94afe0e1ee249a1e1add605da3a058d11354632b4b74a7b97015d605fb",
      size: 300_695_456,
    },
    mainlineLlamaServerRuntime: "supported-arch",
    optInOnly: true,
    notes: "Opt-in BYO GGUF used for the live BENCHMARKS.md §50 recurrent-state proof.",
  },
  {
    id: "fast-dllm-v2-7b",
    name: "Fast-dLLM v2 7B",
    family: "block-diffusion",
    paperRef: "arXiv:2509.26328",
    spdxLicense: "Apache-2.0",
    hfRepo: "Efficient-Large-Model/Fast_dLLM_v2_7B",
    hfRevision: "0661abf5f9f0ee338970d091052a26c8efa51974",
    ggufFile: null,
    mainlineLlamaServerRuntime: "unsupported",
    optInOnly: true,
    notes: "Safetensors only; no mainline llama-server block-cached diffusion decoding.",
  },
  {
    id: "llada-2.0-mini",
    name: "LLaDA 2.0 mini 16B-A1.4B",
    family: "block-diffusion",
    paperRef: "arXiv:2512.15745",
    spdxLicense: "Apache-2.0",
    hfRepo: "inclusionAI/LLaDA2.0-mini",
    hfRevision: "dad945cac317da394b390f82c7b40691d8a881ed",
    ggufFile: null,
    mainlineLlamaServerRuntime: "unsupported",
    optInOnly: true,
    notes: "Safetensors only; BYO LAN SGLang remains the only execution path.",
  },
]);

export interface NextGenEngineAuditEntry {
  readonly id: string;
  readonly family: NextGenEngineFamily;
  readonly status: NextGenEngineAuditStatus;
  readonly spdxLicense: string;
  readonly runnableOnMainlineLlamaServer: boolean;
  readonly reasons: readonly string[];
}

export interface NextGenEngineAuditReport extends CatalogPinAuditReport {
  readonly entries: readonly NextGenEngineAuditEntry[];
}

/**
 * Fail-closed SPDX + pin audit for RWKV-7 / Fast-dLLM v2 / LLaDA 2.0 weights: refuses any
 * unverified (unpinned / missing SHA), AGPL/GPL, non-commercial, or non-permissive license, and
 * any entry that is not strictly opt-in.
 */
export function auditNextGenEngineWeightPins(
  entries: readonly NextGenEngineWeightPin[] = NEXT_GEN_ENGINE_WEIGHT_PINS,
): NextGenEngineAuditReport {
  const violations: CatalogPinViolation[] = [];
  const audited: NextGenEngineAuditEntry[] = [];
  let pinnedCount = 0;
  for (const entry of entries) {
    const id = entry.id || "<unknown>";
    const own: CatalogPinViolation[] = [];
    const license = withoutUnseen(String(entry.spdxLicense ?? "").normalize("NFKC")).trim();
    const blocked = BLOCKED_LICENSE_RES.find(({ re }) => re.test(license));
    if (blocked) {
      own.push({ presetId: id, code: "blocked_license", detail: `Next-gen pin "${id}" uses hard-blocked license "${license}" (${blocked.label}).` });
    } else if (!ALLOWED_DEFAULT_SET.has(license)) {
      own.push({ presetId: id, code: "disallowed_license", detail: `Next-gen pin "${id}" license "${license}" is not permissive OSI SPDX.` });
    }
    const identity = withoutUnseen(`${entry.id} ${entry.name} ${entry.hfRepo}`.normalize("NFKC"));
    const withNotes = `${identity} ${withoutUnseen((entry.notes ?? "").normalize("NFKC"))}`;
    const identityHits = [
      ...FORBIDDEN_IDENTIFIER_RES.filter(({ re }) => re.test(withNotes)),
      ...FORBIDDEN_MODEL_IDENTITY_RES.filter(({ re }) => re.test(identity)),
    ];
    for (const { label } of identityHits) {
      own.push({
        presetId: id,
        code: "forbidden_identifier",
        detail: `Next-gen pin "${id}" matches hard-blocked identifier "${label}".`,
      });
    }
    for (const { label, re } of BLOCKED_LICENSE_RES) {
      if (re.test(withoutUnseen((entry.notes ?? "").normalize("NFKC")))) {
        own.push({ presetId: id, code: "blocked_license", detail: `Next-gen pin "${id}" notes reference hard-blocked license "${label}".` });
      }
    }
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(entry.hfRepo ?? "") || !HEX40_RE.test(entry.hfRevision ?? "") || /^0{40}$/.test(entry.hfRevision ?? "")) {
      own.push({ presetId: id, code: "missing_or_invalid_revision_sha", detail: `Next-gen pin "${id}" must pin a real HF repo + 40-hex revision.` });
    }
    if (entry.ggufFile) {
      const parsed = extractHfRepoAndRevision(entry.ggufFile.url);
      if (!parsed) {
        own.push({ presetId: id, code: "url_not_commit_pinned", detail: `Next-gen pin "${id}" GGUF URL is not commit-pinned.` });
      } else if (parsed.revision !== entry.hfRevision || parsed.repo !== entry.hfRepo) {
        own.push({ presetId: id, code: "revision_url_mismatch", detail: `Next-gen pin "${id}" GGUF URL does not match hfRepo@hfRevision.` });
      }
      if (!HEX64_RE.test(entry.ggufFile.sha256) || !Number.isInteger(entry.ggufFile.size) || entry.ggufFile.size <= 0) {
        own.push({ presetId: id, code: "invalid_file_sha256", detail: `Next-gen pin "${id}" GGUF digest/size is invalid.` });
      }
    }
    if (entry.optInOnly !== true) {
      own.push({ presetId: id, code: "byo_license_not_opt_in", detail: `Next-gen pin "${id}" must be strictly opt-in.` });
    }
    const verified = own.length === 0;
    if (verified) pinnedCount += 1;
    else violations.push(...own);
    audited.push({
      id,
      family: entry.family,
      status: verified ? "verified" : "refused",
      spdxLicense: license,
      runnableOnMainlineLlamaServer: verified && entry.mainlineLlamaServerRuntime === "supported-arch",
      reasons: own.map((v) => v.detail),
    });
  }
  return {
    ok: entries.length > 0 && violations.length === 0,
    checkedEntries: entries.length,
    pinnedCount,
    violations,
    entries: audited,
  };
}

// ─── Phase v9.3 Track 1: 3D Room Digital Twin & FLAME-Free Avatar SBOM Gate ────

/**
 * Phase v9.3 Hard License & Non-Commercial Asset Ban List (fail-closed in CI and runtime SBOM):
 * - `HOV-SG`: academic-only MIT commercial restriction clause.
 * - `MonoGS` (`arXiv:2311.11700`): Imperial College non-commercial license.
 * - In-process `RTG-SLAM` (`arXiv:2404.19706`): `GPL-3.0` copyleft (external user IPC only, banned in-process).
 * - MPI `FLAME` (`generic_model.pkl`): Max Planck Institute non-commercial head model.
 * - `InsightFace`: non-commercial face/landmark detector checkpoints (`buffalo_l` / `antelopev2`).
 */
export const V93_HARD_LICENSE_BAN_LIST = {
  licenses: [
    "GPL-3.0",
    "AGPL-3.0",
    "CC-BY-NC-4.0",
    "CC-BY-NC-SA-4.0",
    "Non-Commercial",
    "MIT-Academic-Only",
    "Imperial-Non-Commercial",
    "MPI-FLAME-Non-Commercial",
  ],
  identifiers: [
    "HOV-SG",
    "MonoGS",
    "RTG-SLAM",
    "FLAME",
    "generic_model.pkl",
    "InsightFace",
  ],
} as const;

export const V93_BANNED_SBOM_FILE_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: "MPI FLAME (generic_model.pkl)", re: /(?:^|[/\\])(?:generic_model|flame(?:_20\d\d)?|flame_static_embedding|flame_dynamic_embedding)\.(?:pkl|npz|obj|fbx|glb)$/i },
  { label: "HOV-SG", re: /(?:^|[/\\._-])hov[_-]?sg(?:[/\\._-]|$)/i },
  { label: "MonoGS", re: /(?:^|[/\\._-])mono[_-]?gs(?:[/\\._-]|$)/i },
  { label: "RTG-SLAM (GPL-3.0)", re: /(?:^|[/\\._-])rtg[_-]?slam(?:[/\\._-]|$)/i },
  { label: "InsightFace", re: /(?:^|[/\\._-])(?:insightface|buffalo_[ls]|antelopev2)(?:[/\\._-]|$)/i },
];

export const V93_BANNED_SBOM_MANIFEST_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: "HOV-SG", re: /(?<![A-Za-z])HOV[\s_-]?SG(?![A-Za-z])/i },
  { label: "MonoGS", re: /(?<![A-Za-z])Mono[\s_-]?GS(?![A-Za-z])/i },
  { label: "RTG-SLAM", re: /(?<![A-Za-z])RTG[\s_-]?SLAM(?![A-Za-z])/i },
  { label: "MPI FLAME (generic_model.pkl)", re: /(?<![A-Za-z0-9_])(?:generic_model\.pkl|flame_model|mpi[_-]?flame)(?![A-Za-z0-9_])/i },
  { label: "InsightFace", re: /(?<![A-Za-z])Insight[\s_-]?Face(?![A-Za-z])/i },
];

export type V93SpatialAvatarRole =
  | "room-twin-scene-graph"
  | "room-twin-layout-optin"
  | "avatar-relighting-rig"
  | "tethered-openxr-ar";

export interface V93SpatialAvatarPin {
  readonly id: string;
  readonly name: string;
  readonly role: V93SpatialAvatarRole;
  readonly spdxLicense: string;
  readonly optInOnly: boolean;
  readonly upstreamRepo: string;
  readonly paperRef?: string;
  readonly flameFree: boolean;
  readonly inProcessAllowed: boolean;
  readonly notes?: string;
}

const ALLOWED_V93_DEFAULT_SPDX = new Set<string>(ALLOWED_DEFAULT_SPDX_LICENSES);
const ALLOWED_V93_OPTIN_SPDX = new Set<string>([
  ...ALLOWED_DEFAULT_SPDX_LICENSES,
  "CC-BY-4.0",
]);

/**
 * Audited Phase v9.3 Track 1 spatial twin, avatar relighting, and OpenXR AR component SBOM.
 * Strictly zero FLAME, HOV-SG, MonoGS, in-process RTG-SLAM (GPL-3.0), or InsightFace assets.
 */
export const V93_SPATIAL_AVATAR_PINS: readonly V93SpatialAvatarPin[] = Object.freeze([
  {
    id: "clio-scene-graph",
    name: "Clio Task-Driven Open-Set 3D Scene Graph (MIT-SPARK)",
    role: "room-twin-scene-graph",
    spdxLicense: "BSD-2-Clause",
    optInOnly: true,
    upstreamRepo: "MIT-SPARK/Clio",
    paperRef: "arXiv:2404.13696",
    flameFree: true,
    inProcessAllowed: true,
    notes: "Local-only volatile-RAM 3D semantic clustering under <1.5 GB VRAM / <2 GB RAM caps.",
  },
  {
    id: "spatiallm-qwen-0.5b",
    name: "SpatialLM-Qwen-0.5B Oriented 3D Layout Model",
    role: "room-twin-layout-optin",
    spdxLicense: "CC-BY-4.0",
    optInOnly: true,
    upstreamRepo: "manycore-research/SpatialLM-Qwen-0.5B",
    paperRef: "arXiv:2506.07491",
    flameFree: true,
    inProcessAllowed: true,
    notes: "Strictly opt-in CC-BY-4.0 0.5B oriented 3D bounding-box layout parser over loopback.",
  },
  {
    id: "ict-facekit-relighting",
    name: "USC-ICT/ICT-FaceKit MIT Morphable Head & L2 SH Relighting",
    role: "avatar-relighting-rig",
    spdxLicense: "MIT",
    optInOnly: false,
    upstreamRepo: "USC-ICT/ICT-FaceKit",
    flameFree: true,
    inProcessAllowed: true,
    notes: "100% custom-mod compatible MIT 9-band L2 spherical harmonic ambient relighting (<2 ms @ 60 FPS).",
  },
  {
    id: "openxr-stereo-ar-xreal",
    name: "Android XR / OpenXR Tethered Stereo AR (XREAL Aura ~70 deg FoV)",
    role: "tethered-openxr-ar",
    spdxLicense: "Apache-2.0",
    optInOnly: true,
    upstreamRepo: "androidx.xr",
    flameFree: true,
    inProcessAllowed: true,
    notes: "6DoF room-anchor tracker & 3D spatial object pin overlay over pinned X25519MLKEM768 TLS.",
  },
]);

/**
 * Audits Phase v9.3 spatial digital twin & avatar SBOM entries fail-closed against the
 * 5 hard-banned assets (`HOV-SG`, `MonoGS`, in-process `RTG-SLAM` `GPL-3.0`, MPI `FLAME`
 * `generic_model.pkl`, and `InsightFace`) and SPDX license rules (`CC-BY-4.0` strictly opt-in).
 */
export function auditV93SpatialAvatarSbom(
  entries: readonly V93SpatialAvatarPin[] = V93_SPATIAL_AVATAR_PINS,
): CatalogPinAuditReport {
  const violations: CatalogPinViolation[] = [];
  let pinnedCount = 0;

  for (const entry of entries) {
    const own: CatalogPinViolation[] = [];
    const id = entry.id || "<unknown>";
    const license = withoutUnseen(String(entry.spdxLicense ?? "").normalize("NFKC")).trim();

    const blockedHit = BLOCKED_LICENSE_RES.find(({ re }) => re.test(license));
    if (blockedHit || /academic[- ]?only|imperial[- ]?non[- ]?commercial|mpi[- ]?flame/i.test(license)) {
      own.push({
        presetId: id,
        code: "blocked_license",
        detail: `v9.3 SBOM entry "${id}" uses hard-blocked license "${license}" (${blockedHit?.label ?? "non-commercial"}).`,
      });
    } else if (entry.optInOnly) {
      if (!ALLOWED_V93_OPTIN_SPDX.has(license)) {
        own.push({
          presetId: id,
          code: "disallowed_license",
          detail: `v9.3 opt-in SBOM entry "${id}" license "${license}" is not in allowed SPDX list (${[...ALLOWED_V93_OPTIN_SPDX].join(", ")}).`,
        });
      }
    } else if (!ALLOWED_V93_DEFAULT_SPDX.has(license)) {
      own.push({
        presetId: id,
        code: "byo_license_not_opt_in",
        detail: `v9.3 default SBOM entry "${id}" license "${license}" requires optInOnly: true.`,
      });
    }

    if (entry.flameFree !== true) {
      own.push({
        presetId: id,
        code: "forbidden_identifier",
        detail: `v9.3 SBOM entry "${id}" is not certified FLAME-free (flameFree must be true).`,
      });
    }
    if (entry.inProcessAllowed !== true) {
      own.push({
        presetId: id,
        code: "forbidden_identifier",
        detail: `v9.3 SBOM entry "${id}" is prohibited from in-process execution.`,
      });
    }

    const combined = withoutUnseen(
      `${entry.id} ${entry.name} ${entry.upstreamRepo} ${entry.notes ?? ""}`.normalize("NFKC"),
    );
    for (const { label, re } of FORBIDDEN_IDENTIFIER_RES) {
      if (re.test(combined)) {
        own.push({
          presetId: id,
          code: "forbidden_identifier",
          detail: `v9.3 SBOM entry "${id}" matches hard-blocked identifier "${label}".`,
        });
      }
    }
    for (const { label, re } of BLOCKED_LICENSE_RES) {
      if (re.test(withoutUnseen((entry.notes ?? "").normalize("NFKC")))) {
        own.push({
          presetId: id,
          code: "blocked_license",
          detail: `v9.3 SBOM entry "${id}" notes reference hard-blocked license "${label}".`,
        });
      }
    }

    if (own.length === 0) {
      pinnedCount += 1;
    } else {
      violations.push(...own);
    }
  }

  return {
    ok: entries.length > 0 && violations.length === 0,
    checkedEntries: entries.length,
    pinnedCount,
    violations,
  };
}

export interface SpeculativeDraftPinAuditCandidate {
  readonly id: string;
  readonly label: string;
  readonly family: string;
  readonly specType: "draft-simple" | "draft-dflash" | "draft-dflash2" | "draft-mtp";
  readonly fileName: string;
  readonly upstreamRevision: string;
  readonly url: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly spdxLicense: string;
  readonly vramGb: number;
  readonly notes?: string;
}

/**
 * Audits pinned lossless speculative decoding draft/MTP/DFlash GGUF assets:
 * - Exact 40-hex commit SHA matching the Hugging Face resolve URL.
 * - Exact 64-hex lowercase LFS SHA-256 and positive integer `sizeBytes`.
 * - Strictly permissive OSI SPDX license (`Apache-2.0`, `MIT`, `BSD-3-Clause`, `BSD-2-Clause`).
 * - Zero forbidden identifiers or blocked licenses.
 */
export function auditSpeculativeDraftPins(
  entries: readonly SpeculativeDraftPinAuditCandidate[],
): CatalogPinAuditReport {
  const violations: CatalogPinViolation[] = [];
  let pinnedCount = 0;

  for (const entry of entries) {
    const own: CatalogPinViolation[] = [];
    const id = entry.id || "<unknown>";
    const rev = entry.upstreamRevision?.trim() ?? "";

    if (!HEX40_RE.test(rev) || /^0{40}$/.test(rev)) {
      own.push({
        presetId: id,
        code: "missing_or_invalid_revision_sha",
        detail: `Speculative draft "${id}" must pin a real 40-hex lowercase upstreamRevision (got "${rev}").`,
      });
    }

    const parsed = extractHfRepoAndRevision(entry.url);
    if (!parsed) {
      own.push({
        presetId: id,
        code: "url_not_commit_pinned",
        detail: `Speculative draft "${id}" url is not pinned to a 40-hex Hugging Face commit: ${entry.url}`,
      });
    } else if (HEX40_RE.test(rev) && parsed.revision !== rev) {
      own.push({
        presetId: id,
        code: "revision_url_mismatch",
        detail: `Speculative draft "${id}" upstreamRevision (${rev}) does not match url commit (${parsed.revision}).`,
      });
    }

    if (
      !HEX64_RE.test(entry.sha256) ||
      !Number.isInteger(entry.sizeBytes) ||
      entry.sizeBytes <= 0
    ) {
      own.push({
        presetId: id,
        code: "invalid_file_sha256",
        detail: `Speculative draft "${id}" sha256/sizeBytes is invalid.`,
      });
    }

    const license = withoutUnseen(String(entry.spdxLicense ?? "").normalize("NFKC")).trim();
    const blockedHit = BLOCKED_LICENSE_RES.find(({ re }) => re.test(license));
    if (blockedHit) {
      own.push({
        presetId: id,
        code: "blocked_license",
        detail: `Speculative draft "${id}" uses hard-blocked license "${license}" (${blockedHit.label}).`,
      });
    } else if (!ALLOWED_DEFAULT_SET.has(license)) {
      own.push({
        presetId: id,
        code: "disallowed_license",
        detail: `Speculative draft "${id}" license "${license}" is not in permissive OSI SPDX allowlist (${ALLOWED_DEFAULT_SPDX_LICENSES.join(", ")}).`,
      });
    }

    const identity = [entry.id, entry.label, entry.family, entry.fileName, entry.url].join(" ");
    const combined = `${identity} ${entry.notes ?? ""}`;
    for (const { label, re } of FORBIDDEN_IDENTIFIER_RES) {
      if (re.test(combined)) {
        own.push({
          presetId: id,
          code: "forbidden_identifier",
          detail: `Speculative draft "${id}" matches hard-blocked identifier "${label}".`,
        });
      }
    }
    for (const { label, re } of FORBIDDEN_MODEL_IDENTITY_RES) {
      if (re.test(identity)) {
        own.push({
          presetId: id,
          code: "forbidden_identifier",
          detail: `Speculative draft "${id}" identity matches hard-blocked identifier "${label}".`,
        });
      }
    }
    for (const { label, re } of BLOCKED_LICENSE_RES) {
      if (re.test(entry.notes ?? "")) {
        own.push({
          presetId: id,
          code: "blocked_license",
          detail: `Speculative draft "${id}" notes reference hard-blocked license "${label}".`,
        });
      }
    }

    if (own.length === 0) {
      pinnedCount += 1;
    } else {
      violations.push(...own);
    }
  }

  return {
    ok: entries.length > 0 && violations.length === 0,
    checkedEntries: entries.length,
    pinnedCount,
    violations,
  };
}
