import { scrubCredentialTokens } from "../credentialScrub.ts";
import {
  extractCodeRunTestsArgs,
  HOST_TEST_EXECUTION_NOTICE,
  isCodeRunTestsToolName,
  previewTestCommand,
} from "../ideBridge.ts";
import { isInside } from "../pathHelpers.ts";
import type { PolicyContext, RequestSummary } from "../permissions.ts";
import { analyzeCommandSnapshotTargets } from "../shellSnapshotTargets.ts";
import { compareText } from "../textDiff.ts";
import {
  getSharedWebDreamerLookaheadEngine,
  type LookaheadRecommendation,
  type LookaheadRiskLevel,
  type WebDreamerLookaheadEngine,
  type WebDreamerLookaheadResult,
} from "../webDreamerLookahead.ts";
import { normalizeToolNameForMatching } from "./sequenceGuard.ts";
import { GIT_BLAST_RE, GIT_DESTRUCTIVE_SOURCE, type CommandRisk } from "./shellRiskRules.ts";
import { extractUnwrappedTokenLists, normalizeShellForPreview } from "./shellUnwrap.ts";

// ---------- unified irreversible action confirmation previews (F6.4 + v6.1) ----------

export type ActionPreviewType =
  | "shell_destructive"
  | "outbound_send"
  | "payment"
  | "delete"
  | "public_post"
  | "file_write"
  | "remote_action"
  | "mcp_action"
  | "webmcp_action"
  | "other";

export type ActionBlastRadius =
  | "single_item"
  | "directory"
  | "workspace"
  | "external_recipients"
  | "system_wide";

export type ActionEgressClass =
  | "local_only"
  | "same_origin_browser"
  | "external_network"
  | "remote_fleet"
  | "external_recipients";

export const SNAPSHOT_READY_BADGE = "CoW/APFS/Btrfs/VSS snapshot ready";
export const IRREVERSIBLE_BADGE = "Irreversible";
export const UNDO_UNAVAILABLE_BADGE = "Undo unavailable";
export const READ_ONLY_BADGE = "Read-only";

export interface ActionPreviewLookaheadCard {
  readonly predictionId: string;
  readonly ran: boolean;
  readonly bypassed: boolean;
  readonly bypassReason: string | null;
  readonly riskLevel: LookaheadRiskLevel;
  readonly hazardProbability: number;
  readonly recommendation: LookaheadRecommendation;
  readonly pruningApplied: boolean;
  readonly pruningAutoDisabled: boolean;
  readonly calibrationConfidence: number;
  readonly rollingBrierScore: number | null;
  readonly predictedStateDelta: string;
  readonly predictedConsequences: readonly string[];
  readonly elapsedMs: number;
}

export interface ActionPreviewLookaheadOptions {
  readonly engine?: WebDreamerLookaheadEngine;
  readonly userIntent?: string;
  readonly expectedTarget?: string;
  readonly a11yLabel?: string;
  readonly a11yRole?: string;
  readonly pageOrigin?: string;
  readonly a11yContext?: readonly string[];
}

export interface ActionPreviewImpactCard {
  /** Row 1: Action & exact normalized target (path, URL origin, or recipient). */
  readonly actionLabel: string;
  readonly exactTarget: string;
  readonly targets: readonly string[];
  /** Row 2: Reversibility & snapshot badge (`"CoW/APFS/Btrfs/VSS snapshot ready"` vs `"Irreversible"`). */
  readonly reversible: boolean;
  readonly snapshotBadge: string;
  readonly snapshotAvailable: boolean;
  /** Row 3: Blast radius (file count, byte delta, network egress class). */
  readonly blastRadiusLabel: string;
  readonly fileCount: number | null;
  readonly byteDelta: number | null;
  readonly egressClass: ActionEgressClass;
  /** Row 4: Expandable counterfactual dry-run diff (powered by `dryRun.ts` + `textDiff.ts`). */
  readonly counterfactualDiff: string | null;
  readonly counterfactualSummary: string | null;
  /** Phase v8.3 advisory `< 800 ms` WebDreamer/WMA lookahead card (external irreversible actions only). */
  readonly advisoryLookahead?: ActionPreviewLookaheadCard;
  /** Exact bound `(toolName, normalizedTarget)` eligible for 1-click 2m/1-use declassification. */
  readonly declassificationBinding?: {
    readonly toolName: string;
    readonly normalizedTarget: string;
  };
}

export interface ActionPreview {
  irreversible: boolean;
  actionType: ActionPreviewType;
  targets: string[];
  summary: string;
  blastRadius: ActionBlastRadius;
  previewPayload: Record<string, unknown>;
  /** Phase v6.1 structured 4-row impact & counterfactual dry-run card metadata. */
  impactCard?: ActionPreviewImpactCard;
}

const DESTRUCTIVE_SHELL_RE = new RegExp(
  `(?:^|[;&|(\\n]\\s*)(?:rm|rmdir|mv|dd|mkfs(?:\\.[a-z0-9]+)?|shred|truncate|killall|pkill|format|diskpart)\\b|(?:^|[;&|(\\n]\\s*)kill\\s+-9\\b|(?:^|[;&|(\\n]\\s*)find\\b[^\\n;|&]*(?:\\s-delete\\b|\\s-(?:exec|execdir|ok|okdir)\\s+(?:[^\\s;|&]*\\/)?(?:rm|rmdir|mv|shred|truncate|dd)\\b)|${GIT_DESTRUCTIVE_SOURCE}|\\b(?:chmod|chown)\\b[^\\n;|&]*(?:\\s-[a-zA-Z]*[rR][a-zA-Z]*\\b|\\s--recursive\\b)|\\bsystemctl\\s+(?:stop|disable|mask)\\b|\\b(?:DROP\\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\\s+TABLE|DELETE\\s+FROM)\\b`,
  "i",
);

