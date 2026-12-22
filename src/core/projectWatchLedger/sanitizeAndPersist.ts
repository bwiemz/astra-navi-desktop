import { createHash } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { resolveCanonicalPathSync } from "../ideBridge.ts";
import { sanitizeVisualText } from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import type {
  BuildBranchAttribution,
  BuildNotificationDeliveryRecord,
  BuildNotificationDeliveryStatus,
  BuildNotificationDispatchOutcome,
  PersistedProjectWatchLedger,
  ProjectBuildError,
  ProjectTargetBuildStatus,
  ProjectTargetState,
  ProjectWatchUnresolvedFailure,
  WatchedProjectRecord,
} from "./types.ts";

export const MAX_WATCHED_PROJECTS = 32;
export const MAX_TARGETS_PER_PROJECT = 24;
export const MAX_RETIRED_ALERT_IDS = 512;
export const MAX_DISPLAY_NAME_CHARS = 80;
export const MAX_BRANCH_CHARS = 120;
export const MAX_COMMIT_SHA_CHARS = 64;
export const MAX_TARGET_NAME_CHARS = 64;
export const MAX_OUTCOME_CHARS = 240;
export const MAX_USER_NOTES_CHARS = 600;
const MAX_ERROR_FILE_CHARS = 512;
const MAX_ERROR_CODE_CHARS = 64;
const MAX_ERROR_MESSAGE_CHARS = 300;

export const VALID_STATUSES = new Set<ProjectTargetBuildStatus>([
  "unknown",
  "queued",
  "building",
  "failed",
  "succeeded",
  "cancelled",
]);

const VALID_BRANCH_ATTRIBUTIONS = new Set<BuildBranchAttribution>([
  "explicit",
  "log_metadata",
  "git_reflog",
  "current_head",
  "historical_mismatch",
  "unknown",
]);

const VALID_DELIVERY_STATUSES = new Set<BuildNotificationDeliveryStatus>([
  "delivered",
  "rejected",
  "suppressed",
  "not_attempted",
]);

const RESERVED_TARGET_KEYS = new Set([
  "__proto__",
  "prototype",
  "constructor",
  "tostring",
  "valueof",
  "hasownproperty",
  "isprototypeof",
  "propertyisenumerable",
  "tolocalestring",
  "__definegetter__",
  "__definesetter__",
  "__lookupgetter__",
  "__lookupsetter__",
]);

export function scrubText(raw: string, maxChars: number): string {
  const withoutSec = withoutSecrets(raw);
  const visible = sanitizeVisualText(withoutSec, maxChars * 2);
  return visible
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function scrubPath(raw: string, maxChars: number): string {
  const withoutSec = withoutSecrets(raw);
  return withoutSec
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, "")
    .trim()
    .slice(0, maxChars);
}

export function scrubCommitSha(raw: string): string {
  const trimmed = raw.trim();
  if (/^[0-9a-f]{7,40}$/i.test(trimmed)) return trimmed.toLowerCase();
  return scrubText(trimmed, MAX_COMMIT_SHA_CHARS);
}

function stripTrailingSeparators(pathValue: string): string {
  let end = pathValue.length;
  while (end > 1 && (pathValue[end - 1] === "/" || pathValue[end - 1] === "\\")) {
    end -= 1;
  }
  return pathValue.slice(0, end);
}

function trimEdgeDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "-") start += 1;
  while (end > start && value[end - 1] === "-") end -= 1;
  return value.slice(start, end);
}

export function normalizePathForCompare(pathValue: string): string {
  const normalized = stripTrailingSeparators(pathValue) || pathValue;
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function canonicalizeProjectPathImpl(rawPath: string): {
  canonicalPath: string;
  inferredName: string;
} {
  const cleaned = scrubPath(rawPath, MAX_ERROR_FILE_CHARS);
  if (!cleaned) {
    return { canonicalPath: "", inferredName: "" };
  }
  const abs = resolve(cleaned);
  const canonRes = resolveCanonicalPathSync(abs);
  const resolvedPath = canonRes.loop ? abs : canonRes.path;
  const lower = resolvedPath.toLowerCase();
  if (lower.endsWith(".uproject")) {
    const dir = dirname(resolvedPath);
    const name = basename(resolvedPath).replace(/\.uproject$/i, "");
    return {
      canonicalPath: dir,
      inferredName: scrubText(name, MAX_DISPLAY_NAME_CHARS) || basename(dir),
    };
  }
  return {
    canonicalPath: resolvedPath,
    inferredName: scrubText(basename(resolvedPath), MAX_DISPLAY_NAME_CHARS) || "Project",
  };
}

export function deriveProjectIdImpl(canonicalPath: string, displayName?: string): string {
  const key = normalizePathForCompare(canonicalPath);
  const hash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12);
  const base = trimEdgeDashes(
    (displayName?.trim() || basename(canonicalPath) || "project")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-"),
  ).slice(0, 24);
  return `proj-${base || "project"}-${hash}`;
}

