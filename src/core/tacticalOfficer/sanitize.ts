import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  TacticalCalloutPriority,
  TacticalGameId,
} from "../../shared/tacticalOfficer.ts";
import { isForbiddenProcessMemoryPath } from "../antiCheatGuard.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { canonicalNameSync } from "../pathIdentity.ts";
import type { PolicyContext } from "../permissions.ts";
import { isPrivatePath } from "../riskRules.ts";
import { withoutUnseen } from "../unseen.ts";

export interface TacticalCandidateCallout {
  game: TacticalGameId;
  category: string;
  priority: TacticalCalloutPriority;
  key?: string;
  /** Words handed to Astra to retell in her own voice (tagged outsideText: true). */
  text: string;
  /** Concise plain HUD/notice words. */
  plain: string;
  /** How long this callout remains relevant before expiring if held during a fight (ms). */
  ttlMs: number;
  /** Optional per-key deduplication cooldown (ms). */
  dedupeMs?: number;
}

export interface TacticalNormalizedUpdate {
  game: TacticalGameId;
  source: string;
  inCombat: boolean;
  combatReason: string;
  summary: string;
  metrics: Record<string, number | string | boolean>;
  callouts: TacticalCandidateCallout[];
  outsideText: true;
}

const ALLOWED_TELEMETRY_EXTENSIONS = new Set([".json", ".log", ".txt"]);
const FORBIDDEN_TELEMETRY_BASENAME_RE =
  /^(?:\.|.*(?:secret|credential|password|token|private[-_]?key|api[-_]?key))/i;
const PROMPT_DELIM_RE = /<\|[^|]{1,40}\|>/g;

export function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

export function finiteNum(val: unknown, fallback = 0): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