const PAYMENT_TOOL_RE =
  /(?:^|[_:.-])(pay|payment|transfer|charge|checkout|purchase|invoice_send|send_invoice|stripe|billing|wire|refund|send_money)(?:$|[_:.-])/i;
const PUBLIC_POST_TOOL_RE =
  /(?:^|[_:.-])(post|publish|tweet|toot|comment|issue_create|create_issue|pr_create|create_pull_request|deploy|release|broadcast|submit_post)(?:$|[_:.-])/i;
const OUTBOUND_SEND_TOOL_RE =
  /(?:^|[_:.-])(send_email|send_mail|email|mail|send_message|send|reply|dm|sms|call|webhook|notify|forward|invite|upload)(?:$|[_:.-])/i;
const DELETE_TOOL_RE =
  /(?:^|[_:.-])(delete|remove|unlink|purge|drop|trash|erase|wipe|destroy)(?:$|[_:.-])/i;

function scrubPreviewText(text: string, maxLen = 400): string {
  const scrubbed = scrubCredentialTokens(text).replace(/\s+/g, " ").trim();
  return scrubbed.length > maxLen ? `${scrubbed.slice(0, maxLen)}…` : scrubbed;
}

function scrubPreviewValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[truncated]";
  if (typeof value === "string") return scrubPreviewText(value, 500);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => scrubPreviewValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 20) break;
      if (/pass(?:word|wd)?|secret|token|api[_-]?key|private[_-]?key|auth/i.test(k)) {
        out[k] = "[redacted]";
      } else {
        out[k] = scrubPreviewValue(v, depth + 1);
      }
      count += 1;
    }
    return out;
  }
  return String(value);
}

function extractStringList(record: Record<string, unknown>, keys: readonly string[]): string[] {
  const found: string[] = [];
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw === "string" && raw.trim()) {
      found.push(scrubPreviewText(raw, 200));
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" && item.trim()) {
          found.push(scrubPreviewText(item, 200));
        }
      }
    }
  }
  return [...new Set(found)];
}

/**
 * What a command names, at most `limit`. `asRun`: in the reading of the system it runs on, as a
 * preview shows them; otherwise in every reading the rules judge, as how far it reaches is.
 */