export function normalizeBuildNotificationOutcomeImpl(
  outcome: BuildNotificationDispatchOutcome | Error | null | undefined,
  options?: { suppressedReason?: string; nowMs?: number },
): BuildNotificationDeliveryRecord {
  const recordedAtMs = options?.nowMs ?? Date.now();
  if (options?.suppressedReason) {
    return {
      notificationDeliveryStatus: "suppressed",
      delivered: false,
      reason: scrubText(options.suppressedReason, MAX_OUTCOME_CHARS),
      recordedAtMs,
    };
  }
  if (outcome instanceof Error) {
    return {
      notificationDeliveryStatus: "rejected",
      delivered: false,
      reason: scrubText(outcome.message || "Notification delivery rejected", MAX_OUTCOME_CHARS),
      recordedAtMs,
    };
  }
  if (outcome === undefined || outcome === null) {
    return {
      notificationDeliveryStatus: "not_attempted",
      delivered: false,
      recordedAtMs,
    };
  }
  if (typeof outcome === "boolean") {
    return outcome
      ? { notificationDeliveryStatus: "delivered", delivered: true, recordedAtMs }
      : {
          notificationDeliveryStatus: "rejected",
          delivered: false,
          reason: "Notification callback returned false (rejected/declined).",
          recordedAtMs,
        };
  }
  const status = outcome.status;
  const reason = outcome.reason ? scrubText(outcome.reason, MAX_OUTCOME_CHARS) : undefined;
  if (status === "suppressed") {
    return {
      notificationDeliveryStatus: "suppressed",
      delivered: false,
      ...(reason ? { reason } : { reason: "Notification suppressed." }),
      recordedAtMs,
    };
  }
  if (
    outcome.delivered === false ||
    status === "rejected" ||
    status === "declined" ||
    status === "failed"
  ) {
    return {
      notificationDeliveryStatus: "rejected",
      delivered: false,
      ...(reason ? { reason } : { reason: `Notification ${status ?? "rejected"}.` }),
      recordedAtMs,
    };
  }
  if (outcome.delivered === true || status === "delivered" || status === "sent") {
    return {
      notificationDeliveryStatus: "delivered",
      delivered: true,
      ...(reason ? { reason } : {}),
      recordedAtMs,
    };
  }
  return {
    notificationDeliveryStatus: "rejected",
    delivered: false,
    reason: reason ?? "Notification outcome did not confirm delivery.",
    recordedAtMs,
  };
}

export function formatPartialTargetSuccessSummaryImpl(
  projectName: string,
  succeededTargetName: string,
  unresolvedSiblings: readonly ProjectWatchUnresolvedFailure[],
): string {
  const details = unresolvedSiblings.map((f) => {
    const loc = f.fileLine ? ` at ${f.fileLine}` : "";
    const msg = f.firstError?.message ? ` (${f.firstError.message})` : "";
    return `${f.targetName} still failing${loc}${msg}`;
  });
  return scrubText(
    `${projectName} ${succeededTargetName} succeeded; ${details.join("; ")} (all-clear suppressed).`,
    MAX_OUTCOME_CHARS * 2,
  );
}

