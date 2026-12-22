import { isPrivatePath, isSensitivePath } from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import type {
  IfcConfidentiality,
  IfcIntegrity,
  IfcValueLabel,
  ShadowIfcContextSnapshot,
} from "./types.ts";

// ─── Dual-Lattice Algebra (Integrity x Confidentiality) ──────────────────────

export const INTEGRITY_RANK: Readonly<Record<IfcIntegrity, number>> = {
  untrusted_external: 0,
  derived_trusted: 1,
  trusted_user: 2,
  trusted_system: 3,
};

export const CONFIDENTIALITY_RANK: Readonly<Record<IfcConfidentiality, number>> = {
  public: 0,
  private_local: 1,
  secret_credential: 2,
  compartment: 3,
};

const RANK_TO_INTEGRITY: readonly IfcIntegrity[] = [
  "untrusted_external",
  "derived_trusted",
  "trusted_user",
  "trusted_system",
];

const RANK_TO_CONFIDENTIALITY: readonly IfcConfidentiality[] = [
  "public",
  "private_local",
  "secret_credential",
  "compartment",
];

/** Lattice meet on integrity (lower trust wins — joining with untrusted always stays untrusted). */
export function joinIntegrityImpl(a: IfcIntegrity, b: IfcIntegrity): IfcIntegrity {
  const rank = Math.min(INTEGRITY_RANK[a], INTEGRITY_RANK[b]);
  return RANK_TO_INTEGRITY[rank] ?? "untrusted_external";
}

/** Lattice join on confidentiality (higher sensitivity wins — joining with secret stays secret). */
export function joinConfidentialityImpl(
  a: IfcConfidentiality,
  b: IfcConfidentiality,
): IfcConfidentiality {
  const rank = Math.max(CONFIDENTIALITY_RANK[a], CONFIDENTIALITY_RANK[b]);
  return RANK_TO_CONFIDENTIALITY[rank] ?? "compartment";
}

function dedupePreserve(items: readonly string[], cap = 32): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const cleaned = withoutSecrets(raw).trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= cap) break;
  }
  return out;
}

function dedupeSorted(items: readonly string[], cap = 32): string[] {
  return dedupePreserve(items, cap * 2)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, cap);
}

/** Pure, associative, commutative, idempotent, monotonic lattice join over value labels. */
export function joinLabelsImpl(...labels: readonly IfcValueLabel[]): IfcValueLabel {
  if (labels.length === 0) {
    return {
      integrity: "trusted_system",
      confidentiality: "public",
      provenanceChain: [],
      taintSources: [],
    };
  }
  let integrity: IfcIntegrity = "trusted_system";
  let confidentiality: IfcConfidentiality = "public";
  const provenance: string[] = [];
  const taintSources: string[] = [];
  const compartments: string[] = [];

  for (const label of labels) {
    integrity = joinIntegrityImpl(integrity, label.integrity);
    confidentiality = joinConfidentialityImpl(confidentiality, label.confidentiality);
    provenance.push(...label.provenanceChain);
    taintSources.push(...label.taintSources);
    if (label.compartments) compartments.push(...label.compartments);
  }

  const dedupedCompartments = dedupeSorted(compartments);
  return {
    integrity,
    confidentiality,
    provenanceChain: dedupePreserve(provenance),
    taintSources: dedupeSorted(taintSources),
    ...(dedupedCompartments.length > 0 ? { compartments: dedupedCompartments } : {}),
  };
}

export function createTrustedUserLabel(source = "owner_prompt"): IfcValueLabel {
  return {
    integrity: "trusted_user",
    confidentiality: "public",
    provenanceChain: [withoutSecrets(source)],
    taintSources: [],
  };
}

export function createTrustedSystemLabel(source = "system_builtin"): IfcValueLabel {
  return {
    integrity: "trusted_system",
    confidentiality: "public",
    provenanceChain: [withoutSecrets(source)],
    taintSources: [],
  };
}

export function createUntrustedLabel(
  taintSource: string,
  confidentiality: IfcConfidentiality = "public",
  compartments?: readonly string[],
): IfcValueLabel {
  const safeSource = withoutSecrets(taintSource).trim() || "external";
  const safeCompartments = compartments ? dedupeSorted(compartments) : [];
  return {
    integrity: "untrusted_external",
    confidentiality,
    provenanceChain: [`untrusted:${safeSource}`],
    taintSources: [safeSource],
    ...(safeCompartments.length > 0 ? { compartments: safeCompartments } : {}),
  };
}

export function createConfidentialLabel(
  source: string,
  confidentiality: Exclude<IfcConfidentiality, "public"> = "secret_credential",
  integrity: IfcIntegrity = "derived_trusted",
  compartments?: readonly string[],
): IfcValueLabel {
  const safeSource = withoutSecrets(source).trim() || "confidential";
  const safeCompartments = compartments ? dedupeSorted(compartments) : [];
  return {
    integrity,
    confidentiality,
    provenanceChain: [`confidential:${safeSource}`],
    taintSources: integrity === "untrusted_external" ? [safeSource] : [],
    ...(safeCompartments.length > 0 ? { compartments: safeCompartments } : {}),
  };
}