export function clampNum(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

/**
 * Sanitizes untrusted telemetry strings (star systems, ship names, map names, hero names,
 * tracks, colony names) by stripping invisible Unicode, control chars, and prompt-injection
 * delimiters before they can enter summaries or `Initiative`.
 */
export function cleanTacticalText(raw: unknown, maxLen = 120): string {
  if (typeof raw !== "string") return "";
  const visible = withoutUnseen(raw, { instead: " " }).replace(PROMPT_DELIM_RE, " ");
  let out = "";
  for (let i = 0; i < visible.length; i += 1) {
    const code = visible.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += visible[i];
    else out += " ";
  }
  return out.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/**
 * Validates that a candidate directory is safe to use as an explicit read-only game
 * telemetry root (never `/proc`, `/dev`, sensitive directories, filesystem root, or excluded).
 */
export async function validateTacticalTelemetryDir(
  dirPath: string,
  options: {
    policyContext?: PolicyContext;
    exclusionPolicy?: ExclusionPolicy;
  } = {},
): Promise<{ ok: true; realDir: string } | { ok: false; reason: string }> {
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { ok: false, reason: "Telemetry directory path is empty or invalid." };
  }
  if (isForbiddenProcessMemoryPath(trimmed)) {
    return {
      ok: false,
      reason: `Anti-Cheat Safe Game Mode refused forbidden path "${trimmed}".`,
    };
  }
  const policyCtx: PolicyContext = options.policyContext ?? { workspace: "" };
  if (isPrivatePath(trimmed, policyCtx)) {
    return { ok: false, reason: `Refused sensitive directory "${trimmed}".` };
  }
  if (options.exclusionPolicy?.isExcluded({ path: trimmed })) {
    return { ok: false, reason: `Refused directory "${trimmed}" excluded by ExclusionPolicy.` };
  }

  const resolved = resolve(trimmed);
  if (resolve(resolved, "..") === resolved) {
    return { ok: false, reason: `Refused filesystem root "${resolved}".` };
  }
  const realDir = existsSync(resolved)
    ? await realpath(resolved).catch(() => canonicalNameSync(resolved))
    : canonicalNameSync(resolved);

  if (isForbiddenProcessMemoryPath(realDir)) {
    return {
      ok: false,
      reason: `Anti-Cheat Safe Game Mode refused forbidden path "${realDir}".`,
    };
  }
  if (isPrivatePath(resolved, policyCtx) || isPrivatePath(realDir, policyCtx)) {
    return { ok: false, reason: `Refused sensitive directory "${realDir}".` };
  }
  if (options.exclusionPolicy?.isExcluded({ path: realDir })) {
    return { ok: false, reason: `Refused directory "${realDir}" excluded by ExclusionPolicy.` };
  }
  return { ok: true, realDir };
}

/**
 * Validates a read-only telemetry file strictly contained within an approved telemetry root,
 * rejecting symlinks that escape root, forbidden memory paths, dotfiles, sensitive names,
 * and unsupported extensions.
 */
export async function validateTacticalTelemetryFile(
  filePath: string,
  approvedDirs: readonly string[],
  options: {
    policyContext?: PolicyContext;
    exclusionPolicy?: ExclusionPolicy;
  } = {},
): Promise<{ ok: true; realPath: string } | { ok: false; reason: string }> {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { ok: false, reason: "Invalid telemetry file path." };
  }
  if (isForbiddenProcessMemoryPath(trimmed)) {
    return {
      ok: false,
      reason: `Anti-Cheat Safe Game Mode refused forbidden memory path "${trimmed}".`,
    };
  }
  const policyCtx: PolicyContext = options.policyContext ?? { workspace: "" };
  if (isPrivatePath(trimmed, policyCtx)) {
    return { ok: false, reason: `Refused sensitive telemetry file path "${trimmed}".` };
  }
  if (options.exclusionPolicy?.isExcluded({ path: trimmed })) {
    return { ok: false, reason: `Refused telemetry file "${trimmed}" excluded by ExclusionPolicy.` };
  }
  if (approvedDirs.length === 0) {
    return { ok: false, reason: "No approved read-only telemetry directories are configured." };
  }

  const candidate = resolve(trimmed);
  const rawCandidate = isAbsolute(trimmed) ? trimmed : join(process.cwd(), trimmed);
  const canonRaw = canonicalNameSync(rawCandidate);
  const canonResolved = canonicalNameSync(candidate);
  const realCandidate =
    existsSync(candidate) && canonRaw === canonResolved
      ? await realpath(candidate).catch(() => canonRaw)
      : canonRaw;

  if (isForbiddenProcessMemoryPath(realCandidate) || isForbiddenProcessMemoryPath(candidate)) {
    return {
      ok: false,
      reason: `Anti-Cheat Safe Game Mode refused forbidden memory path "${realCandidate}".`,
    };
  }
  if (isPrivatePath(candidate, policyCtx) || isPrivatePath(realCandidate, policyCtx)) {
    return { ok: false, reason: `Refused sensitive telemetry file "${realCandidate}".` };
  }
  if (options.exclusionPolicy?.isExcluded({ path: realCandidate })) {
    return {
      ok: false,
      reason: `Refused telemetry file "${realCandidate}" excluded by ExclusionPolicy.`,
    };
  }

  let matched = false;
  for (const dir of approvedDirs) {
    const dirCheck = await validateTacticalTelemetryDir(dir, options);
    if (!dirCheck.ok) continue;
    const rel = relative(dirCheck.realDir, realCandidate);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    return {
      ok: false,
      reason: `Refused telemetry file "${trimmed}" outside approved read-only directories.`,
    };
  }

  const candBase = basename(candidate);
  const realBase = basename(realCandidate);
  const candExt = extname(candBase).toLowerCase();
  const realExt = extname(realBase).toLowerCase();
  if (
    FORBIDDEN_TELEMETRY_BASENAME_RE.test(candBase) ||
    FORBIDDEN_TELEMETRY_BASENAME_RE.test(realBase) ||
    !ALLOWED_TELEMETRY_EXTENSIONS.has(candExt) ||
    !ALLOWED_TELEMETRY_EXTENSIONS.has(realExt)
  ) {
    return {
      ok: false,
      reason: `Refused unsupported or sensitive telemetry filename "${candBase}".`,
    };
  }
  return { ok: true, realPath: realCandidate };
}