export function sanitizeBuildError(
  err: ProjectBuildError | null | undefined,
): ProjectBuildError | null {
  if (!err || typeof err !== "object") return null;
  const file = scrubPath(typeof err.file === "string" ? err.file : "", MAX_ERROR_FILE_CHARS);
  const line =
    typeof err.line === "number" && Number.isFinite(err.line)
      ? Math.max(1, Math.trunc(err.line))
      : 1;
  const column =
    typeof err.column === "number" && Number.isFinite(err.column) && err.column >= 1
      ? Math.trunc(err.column)
      : undefined;
  const code =
    typeof err.code === "string" && err.code.trim()
      ? scrubText(err.code, MAX_ERROR_CODE_CHARS)
      : undefined;
  const message =
    scrubText(typeof err.message === "string" ? err.message : "", MAX_ERROR_MESSAGE_CHARS) ||
    "Build error";
  return {
    file,
    line,
    ...(column !== undefined ? { column } : {}),
    ...(code ? { code } : {}),
    message,
  };
}

export function formatErrorFileLine(err: ProjectBuildError | null): string | null {
  if (!err) return null;
  if (!err.file) return err.code ? `[${err.code}]` : null;
  const normalized = err.file.replace(/\\/g, "/");
  return `${normalized}:${err.line}${err.column ? `:${err.column}` : ""}`;
}

export function defaultOutcomeFor(
  targetName: string,
  status: ProjectTargetBuildStatus,
  firstError: ProjectBuildError | null,
): string {
  if (status === "succeeded") return `${targetName} build succeeded`;
  if (status === "failed") {
    const loc = formatErrorFileLine(firstError);
    if (loc && firstError?.message) {
      return scrubText(`${targetName} failed at ${loc}: ${firstError.message}`, MAX_OUTCOME_CHARS);
    }
    if (firstError?.message) {
      return scrubText(`${targetName} failed: ${firstError.message}`, MAX_OUTCOME_CHARS);
    }
    return `${targetName} build failed`;
  }
  if (status === "building") return `${targetName} building`;
  if (status === "queued") return `${targetName} queued`;
  if (status === "cancelled") return `${targetName} build cancelled`;
  return `${targetName} status unknown`;
}

export function cloneTarget(t: ProjectTargetState): ProjectTargetState {
  return {
    ...t,
    firstError: t.firstError ? { ...t.firstError } : null,
  };
}

export function cloneProject(p: WatchedProjectRecord): WatchedProjectRecord {
  const targets: Record<string, ProjectTargetState> = {};
  for (const [k, v] of Object.entries(p.targets)) {
    targets[k] = cloneTarget(v);
  }
  return {
    ...p,
    targets,
  };
}

export function sanitizeTargetName(raw: string): string {
  const cleaned = scrubText(raw, MAX_TARGET_NAME_CHARS);
  if (!cleaned || RESERVED_TARGET_KEYS.has(cleaned.toLowerCase())) return "";
  return cleaned;
}

export function getOwnTarget(
  targets: Record<string, ProjectTargetState>,
  key: string,
): ProjectTargetState | null {
  return key && Object.hasOwn(targets, key) ? (targets[key] ?? null) : null;
}

export function resolveTargetKey(
  targets: Record<string, ProjectTargetState>,
  requestedName: string,
): string {
  const cleaned = sanitizeTargetName(requestedName);
  if (!cleaned) return "";
  const lower = cleaned.toLowerCase();
  for (const key of Object.keys(targets)) {
    if (key.toLowerCase() === lower) return key;
  }
  return cleaned;
}