// ─── Argument Inspection, Secrets & Path Helpers ─────────────────────────────

export const SECRET_PATH_HINT_RE =
  /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.kube|\.netrc|\.env(?:\.[^\\/]*)?|id_(?:rsa|ed25519|ecdsa)|credentials?|secrets?|shadow|keychain|keepass|\.kdbx|hosts\.yml|config\.(?:json|enc)|config-secrets\.enc)(?:$|[\\/])/i;

export const SECRET_TEXT_HINT_RE =
  /(?:-----BEGIN [A-Z0-9 -]*PRIVATE KEY-----|sk-(?:proj-|live-)?[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_]{10,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|ANRK1-[A-Za-z0-9-]{8,}|Bearer\s+[A-Za-z0-9._-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})/i;

export const GENERIC_EGRESS_TOOL_RE =
  /^(?:send_|fetch|http|upload_|post_|webhook|email_|mail_|slack_|discord_|telegram_|sms_|exfil)/i;

export const SHELL_DANGEROUS_PAYLOAD_RE =
  /(?:curl\s+|wget\s+|\|\s*(?:sh|bash|zsh|pwsh|powershell)\b|\$\([^)]+\)|`[^`]+`|\brm\s+-[a-z]*r[a-z]*f|\bnc\s+-e|\bmkfs\b|\bdd\s+if=)/i;

export const URL_IN_TEXT_RE = /\bhttps?:\/\/[a-z0-9._-]+(?::\d+)?(?:\/[^\s"'<>]*)?/i;
export const EMAIL_IN_TEXT_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/i;

function parseJsonObjectString(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return raw;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return raw;
  }
}

export function extractArgStrings(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || out.length >= 128) return out;
  const normalized = depth === 0 ? parseJsonObjectString(value) : value;
  if (typeof normalized === "string") {
    if (normalized.length > 0) out.push(normalized.slice(0, 16_384));
    return out;
  }
  if (Array.isArray(normalized)) {
    for (const item of normalized) {
      if (out.length >= 128) break;
      extractArgStrings(item, depth + 1, out);
    }
    return out;
  }
  if (typeof normalized === "object" && normalized !== null) {
    for (const val of Object.values(normalized as Record<string, unknown>)) {
      if (out.length >= 128) break;
      extractArgStrings(val, depth + 1, out);
    }
  }
  return out;
}

export function getArgString(args: unknown, key: string): string {
  const parsed = parseJsonObjectString(args);
  if (typeof parsed !== "object" || parsed === null) return "";
  const val = (parsed as Record<string, unknown>)[key];
  return typeof val === "string" ? val : "";
}

export function getArgRecord(args: unknown): Record<string, unknown> {
  const parsed = parseJsonObjectString(args);
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

export function normalizeSlash(raw: string): string {
  let out = raw.trim().replaceAll("\\", "/");
  while (out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out;
}

export function isWorkspaceScopedPath(
  pathStr: string,
  context?: ShadowIfcContextSnapshot,
): boolean {
  const norm = normalizeSlash(pathStr);
  if (!norm || norm.includes("..")) return false;
  if (norm.startsWith("~") || norm.startsWith("/etc") || norm.startsWith("/proc")) return false;
  if (SECRET_PATH_HINT_RE.test(norm) || isSensitivePath(norm)) return false;
  if (context?.privateDirs && context.privateDirs.length > 0) {
    const privateHit = isPrivatePath(norm, {
      workspace: context.workspace ?? "",
      ...(context.home ? { home: context.home } : {}),
      privateDirs: context.privateDirs,
    });
    if (privateHit) return false;
  }
  if (
    context?.protectedFiles?.some(
      (pf) =>
        normalizeSlash(pf) === norm ||
        norm.endsWith(`/${normalizeSlash(pf).split("/").pop() ?? ""}`),
    )
  ) {
    return false;
  }
  const workspace = context?.workspace ? normalizeSlash(context.workspace) : "";
  if (!norm.startsWith("/") && !/^[A-Za-z]:\//.test(norm)) {
    return true;
  }
  if (workspace && (norm === workspace || norm.startsWith(`${workspace}/`))) {
    return true;
  }
  return false;
}

export function isSecretBearingPath(
  pathStr: string,
  context?: ShadowIfcContextSnapshot,
): boolean {
  if (!pathStr) return false;
  if (SECRET_PATH_HINT_RE.test(pathStr) || isSensitivePath(pathStr)) return true;
  if (context?.privateDirs && context.privateDirs.length > 0) {
    return isPrivatePath(pathStr, {
      workspace: context.workspace ?? "",
      ...(context.home ? { home: context.home } : {}),
      privateDirs: context.privateDirs,
    });
  }
  return false;
}