function extractCommandTargets(rawCommand: string, asRun = true, limit = 12): string[] {
  const unwrappedLists = extractUnwrappedTokenLists(rawCommand, asRun);
  const targets: string[] = [];
  for (const tokenList of unwrappedLists) {
    let pastDoubleDash = false;
    for (const tok of tokenList.slice(1)) {
      const val = tok.value.trim();
      if (!val) continue;
      if (!pastDoubleDash && val === "--") {
        pastDoubleDash = true;
        continue;
      }
      if (!pastDoubleDash && val.startsWith("-")) continue;
      if (/^(?:&&|\|\||[|;]|[0-9]*>>?|[0-9]*<<?|&>>?|<>)$/.test(val)) continue;
      targets.push(scrubPreviewText(val, 200));
      if (targets.length >= limit) break;
    }
    if (targets.length >= limit) break;
  }
  if (targets.length > 0) return [...new Set(targets)];

  const scrubbed = scrubCredentialTokens(rawCommand);
  const tokens = scrubbed
    .split(/[\s;|&<>()]+/)
    .map((t) => t.replace(/^["']|["']$/g, "").trim())
    .filter(Boolean);
  if (tokens.length <= 1) return [];
  for (const tok of tokens.slice(1)) {
    if (tok.startsWith("-")) continue;
    if (/^(?:&&|\|\||[|;])$/.test(tok)) continue;
    targets.push(scrubPreviewText(tok, 200));
    if (targets.length >= limit) break;
  }
  return [...new Set(targets)];
}

function classifyShellBlastRadius(command: string, targets: readonly string[]): ActionBlastRadius {
  // Judged in every reading, as the risk is: on Windows a program of Git's reads `'` as a
  // quote where cmd.exe does not, so `env -S'rm -rf /'` names `/` to it.
  const variants = normalizeShellForPreview(command);
  const named = [...targets, ...extractCommandTargets(command, false, Number.POSITIVE_INFINITY)];
  if (
    variants.some((v) =>
      /\b(?:mkfs|dd|diskpart|format|shutdown|reboot|poweroff|killall|systemctl\s+(?:stop|disable|mask)|DROP\s+DATABASE|DROP\s+TABLE|TRUNCATE\s+TABLE)\b/i.test(
        v,
      ),
    ) ||
    named.some((t) => /^\/(?:$|etc\b|usr\b|var\b|boot\b|bin\b|lib\b|sys\b|proc\b)/.test(t))
  ) {
    return "system_wide";
  }
  if (variants.some((v) => GIT_BLAST_RE.test(v))) {
    return "workspace";
  }
  if (
    variants.some(
      (v) =>
        /\s-[a-zA-Z]*[rR]/.test(v) ||
        /\brmdir\b|\b--recursive\b|\bfind\b[^\n;|&]*\s-delete\b/i.test(v),
    )
  ) {
    return "directory";
  }
  return targets.length > 1 ? "directory" : "single_item";
}

function isShellSnapshotDeterminableForPreview(
  rawCommand: string,
): boolean {
  return analyzeCommandSnapshotTargets(rawCommand).determinable;
}

const EGRESS_CLASS_LABELS: Readonly<Record<ActionEgressClass, string>> = {
  local_only: "Local only (no network egress)",
  same_origin_browser: "Same-origin browser page",
  external_network: "External network egress",
  remote_fleet: "Remote paired machine",
  external_recipients: "External recipients / third-party service",
};

const SHELL_NET_PREVIEW_RE =
  /(?:^|[\s;|&(])(?:curl|wget|nc|ncat|netcat|ssh|scp|sftp|rsync|ftp|dig|nslookup|sendmail|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i;

export function normalizeActionTargetForPreview(toolName: string, rawTarget: string): string {
  const trimmed = scrubPreviewText(rawTarget, 240);
  if (!trimmed) return toolName;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      return u.pathname && u.pathname !== "/" ? `${u.origin}${u.pathname}` : u.origin;
    } catch {
      return trimmed;
    }
  }
  return trimmed.replace(/\\/g, "/");
}

function formatByteDeltaLabel(byteDelta: number | null): string | null {
  if (byteDelta === null || !Number.isFinite(byteDelta)) return null;
  const sign = byteDelta >= 0 ? "+" : "-";
  const abs = Math.abs(Math.trunc(byteDelta));
  if (abs < 1024) return `${sign}${abs} B`;
  if (abs < 1024 * 1024) return `${sign}${(abs / 1024).toFixed(1)} KB`;
  return `${sign}${(abs / (1024 * 1024)).toFixed(1)} MB`;
}

function formatBlastRadiusRow(input: {
  blastRadius: ActionBlastRadius;
  fileCount: number | null;
  byteDelta: number | null;
  egressClass: ActionEgressClass;
}): string {
  const parts: string[] = [];
  if (input.fileCount !== null) {
    parts.push(`${input.fileCount} ${input.fileCount === 1 ? "target" : "targets"}`);
  }
  const bytes = formatByteDeltaLabel(input.byteDelta);
  if (bytes !== null) {
    parts.push(bytes);
  }
  parts.push(EGRESS_CLASS_LABELS[input.egressClass]);
  if (parts.length === 0) return input.blastRadius.replace("_", " ");
  return parts.join(" · ");
}

function defaultActionLabel(toolName: string, actionType: ActionPreviewType): string {
  switch (actionType) {
    case "shell_destructive":
      return "Run destructive shell command";
    case "file_write":
      return "Write local file";
    case "outbound_send":
      return `Outbound send (${toolName})`;
    case "payment":
      return `Payment / billing (${toolName})`;
    case "public_post":
      return `Public post (${toolName})`;
    case "delete":
      return `Delete (${toolName})`;
    case "remote_action":
      return `Remote action (${toolName})`;
    case "webmcp_action":
      return `Browser WebMCP (${toolName})`;
    case "mcp_action":
      return `MCP tool (${toolName})`;
    default:
      return toolName === "run_command"
        ? "Run shell command"
        : toolName === "read_web_page"
          ? "Fetch web page"
          : toolName === "open"
            ? "Open target"
            : toolName;
  }
}

function buildPayloadCounterfactualPreview(
  toolName: string,
  previewPayload: Record<string, unknown>,
  explicitDiff: string | null,
): { diff: string | null; summary: string | null } {
  if (explicitDiff && explicitDiff.trim().length > 0) {
    return {
      diff: explicitDiff,
      summary: "Counterfactual unified diff ready",
    };
  }
  const serialized = JSON.stringify(previewPayload, null, 2);
  if (serialized && serialized !== "{}") {
    const cmp = compareText("", serialized, { context: 0, maxLines: 40 });
    return {
      diff: cmp.text || serialized,
      summary: `Counterfactual payload preview for ${toolName}`,
    };
  }
  return { diff: null, summary: null };
}

const DECLASSIFICATION_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "web_search",
  "research",
  "a2a_send",
  "search_connectors",
  "clipboard",
  "clipboard_quick_action",
  "send_email",
  "send_message",
]);

function hasUrlQueryOrHash(rawTarget: string): boolean {
  const trimmed = rawTarget.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.search.length > 0 || parsed.hash.length > 0 || trimmed.includes("?") || trimmed.includes("#");
  } catch {
    return true;
  }
}