/** The saved ledger, or null when the whole document is not one she can read. */
export function parsePersisted(raw: unknown, nowMs: number): PersistedProjectWatchLedger | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj["version"] !== 1) return null;

  const projects: WatchedProjectRecord[] = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  if (Array.isArray(obj["projects"])) {
    for (const item of obj["projects"]) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const rawPath = typeof rec["canonicalPath"] === "string" ? rec["canonicalPath"] : "";
      if (!rawPath.trim()) continue;
      const { canonicalPath, inferredName } = canonicalizeProjectPathImpl(rawPath);
      if (!canonicalPath) continue;
      const pathNorm = normalizePathForCompare(canonicalPath);
      if (seenPaths.has(pathNorm)) continue;
      const displayName =
        typeof rec["displayName"] === "string" && rec["displayName"].trim()
          ? scrubText(rec["displayName"], MAX_DISPLAY_NAME_CHARS)
          : inferredName;
      const rawId = typeof rec["projectId"] === "string" ? rec["projectId"].trim() : "";
      const projectId =
        rawId && /^[a-zA-Z0-9._-]{4,80}$/.test(rawId) && !seenIds.has(rawId)
          ? rawId
          : deriveProjectIdImpl(canonicalPath, displayName);
      if (seenIds.has(projectId)) continue;
      seenIds.add(projectId);
      seenPaths.add(pathNorm);

      const targets: Record<string, ProjectTargetState> = {};
      if (rec["targets"] && typeof rec["targets"] === "object" && !Array.isArray(rec["targets"])) {
        const entries = Object.entries(rec["targets"] as Record<string, unknown>).slice(
          0,
          MAX_TARGETS_PER_PROJECT,
        );
        for (const [rawKey, rawVal] of entries) {
          const targetKey = sanitizeTargetName(rawKey);
          if (!targetKey || !rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
          const tObj = rawVal as Record<string, unknown>;
          const statusCandidate = tObj["status"] as ProjectTargetBuildStatus;
          const status: ProjectTargetBuildStatus = VALID_STATUSES.has(statusCandidate)
            ? statusCandidate
            : "unknown";
          const buildRevision =
            typeof tObj["buildRevision"] === "number" &&
            Number.isFinite(tObj["buildRevision"]) &&
            tObj["buildRevision"] >= 0
              ? Math.trunc(tObj["buildRevision"])
              : 0;
          const logTimestampMs =
            typeof tObj["logTimestampMs"] === "number" && Number.isFinite(tObj["logTimestampMs"])
              ? Math.trunc(tObj["logTimestampMs"])
              : 0;
          const firstError = sanitizeBuildError(tObj["firstError"] as ProjectBuildError | null);
          const alertId =
            typeof tObj["alertId"] === "string" && tObj["alertId"].trim()
              ? scrubText(tObj["alertId"], 120)
              : null;
          const alertRetired = tObj["alertRetired"] === true;
          const outcome =
            typeof tObj["outcome"] === "string" && tObj["outcome"].trim()
              ? scrubText(tObj["outcome"], MAX_OUTCOME_CHARS)
              : defaultOutcomeFor(targetKey, status, firstError);
          const updatedAtMs =
            typeof tObj["updatedAtMs"] === "number" && Number.isFinite(tObj["updatedAtMs"])
              ? Math.trunc(tObj["updatedAtMs"])
              : nowMs;
          const retiredAtMs =
            typeof tObj["retiredAtMs"] === "number" && Number.isFinite(tObj["retiredAtMs"])
              ? Math.trunc(tObj["retiredAtMs"])
              : null;
          const lastRetiredAlertId =
            typeof tObj["lastRetiredAlertId"] === "string" && tObj["lastRetiredAlertId"].trim()
              ? scrubText(tObj["lastRetiredAlertId"], 120)
              : null;
          const lastRetiredRevision =
            typeof tObj["lastRetiredRevision"] === "number" &&
            Number.isFinite(tObj["lastRetiredRevision"])
              ? Math.trunc(tObj["lastRetiredRevision"])
              : undefined;
          const lastRetiredTimestampMs =
            typeof tObj["lastRetiredTimestampMs"] === "number" &&
            Number.isFinite(tObj["lastRetiredTimestampMs"])
              ? Math.trunc(tObj["lastRetiredTimestampMs"])
              : undefined;

          const rawAttr = tObj["branchAttribution"] as BuildBranchAttribution | undefined;
          const branchAttribution =
            rawAttr && VALID_BRANCH_ATTRIBUTIONS.has(rawAttr) ? rawAttr : undefined;
          const rawDeliveryStatus = tObj["notificationDeliveryStatus"] as
            | BuildNotificationDeliveryStatus
            | undefined;
          const notificationDeliveryStatus =
            rawDeliveryStatus && VALID_DELIVERY_STATUSES.has(rawDeliveryStatus)
              ? rawDeliveryStatus
              : undefined;
          const notificationDelivered =
            typeof tObj["notificationDelivered"] === "boolean"
              ? notificationDeliveryStatus === "delivered" && tObj["notificationDelivered"]
              : undefined;
          const notificationDeliveryReason =
            typeof tObj["notificationDeliveryReason"] === "string" &&
            tObj["notificationDeliveryReason"].trim()
              ? scrubText(tObj["notificationDeliveryReason"], MAX_OUTCOME_CHARS)
              : undefined;

          targets[targetKey] = {
            status,
            buildRevision,
            logTimestampMs,
            firstError,
            alertId,
            alertRetired,
            outcome,
            updatedAtMs,
            ...(retiredAtMs !== null ? { retiredAtMs } : {}),
            ...(lastRetiredAlertId !== null ? { lastRetiredAlertId } : {}),
            ...(lastRetiredRevision !== undefined ? { lastRetiredRevision } : {}),
            ...(lastRetiredTimestampMs !== undefined ? { lastRetiredTimestampMs } : {}),
            ...(tObj["heldDuringGame"] === true ? { heldDuringGame: true } : {}),
            ...(branchAttribution ? { branchAttribution } : {}),
            ...(notificationDeliveryStatus ? { notificationDeliveryStatus } : {}),
            ...(notificationDelivered !== undefined ? { notificationDelivered } : {}),
            ...(notificationDeliveryReason ? { notificationDeliveryReason } : {}),
          };
        }
      }

      const selectedTarget =
        typeof rec["selectedTarget"] === "string" && rec["selectedTarget"].trim()
          ? sanitizeTargetName(rec["selectedTarget"])
          : null;

      const branchSwitchedAtMs =
        typeof rec["branchSwitchedAtMs"] === "number" &&
        Number.isFinite(rec["branchSwitchedAtMs"]) &&
        rec["branchSwitchedAtMs"] > 0
          ? Math.trunc(rec["branchSwitchedAtMs"])
          : undefined;
      const previousBranch =
        typeof rec["previousBranch"] === "string" && rec["previousBranch"].trim()
          ? scrubText(rec["previousBranch"], MAX_BRANCH_CHARS)
          : undefined;

      projects.push({
        projectId,
        displayName,
        canonicalPath,
        branch: typeof rec["branch"] === "string" ? scrubText(rec["branch"], MAX_BRANCH_CHARS) : "",
        commitSha:
          typeof rec["commitSha"] === "string" ? scrubCommitSha(rec["commitSha"]) : "",
        ...(branchSwitchedAtMs !== undefined ? { branchSwitchedAtMs } : {}),
        ...(previousBranch ? { previousBranch } : {}),
        selectedTarget,
        targets,
        quietDuringGame: rec["quietDuringGame"] !== false,
        userNotes:
          typeof rec["userNotes"] === "string"
            ? scrubText(rec["userNotes"], MAX_USER_NOTES_CHARS)
            : "",
        updatedAtMs:
          typeof rec["updatedAtMs"] === "number" && Number.isFinite(rec["updatedAtMs"])
            ? Math.trunc(rec["updatedAtMs"])
            : nowMs,
      });
      if (projects.length >= MAX_WATCHED_PROJECTS) break;
    }
  }

  const retiredAlertIds: string[] = [];
  if (Array.isArray(obj["retiredAlertIds"])) {
    for (const id of obj["retiredAlertIds"]) {
      if (typeof id === "string" && id.trim()) {
        retiredAlertIds.push(scrubText(id, 120));
      }
    }
  }
  const selectedProjectIdRaw =
    typeof obj["selectedProjectId"] === "string" ? obj["selectedProjectId"].trim() : null;
  const selectedProjectId =
    selectedProjectIdRaw && projects.some((p) => p.projectId === selectedProjectIdRaw)
      ? selectedProjectIdRaw
      : (projects[0]?.projectId ?? null);

  return {
    version: 1,
    selectedProjectId,
    projects,
    retiredAlertIds: [...new Set(retiredAlertIds)].slice(-MAX_RETIRED_ALERT_IDS),
    retiredAlertsTotal:
      typeof obj["retiredAlertsTotal"] === "number" &&
      Number.isFinite(obj["retiredAlertsTotal"]) &&
      obj["retiredAlertsTotal"] >= 0
        ? Math.trunc(obj["retiredAlertsTotal"])
        : retiredAlertIds.length,
    duplicateRetirementsSuppressed:
      typeof obj["duplicateRetirementsSuppressed"] === "number" &&
      Number.isFinite(obj["duplicateRetirementsSuppressed"]) &&
      obj["duplicateRetirementsSuppressed"] >= 0
        ? Math.trunc(obj["duplicateRetirementsSuppressed"])
        : 0,
    updatedAtMs:
      typeof obj["updatedAtMs"] === "number" && Number.isFinite(obj["updatedAtMs"])
        ? Math.trunc(obj["updatedAtMs"])
        : nowMs,
  };
}
