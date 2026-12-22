import { withoutSecrets } from "../secrets.ts";
import { scrubCredentialTokens } from "../supportBundle.ts";
import { redactDataImageUris } from "./dataImageRedaction.ts";
import type { PresenceSignals, PresenceState } from "./types.ts";

export const HANDOFF_TTL_MS = 5 * 60_000;

const FORBIDDEN_HANDOFF_KEYS = new Set([
  "screenCapture",
  "screenshot",
  "screenFrame",
  "desktopChat",
  "localChat",
  "notifications",
  "rawNotice",
  "rawNotifications",
  "privateKey",
  "unlockKey",
  "sessionToken",
]);

/** Structured error thrown fail-closed whenever a local-only or tainted session tries to export handoff data. */
export class HandoffBlockedError extends Error {
  readonly blocked = true as const;
  readonly reason = "local-only-or-tainted-session" as const;
  readonly details: readonly string[];

  constructor(
    message = "Handoff blocked: session contains local-only or tainted context.",
    details: readonly string[] = [],
  ) {
    super(message);
    this.name = "HandoffBlockedError";
    this.details = details;
  }
}

/**
 * Inspects a handoff payload or session privacy descriptor and fails closed whenever
 * `sessionReadLocalOnly` or any taint flag (`tainted`, `readOutsideText`, `visualTaint`,
 * `mcpTaint`, or non-empty `taintReasons`) is present.
 */
export function evaluateHandoffPrivacy(input: Record<string, unknown>): {
  blocked: boolean;
  reasons: string[];
} {
  const reasons: string[] = [];
  const pushUnique = (label: string): void => {
    const clean = label.trim().slice(0, 64);
    if (clean && !reasons.includes(clean)) reasons.push(clean);
  };

  const isTruthyTaintValue = (value: unknown): boolean => {
    if (value === true) return true;
    if (typeof value === "string") return value.trim().length > 0;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === "object" && value !== null) return true;
    return false;
  };

  const inspectRecord = (rec: Record<string, unknown>): void => {
    if (rec["sessionReadLocalOnly"] === true) pushUnique("sessionReadLocalOnly");
    if (rec["localOnly"] === true) pushUnique("localOnly");
    if (rec["tainted"] === true) pushUnique("tainted");
    if (isTruthyTaintValue(rec["readOutsideText"])) pushUnique("readOutsideText");
    if (isTruthyTaintValue(rec["visualTaint"])) pushUnique("visualTaint");
    if (isTruthyTaintValue(rec["mcpTaint"])) pushUnique("mcpTaint");
    const rawProvenance = rec["provenanceClass"];
    if (
      typeof rawProvenance === "string" &&
      /(?:^|_)(?:outside_tainted|tainted|local_only)$/i.test(rawProvenance.trim())
    ) {
      pushUnique(rawProvenance.trim().toLowerCase());
    }
    const rawReasons = rec["taintReasons"] ?? rec["reasons"];
    if (Array.isArray(rawReasons)) {
      for (const entry of rawReasons) {
        if (typeof entry === "string" && entry.trim().length > 0) {
          pushUnique(entry);
        }
      }
    }
  };

  inspectRecord(input);
  for (const nestedKey of ["taint", "privacy"] as const) {
    const nested = input[nestedKey];
    if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
      inspectRecord(nested as Record<string, unknown>);
    }
  }

  return { blocked: reasons.length > 0, reasons };
}

/** Derives whether the user is currently at the physical desktop or away. */
export function derivePresence(signals: PresenceSignals): PresenceState {
  if (signals.screenLocked || signals.idleSeconds >= 300) {
    return "away_from_desk";
  }
  return "at_desk";
}

function scrubHandoffString(raw: string): string {
  const noImages = redactDataImageUris(raw);
  // Normalize Bearer/Basic/token prefixes first, then preserve [redacted-secret] markers
  // expected by PeerStateSyncEngine.exportSanitizedHandoff, then apply full withoutSecrets()
  // and scrubCredentialTokens() so PEM private keys, AWS keys, and tokens never escape.
  const bearerRedacted = noImages.replace(
    /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    "$1 [hidden]",
  );
  const apiTokenRedacted = bearerRedacted
    .replace(/\bsk-(?:live-|proj-)?[A-Za-z0-9_-]{12,}\b/g, "[redacted-secret]")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[redacted-secret]")
    .replace(/\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{16,}\b/g, "[redacted-secret]");
  return scrubCredentialTokens(withoutSecrets(apiTokenRedacted));
}

/** Scrubs arbitrary handoff prose, titles, or mirrored thread text through image + secret + credential scrubbers. */
export function scrubHandoffText(raw: string): string {
  return scrubHandoffString(raw);
}

function scrubHandoffValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return scrubHandoffString(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return [];
    seen.add(value);
    return value.map((item) => scrubHandoffValue(item, seen));
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return {};
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_HANDOFF_KEYS.has(k)) continue;
      out[k] = scrubHandoffValue(v, seen);
    }
    return out;
  }
  return value;
}

/**
 * Strips any screen captures, desktop notification payloads, secrets, or local chat dumps from
 * cross-device handoff state to preserve Spec §4.4 per-device privacy boundaries.
 */
export function sanitizeHandoff(input: Record<string, unknown>): {
  summary: string;
  missionId?: string;
} {
  const safe = scrubHandoffValue(input) as Record<string, unknown>;
  const rawSummary = typeof safe["summary"] === "string" ? safe["summary"] : "";
  const cleanedSummary = withoutSecrets(rawSummary).trim().slice(0, 1200);
  const rawMission =
    typeof safe["missionId"] === "string" ? withoutSecrets(safe["missionId"]).trim() : "";
  return {
    summary: cleanedSummary,
    ...(rawMission ? { missionId: rawMission } : {}),
  };
}