function attachImpactCard(
  toolName: string,
  base: Omit<ActionPreview, "impactCard">,
  opts: {
    actionLabel?: string;
    exactTarget?: string;
    snapshotAvailable?: boolean;
    snapshotBadge?: string;
    fileCount?: number | null;
    byteDelta?: number | null;
    egressClass?: ActionEgressClass;
    counterfactualDiff?: string | null;
    counterfactualSummary?: string | null;
    allowDeclassificationBinding?: boolean;
  } = {},
): ActionPreview {
  const explicitTarget = (opts.exactTarget ?? base.targets[0] ?? "").trim();
  const hasConcreteTarget =
    explicitTarget.length > 0 && explicitTarget.toLowerCase() !== toolName.trim().toLowerCase();
  const rawTarget = explicitTarget || toolName;
  const exactTarget = normalizeActionTargetForPreview(toolName, rawTarget);
  const snapshotAvailable =
    opts.snapshotAvailable ??
    (!base.irreversible && base.previewPayload["snapshotBacked"] === true);
  const reversible = !base.irreversible;
  const snapshotBadge =
    opts.snapshotBadge ??
    (base.irreversible
      ? IRREVERSIBLE_BADGE
      : snapshotAvailable
        ? SNAPSHOT_READY_BADGE
        : base.previewPayload["undoUnavailable"] === true
          ? UNDO_UNAVAILABLE_BADGE
          : READ_ONLY_BADGE);
  const egressClass: ActionEgressClass =
    opts.egressClass ??
    (base.actionType === "webmcp_action"
      ? "same_origin_browser"
      : base.actionType === "remote_action"
        ? "remote_fleet"
        : base.actionType === "outbound_send" ||
            base.actionType === "payment" ||
            base.actionType === "public_post" ||
            base.actionType === "mcp_action"
          ? "external_recipients"
          : base.blastRadius === "external_recipients"
            ? "external_network"
            : "local_only");
  const fileCount =
    opts.fileCount !== undefined
      ? opts.fileCount
      : base.targets.length > 0
        ? base.targets.length
        : null;
  const payloadBytes =
    typeof base.previewPayload["bytes"] === "number" ? base.previewPayload["bytes"] : null;
  const byteDelta = opts.byteDelta !== undefined ? opts.byteDelta : payloadBytes;
  const cf =
    opts.counterfactualDiff !== undefined || opts.counterfactualSummary !== undefined
      ? {
          diff: opts.counterfactualDiff ?? null,
          summary: opts.counterfactualSummary ?? null,
        }
      : buildPayloadCounterfactualPreview(
          toolName,
          base.previewPayload,
          typeof base.previewPayload["diff"] === "string" ? base.previewPayload["diff"] : null,
        );
  const canBindDeclassify =
    opts.allowDeclassificationBinding !== false &&
    hasConcreteTarget &&
    exactTarget.length > 0 &&
    exactTarget.toLowerCase() !== toolName.trim().toLowerCase() &&
    !DECLASSIFICATION_FORBIDDEN_TOOLS.has(toolName.trim()) &&
    !hasUrlQueryOrHash(rawTarget) &&
    !exactTarget.includes("*") &&
    !exactTarget.includes("?") &&
    !exactTarget.includes("#") &&
    !isCodeRunTestsToolName(toolName);
  return {
    ...base,
    impactCard: {
      actionLabel: opts.actionLabel ?? defaultActionLabel(toolName, base.actionType),
      exactTarget,
      targets: base.targets,
      reversible,
      snapshotBadge,
      snapshotAvailable,
      blastRadiusLabel: formatBlastRadiusRow({
        blastRadius: base.blastRadius,
        fileCount,
        byteDelta,
        egressClass,
      }),
      fileCount,
      byteDelta,
      egressClass,
      counterfactualDiff: cf.diff,
      counterfactualSummary: cf.summary,
      ...(canBindDeclassify
        ? { declassificationBinding: { toolName, normalizedTarget: exactTarget } }
        : {}),
    },
  };
}

/**
 * Builds a structured, secret-scrubbed `ActionPreview` describing reversibility,
 * targets, blast radius, counterfactual dry-run diff, and 4-row impact card metadata
 * for permission prompts (F6.4 + Phase v6.1).
 */
export function buildActionPreview(
  toolName: string,
  input: unknown,
  verdict: {
    sensitive?: boolean;
    reason?: string;
    commandRisk?: CommandRisk;
    summary?: RequestSummary;
    /** A program the command may run that it does not name (see `Verdict`). */
    unseenProgram?: string;
  } = {},
  context?: PolicyContext,
): ActionPreview {
  const rec = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  if (verdict.reason === "This was asked for from another device, not at this PC.") {
    return attachImpactCard(
      toolName,
      {
        irreversible: false,
        actionType: "other",
        targets: [],
        summary: "Blocked while away from PC",
        blastRadius: "single_item",
        previewPayload: {},
      },
      {
        actionLabel: "Blocked while away from PC",
        exactTarget: "(away)",
        snapshotAvailable: false,
        snapshotBadge: UNDO_UNAVAILABLE_BADGE,
        allowDeclassificationBinding: false,
      },
    );
  }
  const action = typeof rec["action"] === "string" ? rec["action"].trim() : "";
  const scrubbedSummaryDiff =
    typeof verdict.summary?.diff === "string" ? scrubCredentialTokens(verdict.summary.diff) : null;

  // 1. Shell commands (run_command, start_mission, or remote action="run")
  if (
    toolName === "run_command" ||
    toolName === "start_mission" ||
    (toolName === "remote" && action === "run")
  ) {
    const rawCommand =
      typeof rec["command"] === "string"
        ? rec["command"]
        : typeof verdict.summary?.rawCommand === "string"
          ? verdict.summary.rawCommand
          : typeof verdict.summary?.detail === "string"
            ? verdict.summary.detail
            : "";
    const scrubbedCommand = scrubCredentialTokens(rawCommand);
    const rawCwd =
      typeof rec["cwd"] === "string" && rec["cwd"].trim() ? scrubPreviewText(rec["cwd"], 240) : undefined;
    const commandPreviewLine = rawCwd
      ? `(cwd: ${rawCwd})\n$ ${scrubbedCommand}`
      : `$ ${scrubbedCommand}`;
    const targets = extractCommandTargets(rawCommand);
    const isRemote = toolName === "remote";
    const hasNetEgress =
      isRemote || normalizeShellForPreview(rawCommand).some((v) => SHELL_NET_PREVIEW_RE.test(v));
    // A program the command does not name may change any file: no undo copy covers it.
    const { unseenProgram } = verdict;
    const snapshotDeterminable =
      !isRemote && !unseenProgram && isShellSnapshotDeterminableForPreview(rawCommand);
    const undoUnavailable = !isRemote && !snapshotDeterminable;
    const undoWarning = undoUnavailable
      ? unseenProgram
        ? `Undo is unavailable for this command because it may run ${unseenProgram}, which can change any file.`
        : "Undo is unavailable for this command because target paths cannot be determined ahead of time."
      : undefined;
    const destructive = normalizeShellForPreview(rawCommand).some((v) =>
      DESTRUCTIVE_SHELL_RE.test(v),
    );
    const cmdDiff =
      scrubbedSummaryDiff ??
      (scrubbedCommand ? compareText("", commandPreviewLine, { context: 0, maxLines: 24 }).text : null);
    if (destructive) {
      const blastRadius = classifyShellBlastRadius(rawCommand, targets);
      const effectiveTargets = targets.length > 0 ? targets : [scrubPreviewText(scrubbedCommand, 160)];
      return attachImpactCard(
        toolName,
        {
          irreversible: true,
          actionType: "shell_destructive",
          targets: effectiveTargets,
          summary: `Irreversible shell command (${blastRadius.replace("_", " ")}): ${scrubPreviewText(scrubbedCommand, 180)}${undoUnavailable ? " [Undo unavailable]" : ""}`,
          blastRadius,
          previewPayload: {
            command: scrubPreviewText(scrubbedCommand, 800),
            ...(rawCwd ? { cwd: rawCwd } : {}),
            snapshotBacked: false,
            ...(undoUnavailable ? { undoUnavailable: true, undoWarning } : {}),
            ...(verdict.commandRisk ? { commandRisk: verdict.commandRisk } : {}),
            ...(isRemote && typeof rec["machine"] === "string"
              ? { machine: scrubPreviewText(rec["machine"], 80) }
              : {}),
          },
        },
        {
          exactTarget: effectiveTargets[0] ?? scrubPreviewText(scrubbedCommand, 160),
          snapshotAvailable: false,
          snapshotBadge: IRREVERSIBLE_BADGE,
          egressClass: isRemote ? "remote_fleet" : hasNetEgress ? "external_network" : "local_only",
          fileCount: targets.length > 0 ? targets.length : 1,
          counterfactualDiff: cmdDiff,
          counterfactualSummary: undoWarning ?? "Simulated destructive shell command preview",
          allowDeclassificationBinding: false,
        },
      );
    }
    const effectiveTargets = targets.length > 0 ? targets : [scrubPreviewText(scrubbedCommand, 160)];
    return attachImpactCard(
      toolName,
      {
        irreversible: false,
        actionType: isRemote ? "remote_action" : "other",
        targets: effectiveTargets,
        summary: `Shell command: ${scrubPreviewText(scrubbedCommand, 180)}${undoUnavailable ? " [Undo unavailable: target paths cannot be determined ahead of time]" : ""}`,
        blastRadius: isRemote ? "external_recipients" : "single_item",
        previewPayload: {
          command: scrubPreviewText(scrubbedCommand, 800),
          ...(rawCwd ? { cwd: rawCwd } : {}),
          snapshotBacked: snapshotDeterminable,
          ...(undoUnavailable ? { undoUnavailable: true, undoWarning } : {}),
          ...(verdict.commandRisk ? { commandRisk: verdict.commandRisk } : {}),
        },
      },
      {
        exactTarget: effectiveTargets[0] ?? scrubPreviewText(scrubbedCommand, 160),
        snapshotAvailable: snapshotDeterminable,
        snapshotBadge: snapshotDeterminable
          ? SNAPSHOT_READY_BADGE
          : isRemote
            ? IRREVERSIBLE_BADGE
            : UNDO_UNAVAILABLE_BADGE,
        egressClass: isRemote ? "remote_fleet" : hasNetEgress ? "external_network" : "local_only",
        fileCount: targets.length > 0 ? targets.length : 1,
        counterfactualDiff: cmdDiff,
        counterfactualSummary:
          undoWarning ??
          (snapshotDeterminable
            ? "Pre-change snapshot targets determined"
            : "Simulated shell command preview"),
      },
    );
  }

  // 1b. Coding Companion host test execution (`plugin:code.run_tests`)
  if (isCodeRunTestsToolName(toolName)) {
    const extracted = extractCodeRunTestsArgs(input);
    const ws = context?.workspace ?? process.cwd();
    const preview = extracted.conflictError
      ? {
          ok: false,
          workspace: ws,
          command: "(refused: ambiguous arguments)",
          error: extracted.conflictError,
          hostExecutionNotice: HOST_TEST_EXECUTION_NOTICE,
        }
      : previewTestCommand(ws, {
          ...(extracted.command !== undefined ? { command: extracted.command } : {}),
          ...(extracted.target !== undefined ? { target: extracted.target } : {}),
          ...(extracted.filter !== undefined ? { filter: extracted.filter } : {}),
        });
    const scrubbedCmd = scrubPreviewText(scrubCredentialTokens(preview.command), 400);
    const previewTargets = [
      preview.workspace,
      ...(extracted.target ? [scrubPreviewText(extracted.target, 200)] : []),
    ];
    return attachImpactCard(
      toolName,
      {
        irreversible: false,
        actionType: "other",
        targets: previewTargets,
        summary: `Run host tests (${scrubbedCmd}) in ${preview.workspace} — ${preview.hostExecutionNotice}${preview.error ? ` [Refused: ${preview.error}]` : ""}`,
        blastRadius: "workspace",
        previewPayload: {
          command: scrubbedCmd,
          ...(preview.runner ? { runner: preview.runner } : {}),
          ...(preview.program ? { program: preview.program } : {}),
          ...(preview.args ? { args: preview.args } : {}),
          ...(preview.argv ? { argv: preview.argv } : {}),
          workspace: preview.workspace,
          hostExecution: true,
          outsidePluginSandbox: true,
          warning: preview.hostExecutionNotice,
          ...(preview.error ? { error: preview.error } : {}),
        },
      },
      {
        actionLabel: "Run host tests outside plugin sandbox",
        exactTarget: preview.workspace,
        snapshotAvailable: false,
        snapshotBadge: UNDO_UNAVAILABLE_BADGE,
        egressClass: "local_only",
        counterfactualDiff: compareText("", `$ ${scrubbedCmd}`, { context: 0, maxLines: 20 }).text,
        counterfactualSummary: preview.hostExecutionNotice,
        allowDeclassificationBinding: false,
      },
    );
  }

  // 2. Local file writes / edits
  if (
    toolName === "write_file" ||
    toolName === "edit_file" ||
    (toolName === "remote" && (action === "write_file" || action === "put"))
  ) {
    const path = typeof rec["path"] === "string" ? scrubPreviewText(rec["path"], 240) : "";
    const oldText =
      typeof rec["oldContent"] === "string"
        ? rec["oldContent"]
        : typeof rec["oldText"] === "string"
          ? rec["oldText"]
          : typeof rec["old_string"] === "string"
            ? rec["old_string"]
            : "";
    const content =
      typeof rec["content"] === "string"
        ? rec["content"]
        : typeof rec["newContent"] === "string"
          ? rec["newContent"]
          : typeof rec["newText"] === "string"
            ? rec["newText"]
            : typeof rec["new_string"] === "string"
              ? rec["new_string"]
              : "";
    const isRemote = toolName === "remote";
    const insideWorkspace = Boolean(path && context?.workspace && isInside(path, context.workspace));
    const blastRadius: ActionBlastRadius = isRemote
      ? "external_recipients"
      : insideWorkspace
        ? "workspace"
        : "single_item";
    const byteCount = Buffer.byteLength(content, "utf8");
    const computedEditDiff =
      oldText.length > 0 || content.length > 0
        ? compareText(
            scrubCredentialTokens(oldText),
            scrubCredentialTokens(content),
            { context: 2, maxLines: 60 },
          ).text
        : null;
    const fallbackDiff = scrubbedSummaryDiff ?? computedEditDiff;
    const effectiveDiffSummary = scrubbedSummaryDiff
      ? "Unified line diff against current file"
      : oldText.length > 0
        ? "Proposed line diff"
        : `New/updated content (${byteCount} bytes)`;
    return attachImpactCard(
      toolName,
      {
        irreversible: isRemote,
        actionType: isRemote ? "remote_action" : "file_write",
        targets: path ? [path] : [],
        summary: `${isRemote ? "Remote file write" : toolName === "edit_file" ? "Edit file" : "Write file"}${path ? `: ${path}` : ""} (${content.length} chars)`,
        blastRadius,
        previewPayload: {
          ...(path ? { path } : {}),
          bytes: byteCount,
          diff: fallbackDiff,
          snapshotBacked: !isRemote,
        },
      },
      {
        actionLabel: isRemote ? "Write remote file" : toolName === "edit_file" ? "Edit file" : "Write file",
        exactTarget: path || "(unnamed file)",
        snapshotAvailable: !isRemote,
        snapshotBadge: isRemote ? IRREVERSIBLE_BADGE : SNAPSHOT_READY_BADGE,
        fileCount: path ? 1 : 0,
        byteDelta: byteCount,
        egressClass: isRemote ? "remote_fleet" : "local_only",
        counterfactualDiff: fallbackDiff,
        counterfactualSummary: effectiveDiffSummary,
      },
    );
  }

  const combinedName = action ? `${toolName}:${action}` : toolName;
  const matchName = normalizeToolNameForMatching(combinedName);

  // 2b. Chrome 150+ WebMCP browser page tools (`webmcp:<originHash>.<toolName>`)
  if (toolName.startsWith("webmcp:")) {
    const exactOrigin =
      typeof rec["_webmcpOrigin"] === "string"
        ? scrubPreviewText(rec["_webmcpOrigin"], 200)
        : extractStringList(rec, ["origin", "url"])[0] ?? toolName;
    const readOnly = rec["_webmcpReadOnly"] === true;
    const scrubbedArgs = { ...rec };
    delete scrubbedArgs["_webmcpOrigin"];
    delete scrubbedArgs["_webmcpReadOnly"];
    const payload = scrubPreviewValue(scrubbedArgs) as Record<string, unknown>;
    const argBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    const targets = [exactOrigin];
    return attachImpactCard(
      toolName,
      {
        irreversible: !readOnly,
        actionType: "webmcp_action",
        targets,
        summary: `${readOnly ? "Read-only" : "Mutating"} WebMCP browser tool ${toolName} on ${exactOrigin}`,
        blastRadius: "external_recipients",
        previewPayload: {
          origin: exactOrigin,
          readOnly,
          bytes: argBytes,
          arguments: payload,
        },
      },
      {
        actionLabel: readOnly ? `Read browser tool (${toolName})` : `Invoke browser tool (${toolName})`,
        exactTarget: exactOrigin,
        snapshotAvailable: false,
        snapshotBadge: readOnly ? READ_ONLY_BADGE : IRREVERSIBLE_BADGE,
        fileCount: 1,
        byteDelta: argBytes,
        egressClass: "same_origin_browser",
      },
    );
  }

  // 3. Payments / financial transfers
  if (PAYMENT_TOOL_RE.test(matchName)) {
    const targets = extractStringList(rec, [
      "recipient",
      "to",
      "account",
      "destination",
      "vendor",
      "invoice",
      "invoiceId",
      "customer",
    ]);
    const amount = rec["amount"] ?? rec["total"] ?? rec["price"];
    const currency = typeof rec["currency"] === "string" ? rec["currency"].trim() : undefined;
    const amountLabel =
      amount !== undefined ? `${String(amount)}${currency ? ` ${currency}` : ""}` : "payment";
    return attachImpactCard(
      toolName,
      {
        irreversible: true,
        actionType: "payment",
        targets,
        summary: `Irreversible payment (${amountLabel})${targets.length ? ` to ${targets.join(", ")}` : ""}`,
        blastRadius: "external_recipients",
        previewPayload: scrubPreviewValue({
          ...(amount !== undefined ? { amount } : {}),
          ...(currency ? { currency } : {}),
          recipients: targets,
          ...(action ? { action } : {}),
        }) as Record<string, unknown>,
      },
      {
        snapshotAvailable: false,
        snapshotBadge: IRREVERSIBLE_BADGE,
        egressClass: "external_recipients",
        allowDeclassificationBinding: false,
      },
    );
  }

  // 4. Public posts / publications / deployments
  if (PUBLIC_POST_TOOL_RE.test(matchName)) {
    const targets = extractStringList(rec, [
      "repo",
      "repository",
      "channel",
      "forum",
      "board",
      "url",
      "target",
      "environment",
      "org",
    ]);
    const title = typeof rec["title"] === "string" ? scrubPreviewText(rec["title"], 160) : undefined;
    const body =
      typeof rec["body"] === "string"
        ? rec["body"]
        : typeof rec["text"] === "string"
          ? rec["text"]
          : typeof rec["content"] === "string"
            ? rec["content"]
            : "";
    return attachImpactCard(
      toolName,
      {
        irreversible: true,
        actionType: "public_post",
        targets,
        summary: `Irreversible public post via ${toolName}${targets.length ? ` -> ${targets.join(", ")}` : ""}`,
        blastRadius: "external_recipients",
        previewPayload: scrubPreviewValue({
          ...(title ? { title } : {}),
          ...(body ? { bodyPreview: body.slice(0, 300) } : {}),
          targets,
        }) as Record<string, unknown>,
      },
      {
        snapshotAvailable: false,
        snapshotBadge: IRREVERSIBLE_BADGE,
        byteDelta: body ? Buffer.byteLength(body, "utf8") : null,
        egressClass: "external_recipients",
      },
    );
  }

  // 5. Outbound sends (email, SMS, chat, webhook, phone send/ping)
  if (
    OUTBOUND_SEND_TOOL_RE.test(matchName) ||
    (toolName === "phone" && (action === "send_text" || action === "send_link" || action === "send_file"))
  ) {
    const targets = extractStringList(rec, [
      "to",
      "cc",
      "bcc",
      "recipient",
      "recipients",
      "email",
      "channel",
      "chat_id",
      "phone",
      "number",
      "url",
      "webhook",
      "path",
    ]);
    const subject =
      typeof rec["subject"] === "string" ? scrubPreviewText(rec["subject"], 160) : undefined;
    const body =
      typeof rec["body"] === "string"
        ? rec["body"]
        : typeof rec["text"] === "string"
          ? rec["text"]
          : typeof rec["message"] === "string"
            ? rec["message"]
            : "";
    return attachImpactCard(
      toolName,
      {
        irreversible: true,
        actionType: "outbound_send",
        targets,
        summary: `Irreversible outbound send via ${toolName}${targets.length ? ` to ${targets.join(", ")}` : ""}`,
        blastRadius: "external_recipients",
        previewPayload: scrubPreviewValue({
          ...(subject ? { subject } : {}),
          recipientCount: targets.length,
          targets,
          ...(body ? { bodyPreview: body.slice(0, 300) } : {}),
        }) as Record<string, unknown>,
      },
      {
        snapshotAvailable: false,
        snapshotBadge: IRREVERSIBLE_BADGE,
        byteDelta: body ? Buffer.byteLength(body, "utf8") : null,
        egressClass: "external_recipients",
      },
    );
  }

  // 6. Deletes (tidy_storage, forget, delete_*, remove_*, etc.)
  if (
    toolName === "tidy_storage" ||
    toolName === "forget" ||
    DELETE_TOOL_RE.test(matchName)
  ) {
    const targets = extractStringList(rec, ["path", "id", "target", "file", "table", "bucket", "resource"]);
    const blastRadius: ActionBlastRadius =
      toolName === "tidy_storage"
        ? "workspace"
        : targets.some((t) => t.endsWith("/") || t.includes("*"))
          ? "directory"
          : "single_item";
    const resolvedTargets =
      targets.length > 0
        ? targets
        : toolName === "tidy_storage"
          ? ["unused downloaded models / voice designer"]
          : [];
    return attachImpactCard(
      toolName,
      {
        irreversible: true,
        actionType: "delete",
        targets: resolvedTargets,
        summary: `Irreversible delete via ${toolName}${targets.length ? `: ${targets.join(", ")}` : ""}`,
        blastRadius,
        previewPayload: scrubPreviewValue({
          targets,
          ...(action ? { action } : {}),
          snapshotBacked: false,
        }) as Record<string, unknown>,
      },
      {
        snapshotAvailable: false,
        snapshotBadge: IRREVERSIBLE_BADGE,
        egressClass: "local_only",
        allowDeclassificationBinding: false,
      },
    );
  }

  // 7. Fallback for MCP / remote / windows / other tools
  const targets = extractStringList(rec, ["path", "url", "target", "machine", "window", "id"]);
  if (toolName.startsWith("mcp:")) {
    const scrubbedRec = scrubPreviewValue(rec) as Record<string, unknown>;
    return attachImpactCard(
      toolName,
      {
        irreversible: false,
        actionType: "mcp_action",
        targets,
        summary: `MCP tool ${toolName}${targets.length ? ` (${targets.join(", ")})` : ""}`,
        blastRadius: "external_recipients",
        previewPayload: scrubbedRec,
      },
      {
        snapshotAvailable: false,
        snapshotBadge: UNDO_UNAVAILABLE_BADGE,
        byteDelta: Buffer.byteLength(JSON.stringify(scrubbedRec), "utf8"),
        egressClass: "external_recipients",
      },
    );
  }
  if (toolName === "remote") {
    return attachImpactCard(
      toolName,
      {
        irreversible: false,
        actionType: "remote_action",
        targets,
        summary: `Remote action (${action || "call"})${targets.length ? `: ${targets.join(", ")}` : ""}`,
        blastRadius: "external_recipients",
        previewPayload: scrubPreviewValue(rec) as Record<string, unknown>,
      },
      {
        snapshotAvailable: false,
        snapshotBadge: UNDO_UNAVAILABLE_BADGE,
        egressClass: "remote_fleet",
      },
    );
  }
  const hasUrlTarget = targets.some((t) => /^https?:\/\//i.test(t));
  return attachImpactCard(
    toolName,
    {
      irreversible: false,
      actionType: "other",
      targets,
      summary: scrubPreviewText(verdict.summary?.title || verdict.reason || toolName, 180),
      blastRadius: hasUrlTarget ? "external_recipients" : "single_item",
      previewPayload: scrubPreviewValue(rec) as Record<string, unknown>,
    },
    {
      egressClass: hasUrlTarget ? "external_network" : "local_only",
    },
  );
}

/**
 * Enriches an `ActionPreview` with Phase `v8.3` advisory `< 800 ms` `WebDreamer`/`WMA`
 * pre-action consequence lookahead strictly for irreversible external web/GUI/MCP actions
 * (bypassing local code/FS mutations where deterministic CoW sandboxes remain the sole verifier).
 */
export function attachAdvisoryLookaheadToPreview(
  toolName: string,
  preview: ActionPreview,
  options: ActionPreviewLookaheadOptions = {},
): { readonly preview: ActionPreview; readonly lookahead: WebDreamerLookaheadResult } {
  const engine = options.engine ?? getSharedWebDreamerLookaheadEngine();
  const lookahead = engine.simulateActionSync({
    toolName,
    actionType: preview.actionType,
    irreversible: preview.irreversible,
    egressClass: preview.impactCard?.egressClass,
    userIntent: options.userIntent,
    target: preview.impactCard?.exactTarget ?? preview.targets[0],
    expectedTarget: options.expectedTarget,
    a11yLabel: options.a11yLabel,
    a11yRole: options.a11yRole,
    pageOrigin: options.pageOrigin,
    a11yContext: options.a11yContext,
    payload: preview.previewPayload,
  });
  const card: ActionPreviewLookaheadCard = {
    predictionId: lookahead.predictionId,
    ran: lookahead.ran,
    bypassed: lookahead.bypassed,
    bypassReason: lookahead.bypassReason,
    riskLevel: lookahead.riskLevel,
    hazardProbability: lookahead.hazardProbability,
    recommendation: lookahead.recommendation,
    pruningApplied: lookahead.pruningApplied,
    pruningAutoDisabled: lookahead.pruningAutoDisabled,
    calibrationConfidence: lookahead.calibrationConfidence,
    rollingBrierScore: lookahead.rollingBrierScore,
    predictedStateDelta: lookahead.predictedStateDelta,
    predictedConsequences: lookahead.predictedConsequences,
    elapsedMs: lookahead.elapsedMs,
  };
  return {
    lookahead,
    preview: {
      ...preview,
      ...(preview.impactCard
        ? {
            impactCard: {
              ...preview.impactCard,
              advisoryLookahead: card,
            },
          }
        : {}),
    },
  };
}
