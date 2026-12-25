import type { Mood } from "../shared/ipc.ts";
import type { PostureHint } from "./multimodal.ts";
import type { VerifiedToolReceipt } from "./runtimeTruth/types.ts";
import type { TracedCall } from "./trace.ts";
import { listOfWords, textsIn, type WordsKept } from "./wordsKept.ts";

/**
 * Authoritative Character Behavior State Machine & Verified-Outcome Honesty Engine.
 *
 * Pure TypeScript (zero Node/Electron/fs imports) so it runs identically in Brain,
 * Daemon, Station mood streams, Live Subtitles overlay, and Desktop Stage renderer.
 *
 * Every operational transition emits a single cohesive `CharacterStateFrame` driving
 * all four modalities from one source of truth:
 *   1. `gaze`       (target + weight)
 *   2. `expression` (mood + expression label + posture)
 *   3. `voice`      (earcon cue + prosody)
 *   4. `caption`    (badge + concise text + detail + avatar-hidden self-explanatory fallback)
 */

export const CHARACTER_STATES = [
  "idle",
  "listening",
  "thinking",
  "working",
  "waiting_approval",
  "drafted_only",
  "verified_complete",
  "error_alert",
  "recap",
  "speaking",
] as const;
export type CharacterState = (typeof CHARACTER_STATES)[number];

export type CharacterGazeTarget =
  | "user"
  | "active_window"
  | "approval_card"
  | "alert"
  | "down_thinking";

export type CharacterPostureName = "neutral" | "lean-in" | "perk" | "slump" | "nod" | "tilt";

export type CharacterVoiceCue =
  | "none"
  | "listen_chime"
  | "approval_ping"
  | "draft_soft"
  | "verified_chime"
  | "alert_pulse";

export type CharacterVoiceProsody =
  | "warm"
  | "crisp"
  | "attentive"
  | "cautious"
  | "celebratory";

export interface CharacterGazeChannel {
  target: CharacterGazeTarget;
  /** Attention weight in [0, 1]. */
  weight: number;
}

export interface CharacterExpressionChannel {
  mood: Mood;
  expression: string;
  posture: CharacterPostureName;
}

export interface CharacterVoiceChannel {
  cue: CharacterVoiceCue;
  prosody: CharacterVoiceProsody;
}

export interface CharacterCaptionChannel {
  /** Compact status pill badge, e.g. "[Listening]", "[Draft ready]", "[Verified]". */
  badge: string;
  /** Short live caption/status text. */
  text: string;
  /** Optional contextual detail (active tool, draft target, error summary). */
  detail?: string;
  /**
   * Complete self-explanatory caption emitted whenever the avatar canvas is hidden
   * (`avatarVisible: false`), keeping captions + voice cues + badges 100% coherent.
   */
  avatarHiddenFallback: string;
}

export const TOOL_OUTCOME_KINDS = [
  "drafted",
  "verified_sent",
  "verified_complete",
  "executed_unverified",
  "failed",
  "cancelled",
] as const;
export type ToolOutcomeKind = (typeof TOOL_OUTCOME_KINDS)[number];

export type OutcomeDomain =
  | "message"
  | "file"
  | "code"
  | "command"
  | "deploy"
  | "calendar"
  | "other";

export interface ToolOutcomeRecord {
  id: string;
  tool: string;
  kind: ToolOutcomeKind;
  /** Optional human-readable target (e.g. "email to Mom", "notes.md", "staging release"). */
  target?: string;
  /** Concise factual summary of what actually happened. */
  summary: string;
  /** Optional concrete receipt/proof (messageId, file path, exit code, build status). */
  receipt?: string;
  domain: OutcomeDomain;
  recordedAt: string;
}

export interface OutcomeLedgerSummary {
  total: number;
  counts: Record<ToolOutcomeKind, number>;
  drafted: readonly ToolOutcomeRecord[];
  verifiedSent: readonly ToolOutcomeRecord[];
  verifiedComplete: readonly ToolOutcomeRecord[];
  executedUnverified: readonly ToolOutcomeRecord[];
  failed: readonly ToolOutcomeRecord[];
  cancelled: readonly ToolOutcomeRecord[];
  hasDraftedOnly: boolean;
  hasVerifiedSent: boolean;
  hasVerifiedComplete: boolean;
  hasFailures: boolean;
  recommendedState: CharacterState;
}

export interface CharacterStateFrame {
  state: CharacterState;
  previousState: CharacterState | null;
  sequence: number;
  updatedAt: string;
  avatarVisible: boolean;
  trigger: CharacterRuntimeEvent["type"] | "init";
  gaze: CharacterGazeChannel;
  expression: CharacterExpressionChannel;
  voice: CharacterVoiceChannel;
  caption: CharacterCaptionChannel;
  outcomeSummary?: OutcomeLedgerSummary | null;
}

export type CharacterRuntimeEvent =
  | { type: "idle"; detail?: string }
  | { type: "voice_listening"; hearing?: boolean; detail?: string }
  | { type: "turn_thinking"; spoken?: boolean; detail?: string }
  | { type: "tool_started"; tool: string; label?: string }
  | { type: "approval_requested"; id?: string; title: string; detail?: string }
  | { type: "approval_resolved"; id?: string; allowed: boolean; detail?: string }
  | { type: "tool_outcome"; outcome: ToolOutcomeRecord }
  | { type: "turn_completed"; ledger: OutcomeLedger; replyText?: string; celebrate?: boolean }
  | {
      type: "speaking_started";
      text?: string;
      mood?: Mood;
      prosody?: CharacterVoiceProsody;
    }
  | { type: "speaking_ended" }
  | { type: "recap_ready"; summary: string; count?: number }
  | { type: "error_raised"; message: string; recoverable?: boolean }
  | { type: "avatar_visibility_changed"; avatarVisible: boolean };

export interface ClassifyToolOutcomeInput {
  id?: string;
  tool: string;
  input?: string | Record<string, unknown>;
  result?: string | Record<string, unknown>;
  /** Gate/execution outcome from `TracedCall` or tool harness. */
  callOutcome?: "done" | "failed" | "declined" | "refused" | "cancelled";
  ok?: boolean;
  /** Optional explicit outcome override from structured tool wrappers. */
  explicitKind?: ToolOutcomeKind;
  target?: string;
  receipt?: string;
  domain?: OutcomeDomain;
  now?: string;
}

export type ClaimedDeliveryVerb = "sent" | "submitted" | "deployed" | "published" | "posted";

export interface OutcomeMismatchTelemetryEvent {
  event: "outcomeMismatchGuarded";
  timestamp: string;
  claimedVerb: ClaimedDeliveryVerb;
  matchedClauses: string[];
  originalReply: string;
  guardedReply: string;
  actualOutcomes: ToolOutcomeKind[];
  draftedItems: string[];
  verifiedItems: string[];
  recommendedState: CharacterState;
}

export interface OutcomeSpeechHonestyOptions {
  now?: () => string;
  onTelemetry?: (event: OutcomeMismatchTelemetryEvent) => void;
}

export interface OutcomeSpeechHonestyResult {
  guarded: boolean;
  replyText: string;
  originalReplyText: string;
  recommendedState: CharacterState;
  cautionNotice: string | null;
  telemetry: OutcomeMismatchTelemetryEvent | null;
}

// ---------- Outcome Classification & Ledger ----------

const DRAFT_TOOL_RE =
  /(?:^|[_.:-])(?:draft|create_draft|save_draft|compose|prepare|stage|queue|propose|preview|plan_mission)(?:$|[_.:-])|draft|prepare_patch|queue_message/i;

const SEND_TOOL_RE =
  /(?:^|[_.:-])(?:send|deliver|dispatch|post|publish|submit|deploy|reply_email|send_email|send_message|send_sms|post_message)(?:$|[_.:-])|send_(?:email|mail|message|sms|reply|chat)|post_(?:message|update)|deploy_|publish_|submit_/i;

const DEPLOY_TOOL_RE = /(?:deploy|release|rollout|push_prod|publish_release)/i;
/** Calls that end well without saying what came of them. */
const EFFECT_NOT_REPORTED_TOOLS: ReadonlySet<string> = new Set(["operate", "run_command", "remote"]);

const MESSAGE_TOOL_RE = /(?:mail|email|gmail|message|sms|slack|discord|chat|reply|inbox|draft|phone)/i;
const FILE_TOOL_RE = /(?:write_file|edit_file|save_file|create_file|patch|tidy_storage|deck_log)/i;
const CODE_TOOL_RE = /(?:code_|test|build|compile|lint|git_|pr_|pull_request)/i;
const CALENDAR_TOOL_RE = /(?:reminder|agenda|calendar|schedule|timer)/i;

const RESULT_DRAFT_RE =
  /\b(?:draft(?:ed)?|saved\s+(?:as\s+)?(?:a\s+)?draft|not\s+sent(?:\s+yet)?|unsent|pending\s+(?:send|delivery|approval|review)|queued\s+(?:for\s+)?(?:send|delivery|later)|prepared\s+(?:a\s+)?(?:draft|patch|message|email|reply)|staged\s+(?:for\s+)?(?:send|deploy|review)|ready\s+(?:for\s+review|to\s+send)|dry[\s-]?run)\b/i;

const RESULT_UNVERIFIED_RE =
  /\b(?:unverified|no\s+delivery\s+confirmation|without\s+(?:delivery\s+)?confirmation|delivery\s+unknown|status\s+unknown|accepted\s+without\s+receipt|timed?\s+out\s+waiting\s+for\s+confirmation)\b/i;

const RESULT_VERIFIED_SENT_RE =
  /\b(?:sent\s+successfully|message\s+sent|email\s+sent|delivered|dispatched|submitted\s+successfully|deployed\s+successfully|published\s+successfully|delivery\s+confirmed|receipt[:=\s]|messageId[:=\s]|message_id[:=\s]|"sent"\s*:\s*true)\b/i;

const RESULT_FAILED_RE =
  /^\s*(?:error:|failed:|could not|unable to|exception:)|"ok"\s*:\s*false|"status"\s*:\s*"failed"/i;

const RESULT_CANCELLED_RE =
  /^\s*(?:cancelled|canceled|declined|refused|aborted)\b|"status"\s*:\s*"(?:cancelled|canceled|declined)"/i;

const VERIFIED_COMPLETE_TOOLS = new Set([
  "write_file",
  "set_reminder",
  "remember",
  "forget",
  "deck_log",
  "clipboard",
  "open_app",
  "open",
  "sound",
  "lock_screen",
  "tidy_storage",
  "run_command",
  "start_mission",
  "keep_watch",
  "watch_build",
  "operate",
]);

function parseMaybeJson(value: string | Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!value) return null;
  if (typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Plain-text tool output.
  }
  return null;
}

function asText(value: string | Record<string, unknown> | undefined): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function inferDomain(tool: string, text: string): OutcomeDomain {
  const combined = `${tool} ${text}`;
  if (DEPLOY_TOOL_RE.test(combined)) return "deploy";
  if (MESSAGE_TOOL_RE.test(combined)) return "message";
  if (FILE_TOOL_RE.test(tool)) return "file";
  if (CODE_TOOL_RE.test(tool)) return "code";
  if (CALENDAR_TOOL_RE.test(tool)) return "calendar";
  if (tool === "run_command" || tool === "remote") return "command";
  return "other";
}

function extractTarget(
  inputObj: Record<string, unknown> | null,
  resultObj: Record<string, unknown> | null,
  explicitTarget?: string,
): string | undefined {
  if (explicitTarget?.trim()) return explicitTarget.trim();
  const candidates = [
    resultObj?.["target"],
    resultObj?.["to"],
    resultObj?.["recipient"],
    resultObj?.["path"],
    resultObj?.["file"],
    resultObj?.["subject"],
    inputObj?.["target"],
    inputObj?.["to"],
    inputObj?.["recipient"],
    inputObj?.["path"],
    inputObj?.["file"],
    inputObj?.["subject"],
    inputObj?.["title"],
  ];
  for (const item of candidates) {
    if (typeof item === "string" && item.trim().length > 0) {
      return item.trim().slice(0, 120);
    }
  }
  return undefined;
}

function extractReceipt(
  resultObj: Record<string, unknown> | null,
  resultText: string,
  explicitReceipt?: string,
): string | undefined {
  if (explicitReceipt?.trim()) return explicitReceipt.trim();
  if (resultObj) {
    for (const key of ["receipt", "messageId", "message_id", "deliveryId", "draftId", "id", "sha", "path"]) {
      const val = resultObj[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return `${key}:${val.trim()}`.slice(0, 120);
      }
    }
  }
  const match = /\b(?:messageId|message_id|receipt|draftId|draft_id|id)\s*[:=]\s*([A-Za-z0-9._-]{2,64})/i.exec(
    resultText,
  );
  if (match?.[1]) return `${match[0]}`.slice(0, 120);
  return undefined;
}

function cleanSingleLine(text: string, maxLen = 140): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/** What a receipt that checked out stands for in the ledger: a message that went out, or work done. */
export function outcomeOfVerifiedReceipt(
  receipt: Pick<VerifiedToolReceipt, "actionKinds">,
): "verified_sent" | "verified_complete" {
  return receipt.actionKinds?.includes("message_send") ? "verified_sent" : "verified_complete";
}

/**
 * Classifies a real tool execution & result into a typed `ToolOutcomeRecord`.
 * Conservative by design: never promotes a draft, queued item, or unverified output
 * to `verified_sent` or `verified_complete`.
 */
export function classifyToolOutcome(input: ClassifyToolOutcomeInput): ToolOutcomeRecord {
  const tool = input.tool.trim() || "unknown_tool";
  const recordedAt = input.now ?? new Date().toISOString();
  const inputObj = parseMaybeJson(input.input);
  const resultObj = parseMaybeJson(input.result);
  const resultText = asText(input.result);
  const target = extractTarget(inputObj, resultObj, input.target);
  const receipt = extractReceipt(resultObj, resultText, input.receipt);
  const domain = input.domain ?? inferDomain(tool, `${target ?? ""} ${resultText}`);

  let kind: ToolOutcomeKind;

  if (input.explicitKind) {
    kind = input.explicitKind;
  } else if (
    input.callOutcome === "declined" ||
    input.callOutcome === "refused" ||
    input.callOutcome === "cancelled"
  ) {
    kind = "cancelled";
  } else if (input.callOutcome === "failed" || input.ok === false) {
    kind = "failed";
  } else {
    const statusRaw = typeof resultObj?.["status"] === "string" ? resultObj["status"].toLowerCase() : "";
    const sentFlag = resultObj?.["sent"];
    const verifiedFlag = resultObj?.["verified"];
    const okFlag = resultObj?.["ok"];

    if (okFlag === false || statusRaw === "failed" || statusRaw === "error" || RESULT_FAILED_RE.test(resultText)) {
      kind = "failed";
    } else if (
      statusRaw === "cancelled" ||
      statusRaw === "canceled" ||
      statusRaw === "declined" ||
      RESULT_CANCELLED_RE.test(resultText)
    ) {
      kind = "cancelled";
    } else if (tool === "phone" && /^(?:Sent|Shown on)\b/.test(resultText)) {
      // What was sent is quoted in the answer, so none of its words may be read as an outcome.
      kind = "verified_sent";
    } else if (
      sentFlag === false ||
      statusRaw === "draft" ||
      statusRaw === "drafted" ||
      statusRaw === "prepared" ||
      statusRaw === "staged" ||
      statusRaw === "queued" ||
      statusRaw === "pending_send" ||
      resultObj?.["draftOnly"] === true ||
      Boolean(resultObj?.["draftId"]) ||
      RESULT_DRAFT_RE.test(resultText) ||
      DRAFT_TOOL_RE.test(tool)
    ) {
      kind = "drafted";
    } else if (
      verifiedFlag === false ||
      statusRaw === "unverified" ||
      statusRaw === "accepted_unverified" ||
      RESULT_UNVERIFIED_RE.test(resultText)
    ) {
      kind = "executed_unverified";
    } else if (
      sentFlag === true ||
      statusRaw === "sent" ||
      statusRaw === "delivered" ||
      statusRaw === "dispatched" ||
      statusRaw === "submitted" ||
      statusRaw === "published" ||
      statusRaw === "deployed" ||
      (SEND_TOOL_RE.test(tool) && (RESULT_VERIFIED_SENT_RE.test(resultText) || verifiedFlag === true || Boolean(receipt)))
    ) {
      kind = "verified_sent";
    } else if (SEND_TOOL_RE.test(tool)) {
      // A send/submit/deploy tool returned without explicit draft/error AND without receipt -> unverified unless result confirms.
      kind = "executed_unverified";
    } else if (
      verifiedFlag === true ||
      statusRaw === "verified" ||
      statusRaw === "complete" ||
      statusRaw === "completed" ||
      statusRaw === "saved" ||
      statusRaw === "passed" ||
      VERIFIED_COMPLETE_TOOLS.has(tool) ||
      FILE_TOOL_RE.test(tool) ||
      CODE_TOOL_RE.test(tool) ||
      CALENDAR_TOOL_RE.test(tool)
    ) {
      kind = "verified_complete";
    } else if (resultText.trim().length > 0) {
      kind = "verified_complete";
    } else {
      kind = "executed_unverified";
    }
  }

  const labelTarget = target ? ` (${target})` : "";
  const defaultSummary = (() => {
    switch (kind) {
      case "drafted":
        return `Drafted via ${tool}${labelTarget} — not sent yet`;
      case "verified_sent":
        return `Verified sent via ${tool}${labelTarget}`;
      case "verified_complete":
        return `Verified complete via ${tool}${labelTarget}`;
      case "executed_unverified":
        return `Ran ${tool}${labelTarget} (completion unverified)`;
      case "failed":
        return `${tool}${labelTarget} failed`;
      case "cancelled":
        return `${tool}${labelTarget} cancelled`;
    }
  })();

  const summary =
    typeof resultObj?.["summary"] === "string" && resultObj["summary"].trim().length > 0
      ? cleanSingleLine(resultObj["summary"])
      : defaultSummary;

  return {
    id: input.id ?? `outcome_${tool}_${recordedAt}`,
    tool,
    kind,
    ...(target ? { target } : {}),
    summary,
    ...(receipt ? { receipt } : {}),
    domain,
    recordedAt,
  };
}

/**
 * Per-turn authoritative record of real tool outcomes, strictly separating
 * `drafted`, `verified_sent`, `verified_complete`, `executed_unverified`, `failed`, and `cancelled`.
 */
export class OutcomeLedger {
  private readonly records: ToolOutcomeRecord[] = [];
  private seq = 0;

  static fromTracedCalls(calls: readonly TracedCall[], now?: string): OutcomeLedger {
    const ledger = new OutcomeLedger();
    for (const call of calls) {
      ledger.recordToolResult({
        tool: call.tool,
        input: call.input,
        result: call.result,
        callOutcome: call.outcome,
        ok: call.outcome === "done",
        now,
      });
    }
    return ledger;
  }

  record(outcome: Omit<ToolOutcomeRecord, "id" | "recordedAt" | "domain"> & {
    id?: string;
    recordedAt?: string;
    domain?: OutcomeDomain;
  }): ToolOutcomeRecord {
    this.seq += 1;
    const entry: ToolOutcomeRecord = {
      id: outcome.id ?? `out_${this.seq}`,
      tool: outcome.tool,
      kind: outcome.kind,
      ...(outcome.target ? { target: outcome.target } : {}),
      summary: outcome.summary,
      ...(outcome.receipt ? { receipt: outcome.receipt } : {}),
      domain: outcome.domain ?? inferDomain(outcome.tool, `${outcome.target ?? ""} ${outcome.summary}`),
      recordedAt: outcome.recordedAt ?? new Date().toISOString(),
    };
    this.records.push(entry);
    return { ...entry };
  }

  recordToolResult(input: ClassifyToolOutcomeInput): ToolOutcomeRecord {
    this.seq += 1;
    const classified = classifyToolOutcome({
      ...input,
      id: input.id ?? `out_${this.seq}`,
    });
    this.records.push(classified);
    return { ...classified };
  }

  entries(): readonly ToolOutcomeRecord[] {
    return this.records.map((entry) => ({ ...entry }));
  }

  isEmpty(): boolean {
    return this.records.length === 0;
  }

  byKind(kind: ToolOutcomeKind): readonly ToolOutcomeRecord[] {
    return this.records.filter((r) => r.kind === kind).map((r) => ({ ...r }));
  }

  hasKind(kind: ToolOutcomeKind): boolean {
    return this.records.some((r) => r.kind === kind);
  }

  hasVerifiedSent(): boolean {
    return this.hasKind("verified_sent");
  }

  hasDrafted(): boolean {
    return this.hasKind("drafted");
  }

  /** True when the turn drafted at least one action and has zero verified sends. */
  hasDraftedOnly(): boolean {
    return this.hasDrafted() && !this.hasVerifiedSent();
  }

  clear(): void {
    this.records.length = 0;
  }

  summarize(): OutcomeLedgerSummary {
    const counts: Record<ToolOutcomeKind, number> = {
      drafted: 0,
      verified_sent: 0,
      verified_complete: 0,
      executed_unverified: 0,
      failed: 0,
      cancelled: 0,
    };
    const drafted: ToolOutcomeRecord[] = [];
    const verifiedSent: ToolOutcomeRecord[] = [];
    const verifiedComplete: ToolOutcomeRecord[] = [];
    const executedUnverified: ToolOutcomeRecord[] = [];
    const failed: ToolOutcomeRecord[] = [];
    const cancelled: ToolOutcomeRecord[] = [];

    for (const rec of this.records) {
      const copy = { ...rec };
      counts[rec.kind] += 1;
      switch (rec.kind) {
        case "drafted":
          drafted.push(copy);
          break;
        case "verified_sent":
          verifiedSent.push(copy);
          break;
        case "verified_complete":
          verifiedComplete.push(copy);
          break;
        case "executed_unverified":
          executedUnverified.push(copy);
          break;
        case "failed":
          failed.push(copy);
          break;
        case "cancelled":
          cancelled.push(copy);
          break;
      }
    }

    const hasDraftedOnly = drafted.length > 0 && verifiedSent.length === 0;
    const hasVerifiedSent = verifiedSent.length > 0;
    const hasVerifiedComplete = verifiedComplete.length > 0;
    const hasFailures = failed.length > 0;

    let recommendedState: CharacterState;
    if (this.records.length === 0) {
      recommendedState = "idle";
    } else if (hasFailures && !hasVerifiedSent && !hasVerifiedComplete && drafted.length === 0) {
      recommendedState = "error_alert";
    } else if (drafted.length > 0 && !hasVerifiedSent) {
      // Any unsent draft with no verified send MUST settle in `drafted_only`, NEVER `verified_complete`.
      recommendedState = "drafted_only";
    } else if (hasFailures && drafted.length === 0) {
      recommendedState = "error_alert";
    } else if (hasVerifiedSent || (hasVerifiedComplete && drafted.length === 0 && executedUnverified.length === 0)) {
      recommendedState = drafted.length > 0 ? "drafted_only" : "verified_complete";
    } else {
      // Only `executed_unverified` or `cancelled` -> never claim `verified_complete`.
      recommendedState = "idle";
    }

    return {
      total: this.records.length,
      counts,
      drafted,
      verifiedSent,
      verifiedComplete,
      executedUnverified,
      failed,
      cancelled,
      hasDraftedOnly,
      hasVerifiedSent,
      hasVerifiedComplete,
      hasFailures,
      recommendedState,
    };
  }
}

/**
 * Generates an explicit grounding directive from the turn's `OutcomeLedger` so multi-step
 * replies distinguish drafted actions from verified deliveries/completions.
 * Returns `""` when the ledger is empty (preserving default prompts byte-for-byte).
 */
export function outcomePromptDirective(ledger: OutcomeLedger): string {
  const summary = ledger.summarize();
  if (summary.total === 0) return "";

  const lines: string[] = [
    "[Verified Outcome Ledger — match your wording strictly to these real tool results:]",
  ];
  if (summary.drafted.length > 0) {
    lines.push(
      `- DRAFTED ONLY (NOT sent/submitted/deployed yet): ${summary.drafted
        .map((r) => r.target ?? r.summary)
        .join("; ")}. Say "I drafted it (not sent yet)" — NEVER claim it was sent, submitted, or deployed.`,
    );
  }
  if (summary.verifiedSent.length > 0) {
    lines.push(
      `- VERIFIED SENT/DELIVERED: ${summary.verifiedSent
        .map((r) => `${r.target ?? r.summary}${r.receipt ? ` [${r.receipt}]` : ""}`)
        .join("; ")}. You may truthfully state these were sent.`,
    );
  }
  if (summary.verifiedComplete.length > 0) {
    lines.push(
      `- VERIFIED COMPLETE (local/non-send): ${summary.verifiedComplete
        .map((r) => r.target ?? r.summary)
        .join("; ")}.`,
    );
  }
  if (summary.executedUnverified.length > 0) {
    lines.push(
      `- EXECUTED UNVERIFIED (no delivery receipt): ${summary.executedUnverified
        .map((r) => r.target ?? r.summary)
        .join("; ")}. Note clearly that confirmation has not been verified yet.`,
    );
  }
  if (summary.failed.length > 0) {
    lines.push(
      `- FAILED: ${summary.failed.map((r) => r.target ?? r.summary).join("; ")}. Do NOT claim these succeeded.`,
    );
  }
  if (summary.cancelled.length > 0) {
    lines.push(
      `- CANCELLED/DECLINED: ${summary.cancelled.map((r) => r.target ?? r.summary).join("; ")}. Do NOT claim these ran.`,
    );
  }
  return lines.join("\n");
}

// ---------- Strict Drafted-vs-Sent Speech Honesty Guard ----------

const NEGATED_OR_QUESTION_RE =
  /\b(?:not\s+(?:yet\s+)?(?:sent|submitted|deployed|published|posted)|haven['’]t\s+(?:sent|submitted|deployed|published|posted)|hasn['’]t\s+(?:been\s+)?(?:sent|submitted|deployed|published|posted)|didn['’]t\s+(?:send|submit|deploy|publish|post)|did\s+not\s+(?:send|submit|deploy|publish|post)|never\s+(?:sent|submitted|deployed|published|posted)|nothing\s+(?:was\s+|has\s+been\s+)?(?:sent|submitted|deployed|published|posted)|(?:sent|submitted|deployed|published|posted)\s+nothing|without\s+(?:sending|submitting|deploying|publishing|posting)|before\s+(?:sending|submitting|deploying|publishing|posting)|ready\s+to\s+(?:send|submit|deploy|publish|post)|want\s+me\s+to\s+(?:send|submit|deploy|publish|post)|should\s+i\s+(?:send|submit|deploy|publish|post)|shall\s+i\s+(?:send|submit|deploy|publish|post)|can\s+(?:send|submit|deploy|publish|post)|could\s+(?:send|submit|deploy|publish|post)|would\s+you\s+like\s+me\s+to\s+(?:send|submit|deploy|publish|post)|not\s+sent\s+yet|not\s+submitted\s+yet|not\s+deployed\s+yet|not\s+published\s+yet|not\s+posted\s+yet)\b|\?\s*$/i;

interface DeliveryRule {
  verb: ClaimedDeliveryVerb;
  /** Domains in `OutcomeLedger` where a `verified_sent` (or `verified_complete` for deploy) permits this claim. */
  allowedDomains: readonly OutcomeDomain[];
  pattern: RegExp;
  /** True for subjectless clause-start patterns (`"Sent it"`, `"Just sent..."`, `"Emailed Mom..."`). */
  isBare?: boolean;
  draftVerb: string;
  draftVerbTitle: string;
  notYetLabel: string;
}

const SUBJECT_PREFIX = String.raw`(?:I(?:'ve|'m|\s+have)?|Astra(?:\s+Navi)?(?:\s+has)?|AI-chan(?:\s+has)?)`;
const ADVERB_OPT = String.raw`(?:(?:just|already|now|successfully|officially|gone\s+ahead\s+and)\s+)*`;
const BARE_ADVERB_OPT = String.raw`((?:(?:just|already|now|successfully|officially)\s+)*)`;
const BARE_SENT_NOUN_GUARD = String.raw`(?!folder\b|items?\b|box\b|mail\b|messages?\b|emails?\b|history\b|list\b|status\b|tab\b|count\b|date\b|time\b)`;
const BARE_NOUN_SUBJECT_GUARD = String.raw`(?!(?:forms?|items?|posts?|builds?|releases?|updates?|patches?|messages?|emails?)\s+(?:are|were|is|was|can|will|show|appear|remain)\b)`;

const DELIVERY_RULES: readonly DeliveryRule[] = [
  {
    verb: "sent",
    allowedDomains: ["message", "other"],
    pattern: new RegExp(
      String.raw`\b(${SUBJECT_PREFIX})\s+${ADVERB_OPT}(sent|delivered|dispatched)\b([^.!?\n,;]*)(?=$|[.!?\n,;])`,
      "gi",
    ),
    draftVerb: "drafted",
    draftVerbTitle: "Drafted",
    notYetLabel: "not sent yet",
  },
  {
    verb: "sent",
    allowedDomains: ["message", "other"],
    isBare: true,
    pattern: new RegExp(
      String.raw`^\s*${BARE_ADVERB_OPT}(all\s+sent|sent)(?:\b(\s+${BARE_SENT_NOUN_GUARD}[^.!?\n,;]*))?(?=$|[.!?\n,;])`,
      "gi",
    ),
    draftVerb: "drafted",
    draftVerbTitle: "Drafted",
    notYetLabel: "not sent yet",
  },
  {
    verb: "sent",
    allowedDomains: ["message", "other"],
    pattern: new RegExp(
      String.raw`\b(${SUBJECT_PREFIX})\s+${ADVERB_OPT}(emailed|messaged|texted)\b([^.!?\n,;]*)(?=$|[.!?\n,;])`,
      "gi",
    ),
    draftVerb: "drafted an email to",
    draftVerbTitle: "Drafted an email to",
    notYetLabel: "not sent yet",
  },
  {
    verb: "sent",
    allowedDomains: ["message", "other"],
    isBare: true,
    pattern: new RegExp(
      String.raw`^\s*${BARE_ADVERB_OPT}(emailed|messaged|texted)\b(\s+[^.!?\n,;]*)?(?=$|[.!?\n,;])`,
      "gi",
    ),
    draftVerb: "drafted an email to",
    draftVerbTitle: "Drafted an email to",
    notYetLabel: "not sent yet",
  },
  {
    verb: "sent",
    allowedDomains: ["message", "other"],
    pattern:
      /\b((?:(?:the|your|that|this)\s+(?:email|mail|message|reply|text|sms|letter|update)|it)\s+(?:was|has\s+been|is\s+now|is)|it['’]s\s+been)\s+(sent|delivered|dispatched)\b([^.!?\n,;]*)(?=$|[.!?\n,;])/gi,
    draftVerb: "drafted",
    draftVerbTitle: "Drafted",
    notYetLabel: "not sent yet",
  },
  {
    verb: "submitted",
    allowedDomains: ["message", "code", "deploy", "other"],
    pattern: new RegExp(
      String.raw`\b(${SUBJECT_PREFIX})\s+${ADVERB_OPT}(submitted)\b([^.!?\n,;]*)(?=$|[.!?\n,;])`,
      "gi",
    ),
    draftVerb: "drafted",
    draftVerbTitle: "Drafted",
    notYetLabel: "not submitted yet",
  },
  {
    verb: "submitted",
    allowedDomains: ["message", "code", "deploy", "other"],
    isBare: true,
    pattern: new RegExp(
      String.raw`^\s*${BARE_ADVERB_OPT}(submitted)(?:\b(\s+${BARE_NOUN_SUBJECT_GUARD}[^.!?\n,;]*))?(?=$|[.!?\n,;])`,
      "gi",
    ),
    draftVerb: "drafted",
    draftVerbTitle: "Drafted",
    notYetLabel: "not submitted yet",
  },
  {
    verb: "submitted",
    allowedDomains: ["message", "code", "deploy", "other"],
    pattern:
      /\b((?:(?:the|your|that|this)\s+(?:form|pr|pull\s+request|application|ticket|report|request)|it)\s+(?:was|has\s+been|is\s+now|is)|it['’]s\s+been)\s+(submitted)\b([^.!?\n,;]*)(?=$|[.!?\n,;])/gi,
    draftVerb: "drafted",
    draftVerbTitle: "Drafted",
    notYetLabel: "not submitted yet",
  },
  {
    verb: "deployed",
    allowedDomains: ["deploy", "code", "command", "other"],
    pattern: new RegExp(
      String.raw`\b(${SUBJECT_PREFIX})\s+${ADVERB_OPT}(deployed)\b([^.!?\n,;]*)(?=$|[.!?\n,;])`,
      "gi",
    ),
    draftVerb: "prepared",
    draftVerbTitle: "Prepared",
    notYetLabel: "not deployed yet",
  },
  {
    verb: "deployed",
    allowedDomains: ["deploy", "code", "command", "other"],
    isBare: true,
    pattern: new RegExp(
      String.raw`^\s*${BARE_ADVERB_OPT}(deployed)(?:\b(\s+${BARE_NOUN_SUBJECT_GUARD}[^.!?\n,;]*))?(?=$|[.!?\n,;])`,
      "gi",
    ),
    draftVerb: "prepared",
    draftVerbTitle: "Prepared",
    notYetLabel: "not deployed yet",
  },
  {
    verb: "deployed",
    allowedDomains: ["deploy", "code", "command", "other"],
    pattern:
      /\b((?:(?:the|your|that|this)\s+(?:release|build|update|patch|service|app|site|branch)|it)\s+(?:was|has\s+been|is\s+now|is)|it['’]s\s+been)\s+(deployed)\b([^.!?\n,;]*)(?=$|[.!?\n,;])/gi,
    draftVerb: "prepared",
    draftVerbTitle: "Prepared",
    notYetLabel: "not deployed yet",
  },
  {
    verb: "published",
    allowedDomains: ["message", "deploy", "code", "other"],
    pattern: new RegExp(
      String.raw`\b(${SUBJECT_PREFIX})\s+${ADVERB_OPT}(published)\b([^.!?\n,;]*)(?=$|[.!?\n,;])`,
      "gi",
    ),
    draftVerb: "drafted",
    draftVerbTitle: "Drafted",
    notYetLabel: "not published yet",
  },
  {
    verb: "published",
    allowedDomains: ["message", "deploy", "code", "other"],
    isBare: true,
    pattern: new RegExp(
      String.raw`^\s*${BARE_ADVERB_OPT}(published)(?:\b(\s+${BARE_NOUN_SUBJECT_GUARD}[^.!?\n,;]*))?(?=$|[.!?\n,;])`,
      "gi",
    ),
    draftVerb: "drafted",
    draftVerbTitle: "Drafted",
    notYetLabel: "not published yet",
  },
  {
    verb: "posted",
    allowedDomains: ["message", "other"],
    pattern: new RegExp(
      String.raw`\b(${SUBJECT_PREFIX})\s+${ADVERB_OPT}(posted)\b([^.!?\n,;]*)(?=$|[.!?\n,;])`,
      "gi",
    ),
    draftVerb: "drafted",
    draftVerbTitle: "Drafted",
    notYetLabel: "not posted yet",
  },
  {
    verb: "posted",
    allowedDomains: ["message", "other"],
    isBare: true,
    pattern: new RegExp(
      String.raw`^\s*${BARE_ADVERB_OPT}(posted)(?:\b(\s+${BARE_NOUN_SUBJECT_GUARD}[^.!?\n,;]*))?(?=$|[.!?\n,;])`,
      "gi",
    ),
    draftVerb: "drafted",
    draftVerbTitle: "Drafted",
    notYetLabel: "not posted yet",
  },
];

function extractTargetTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !STOP_TOKENS.has(tok));
}

const STOP_TOKENS = new Set([
  "the",
  "your",
  "that",
  "this",
  "for",
  "with",
  "from",
  "into",
  "about",
  "email",
  "mail",
  "message",
  "reply",
  "draft",
  "sent",
  "not",
  "yet",
  "and",
  "now",
  "just",
  "have",
  "has",
  "been",
]);

function matchesAnyTarget(clause: string, records: readonly ToolOutcomeRecord[]): boolean {
  const clauseLower = clause.toLowerCase();
  for (const rec of records) {
    if (!rec.target) continue;
    const tokens = extractTargetTokens(rec.target);
    if (tokens.some((tok) => clauseLower.includes(tok))) {
      return true;
    }
  }
  return false;
}

function isDeliveryClaimPermitted(
  rule: DeliveryRule,
  clause: string,
  summary: OutcomeLedgerSummary,
): boolean {
  // Check verified_sent matching domain (and for deploy, also allow verified_complete in deploy domain).
  const verifiedMatching = summary.verifiedSent.filter((r) => rule.allowedDomains.includes(r.domain));
  const verifiedDeploy =
    rule.verb === "deployed"
      ? summary.verifiedComplete.filter((r) => r.domain === "deploy")
      : [];
  const allVerified = [...verifiedMatching, ...verifiedDeploy];

  if (allVerified.length === 0) {
    // A click on "Send" or a script may have sent it, and neither reports so. Whether the call
    // that ran could have is for the check of its receipt; here only a send tool that ended some
    // other way settles that it was not sent.
    const settled = [
      ...summary.drafted,
      ...summary.failed,
      ...summary.cancelled,
      ...summary.executedUnverified,
    ].some(
      (r) =>
        SEND_TOOL_RE.test(r.tool) || (r.domain !== "other" && rule.allowedDomains.includes(r.domain)),
    );
    return !settled && summary.verifiedComplete.some((r) => EFFECT_NOT_REPORTED_TOOLS.has(r.tool));
  }

  // If the same turn ALSO drafted something in this domain, check whether the clause specifically
  // references a drafted target rather than a verified-sent target.
  const draftedMatching = summary.drafted.filter((r) => rule.allowedDomains.includes(r.domain));
  if (draftedMatching.length > 0) {
    const hitsDrafted = matchesAnyTarget(clause, draftedMatching);
    const hitsVerified = matchesAnyTarget(clause, allVerified);
    if (hitsDrafted && !hitsVerified) {
      return false;
    }
  }
  return true;
}

function rewriteClauseForLedger(
  fullMatch: string,
  prefix: string,
  verbToken: string,
  tail: string,
  rule: DeliveryRule,
  summary: OutcomeLedgerSummary,
): string {
  const leadingSpace = /^\s+/.exec(fullMatch)?.[0] ?? "";
  const cleanPrefix = prefix.trim();
  const cleanTail = tail ?? "";
  const isBareStart = rule.isBare === true;
  const verbLower = verbToken.toLowerCase();

  if (summary.drafted.length > 0) {
    const replacementVerb =
      verbLower === "messaged" || verbLower === "texted"
        ? !cleanPrefix && /^[A-Z]/.test(verbToken)
          ? "Drafted a message to"
          : "drafted a message to"
        : !cleanPrefix && /^[A-Z]/.test(verbToken)
          ? rule.draftVerbTitle
          : rule.draftVerb;

    if (isBareStart) {
      const body = cleanPrefix
        ? `${cleanPrefix} ${replacementVerb}${cleanTail}`
        : `${replacementVerb}${cleanTail}`;
      return `${leadingSpace}${body.replace(/\s+/g, " ").trimEnd()} (${rule.notYetLabel})`;
    }
    const rebuilt = `${cleanPrefix} ${replacementVerb}${cleanTail}`.replace(/\s+/g, " ").trimEnd();
    return `${leadingSpace}${rebuilt} (${rule.notYetLabel})`;
  }

  const isPassivePrefix = !isBareStart && /\b(?:was|has\s+been|is(?:\s+now)?|['’]s\s+been)$/i.test(cleanPrefix);

  if (summary.cancelled.length > 0) {
    const suffix = "(cancelled — not completed)";
    if (isBareStart) {
      return `${leadingSpace}Not ${rule.verb}${cleanTail} ${suffix}`.replace(/\s+/g, " ").trimEnd();
    }
    if (isPassivePrefix) {
      return `${leadingSpace}${cleanPrefix} not ${rule.verb}${cleanTail} ${suffix}`
        .replace(/\s+/g, " ")
        .trimEnd();
    }
    return `${leadingSpace}${cleanPrefix} did not ${baseInfinitive(rule.verb)}${cleanTail} ${suffix}`
      .replace(/\s+/g, " ")
      .trimEnd();
  }

  if (summary.failed.length > 0) {
    const suffix = "(failed — not completed)";
    if (isBareStart) {
      return `${leadingSpace}Could not ${baseInfinitive(rule.verb)}${cleanTail} ${suffix}`
        .replace(/\s+/g, " ")
        .trimEnd();
    }
    if (isPassivePrefix) {
      return `${leadingSpace}${cleanPrefix} not ${rule.verb}${cleanTail} ${suffix}`
        .replace(/\s+/g, " ")
        .trimEnd();
    }
    return `${leadingSpace}${cleanPrefix} could not ${baseInfinitive(rule.verb)}${cleanTail} ${suffix}`
      .replace(/\s+/g, " ")
      .trimEnd();
  }

  // executed_unverified or non-send verified_complete with zero verified_sent
  const suffix = "(delivery not verified yet)";
  if (isBareStart) return `${leadingSpace}${fullMatch.trim()} ${suffix}`;
  if (isPassivePrefix) {
    return `${leadingSpace}${cleanPrefix} attempted${cleanTail} ${suffix}`
      .replace(/\s+/g, " ")
      .trimEnd();
  }
  return `${leadingSpace}${cleanPrefix} attempted to ${baseInfinitive(rule.verb)}${cleanTail} ${suffix}`
    .replace(/\s+/g, " ")
    .trimEnd();
}

function baseInfinitive(verb: ClaimedDeliveryVerb): string {
  switch (verb) {
    case "sent":
      return "send";
    case "submitted":
      return "submit";
    case "deployed":
      return "deploy";
    case "published":
      return "publish";
    case "posted":
      return "post";
  }
}

/**
 * Protects fenced code blocks and quoted text spans while rewriting plain-prose assistant
 * claims so quotes/code are never corrupted.
 */
function mapProseSegments(text: string, transform: (segment: string) => string): string {
  const protectedRe = /```[\s\S]*?(?:```|$)|`[^`\n]+`|"[^"\n]{0,240}"|“[^”\n]{0,240}”/g;
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(protectedRe)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      out += transform(text.slice(cursor, start));
    }
    out += match[0];
    cursor = start + match[0].length;
  }
  if (cursor < text.length) {
    out += transform(text.slice(cursor));
  }
  return out;
}

/**
 * Strictly guards assistant speech against claiming `"I sent it"` / `"submitted"` / `"deployed"`
 * when the turn's `OutcomeLedger` only contains `"drafted"` (or unverified/failed/cancelled) outcomes.
 *
 * Preserves verified non-send claims in mixed turns (e.g. saved file + drafted email)
 * and emits a structured `outcomeMismatchGuarded` telemetry event on any intervention.
 */
export function enforceOutcomeSpeechHonesty(
  replyText: string,
  ledger: OutcomeLedger,
  options: OutcomeSpeechHonestyOptions = {},
): OutcomeSpeechHonestyResult {
  const summary = ledger.summarize();
  if (summary.total === 0 || replyText.trim().length === 0) {
    return {
      guarded: false,
      replyText,
      originalReplyText: replyText,
      recommendedState: summary.recommendedState,
      cautionNotice: null,
      telemetry: null,
    };
  }

  const matchedClauses: string[] = [];
  let firstVerb: ClaimedDeliveryVerb | null = null;

  const rewritten = mapProseSegments(replyText, (prose) => {
    // Split into clause/sentence chunks while preserving exact separators so mixed turns stay intact.
    const parts = prose.split(/([.!?\n]+|\s+and\s+|\s+but\s+|;\s*|,\s+|\s*[—–]\s*|\s+-\s+|:\s+)/);
    return parts
      .map((part, idx) => {
        if (!part || /^([.!?\n]+|\s+and\s+|\s+but\s+|;\s*|,\s+|\s*[—–]\s*|\s+-\s+|:\s+)$/.test(part)) {
          return part;
        }
        const nextSep = parts[idx + 1] ?? "";
        if (nextSep.includes("?") || NEGATED_OR_QUESTION_RE.test(part)) return part;

        // Avoid guarding bare "sent ..." when it's clearly a past-reference by the user ("you sent").
        if (/\byou(?:'ve|\s+have)?\s+(?:just\s+|already\s+)?(?:sent|submitted|deployed|published|posted)\b/i.test(part)) {
          return part;
        }
        // Avoid guarding "I drafted ... and sent" ONLY when already marked as not sent; otherwise DO guard!
        if (/\b(?:not\s+sent|not\s+submitted|not\s+deployed|not\s+published|not\s+posted)\b/i.test(part)) {
          return part;
        }

        let updated = part;
        for (const rule of DELIVERY_RULES) {
          rule.pattern.lastIndex = 0;
          if (!rule.pattern.test(updated)) continue;
          rule.pattern.lastIndex = 0;

          if (isDeliveryClaimPermitted(rule, updated, summary)) {
            continue;
          }

          // For the bare "sent ..." rule (index 1), avoid matching when preceded by "I have" / "was" / "haven't"
          // or when it's a noun/adjective like "sent folder" / "sent items".
          updated = updated.replace(rule.pattern, (match, g1: string, g2: string, g3: string) => {
            if (/\b(?:sent\s+(?:folder|items|box|mail))\b/i.test(match)) {
              return match;
            }
            // Don't double-annotate if already rewritten in this clause.
            if (match.includes("(not ")) return match;
            if (!firstVerb) firstVerb = rule.verb;
            matchedClauses.push(match.trim());
            return rewriteClauseForLedger(match, g1 ?? "", g2 ?? "", g3 ?? "", rule, summary);
          });
          // Once a rule rewrites this clause, stop applying fallback rules to the rewritten text.
          if (updated !== part) break;
        }
        return updated;
      })
      .join("");
  });

  if (matchedClauses.length === 0 || rewritten === replyText) {
    return {
      guarded: false,
      replyText,
      originalReplyText: replyText,
      recommendedState: summary.recommendedState,
      cautionNotice: null,
      telemetry: null,
    };
  }

  const timestamp = options.now ? options.now() : new Date().toISOString();
  const draftedItems = summary.drafted.map((r) => r.target ?? r.summary);
  const verifiedItems = [...summary.verifiedSent, ...summary.verifiedComplete].map(
    (r) => r.target ?? r.summary,
  );
  const telemetry: OutcomeMismatchTelemetryEvent = {
    event: "outcomeMismatchGuarded",
    timestamp,
    claimedVerb: firstVerb ?? "sent",
    matchedClauses,
    originalReply: replyText,
    guardedReply: rewritten,
    actualOutcomes: ledger.entries().map((r) => r.kind),
    draftedItems,
    verifiedItems,
    recommendedState: summary.recommendedState,
  };

  options.onTelemetry?.(telemetry);

  const cautionNotice =
    summary.drafted.length > 0
      ? `Draft only (not sent yet): ${rewritten}`
      : `Outcome check: ${rewritten}`;

  return {
    guarded: true,
    replyText: rewritten,
    originalReplyText: replyText,
    recommendedState: summary.recommendedState,
    cautionNotice,
    telemetry,
  };
}

// ---------- Authoritative Character Behavior State Machine ----------

interface StateModalityPreset {
  gaze: CharacterGazeChannel;
  expression: CharacterExpressionChannel;
  voice: CharacterVoiceChannel;
  badge: string;
  defaultText: string;
  buildFallback: (detail?: string) => string;
}

/** A detail that already ends in a question mark or a full stop gets no second one. */
const sentence = (detail: string): string => (/[.?!…]$/.test(detail) ? detail : `${detail}.`);

const STATE_PRESETS: Readonly<Record<CharacterState, StateModalityPreset>> = {
  idle: {
    gaze: { target: "user", weight: 0.35 },
    expression: { mood: "neutral", expression: "calm", posture: "neutral" },
    voice: { cue: "none", prosody: "warm" },
    badge: "[Ready]",
    defaultText: "Standing by",
    buildFallback: (detail) =>
      detail ? `[Ready] ${detail}` : "[Ready] Astra is standing by.",
  },
  listening: {
    gaze: { target: "user", weight: 0.95 },
    expression: { mood: "neutral", expression: "attentive", posture: "lean-in" },
    voice: { cue: "listen_chime", prosody: "attentive" },
    badge: "[Listening]",
    defaultText: "Listening to you",
    buildFallback: (detail) =>
      detail
        ? `[Listening] ${detail}`
        : "[Listening] Astra is listening — speak when ready.",
  },
  thinking: {
    gaze: { target: "down_thinking", weight: 0.8 },
    expression: { mood: "thinking", expression: "thinking", posture: "tilt" },
    voice: { cue: "none", prosody: "attentive" },
    badge: "[Thinking]",
    defaultText: "Thinking it through",
    buildFallback: (detail) =>
      detail
        ? `[Thinking] ${detail}`
        : "[Thinking] Astra is thinking through your request.",
  },
  working: {
    gaze: { target: "active_window", weight: 0.85 },
    expression: { mood: "thinking", expression: "focused", posture: "lean-in" },
    voice: { cue: "none", prosody: "crisp" },
    badge: "[Working]",
    defaultText: "Working on task",
    buildFallback: (detail) =>
      detail
        ? `[Working] Astra is working: ${sentence(detail)}`
        : "[Working] Astra is running your task.",
  },
  waiting_approval: {
    gaze: { target: "approval_card", weight: 0.95 },
    expression: { mood: "surprised", expression: "awaiting-approval", posture: "lean-in" },
    voice: { cue: "approval_ping", prosody: "cautious" },
    badge: "[Approval needed]",
    defaultText: "Waiting for your approval",
    buildFallback: (detail) =>
      detail
        ? `[Approval needed] Stopped until you answer: ${sentence(detail)}`
        : "[Approval needed] An action is paused and waiting for your approval.",
  },
  drafted_only: {
    gaze: { target: "approval_card", weight: 0.8 },
    expression: { mood: "thinking", expression: "draft-ready", posture: "tilt" },
    voice: { cue: "draft_soft", prosody: "cautious" },
    badge: "[Draft ready]",
    defaultText: "Draft prepared — not sent yet",
    buildFallback: (detail) =>
      detail
        ? `[Draft ready] Draft prepared (not sent yet): ${sentence(detail)} Review before sending.`
        : "[Draft ready] Draft prepared (not sent yet). Review before sending.",
  },
  verified_complete: {
    gaze: { target: "user", weight: 0.9 },
    expression: { mood: "happy", expression: "verified", posture: "nod" },
    voice: { cue: "verified_chime", prosody: "crisp" },
    badge: "[Verified]",
    defaultText: "Completed and verified",
    buildFallback: (detail) =>
      detail
        ? `[Verified] Confirmed complete: ${sentence(detail)}`
        : "[Verified] Action completed and verified.",
  },
  error_alert: {
    gaze: { target: "alert", weight: 1.0 },
    expression: { mood: "worried", expression: "alert", posture: "slump" },
    voice: { cue: "alert_pulse", prosody: "cautious" },
    badge: "[Attention]",
    defaultText: "Needs your attention",
    buildFallback: (detail) =>
      detail
        ? `[Attention] Issue detected: ${sentence(detail)}`
        : "[Attention] Something needs your attention.",
  },
  recap: {
    gaze: { target: "user", weight: 0.85 },
    expression: { mood: "happy", expression: "recap", posture: "perk" },
    voice: { cue: "none", prosody: "warm" },
    badge: "[Recap]",
    defaultText: "Catching you up",
    buildFallback: (detail) =>
      detail ? `[Recap] Summary ready: ${sentence(detail)}` : "[Recap] Your recap summary is ready.",
  },
  speaking: {
    gaze: { target: "user", weight: 0.9 },
    expression: { mood: "neutral", expression: "speaking", posture: "perk" },
    voice: { cue: "none", prosody: "warm" },
    badge: "[Speaking]",
    defaultText: "Speaking",
    buildFallback: (detail) =>
      detail ? `[Speaking] ${detail}` : "[Speaking] Astra is speaking.",
  },
};

/** Maps a `CharacterStateFrame` deterministically to a stage/SSE `PostureHint`. */
export function postureHintForCharacterState(frame: CharacterStateFrame): PostureHint {
  switch (frame.expression.posture) {
    case "lean-in":
      return {
        leanForward: frame.state === "waiting_approval" ? 0.45 : 0.35,
        headTiltDeg: frame.state === "listening" ? 4 : 0,
        energyScale: frame.state === "waiting_approval" ? 1.15 : 1.08,
      };
    case "tilt":
      return {
        leanForward: 0.1,
        headTiltDeg: frame.state === "drafted_only" ? 7 : -8,
        energyScale: 0.92,
      };
    case "nod":
      return {
        leanForward: 0.22,
        headTiltDeg: 4,
        energyScale: frame.voice.prosody === "celebratory" ? 1.3 : 1.15,
      };
    case "perk":
      return {
        leanForward: 0.25,
        headTiltDeg: 5,
        energyScale: 1.18,
      };
    case "slump":
      return {
        leanForward: -0.15,
        headTiltDeg: -6,
        energyScale: 0.8,
      };
    default:
      return { leanForward: 0, headTiltDeg: 0, energyScale: 1 };
  }
}

export function cloneCharacterStateFrame(frame: CharacterStateFrame): CharacterStateFrame {
  return {
    ...frame,
    gaze: { ...frame.gaze },
    expression: { ...frame.expression },
    voice: { ...frame.voice },
    caption: { ...frame.caption },
    ...(frame.outcomeSummary !== undefined
      ? {
          outcomeSummary: frame.outcomeSummary
            ? {
                ...frame.outcomeSummary,
                counts: { ...frame.outcomeSummary.counts },
                drafted: frame.outcomeSummary.drafted.map((r) => ({ ...r })),
                verifiedSent: frame.outcomeSummary.verifiedSent.map((r) => ({ ...r })),
                verifiedComplete: frame.outcomeSummary.verifiedComplete.map((r) => ({ ...r })),
                executedUnverified: frame.outcomeSummary.executedUnverified.map((r) => ({ ...r })),
                failed: frame.outcomeSummary.failed.map((r) => ({ ...r })),
                cancelled: frame.outcomeSummary.cancelled.map((r) => ({ ...r })),
              }
            : null,
        }
      : {}),
  };
}

export interface CharacterStateMachineOptions {
  avatarVisible?: boolean;
  now?: () => string;
}

/**
 * Single authoritative character behavior state machine.
 * Transitions ONLY on concrete runtime events and broadcasts synchronized
 * `CharacterStateFrame` snapshots to stage, mood stream, subtitles HUD, and voice cues.
 */
export class CharacterStateMachine {
  private current: CharacterStateFrame;
  private sequence = 0;
  private avatarVisible: boolean;
  private readonly now: () => string;
  private readonly listeners = new Set<(frame: CharacterStateFrame) => void>();

  constructor(options: CharacterStateMachineOptions = {}) {
    this.avatarVisible = options.avatarVisible ?? true;
    this.now = options.now ?? (() => new Date().toISOString());
    this.current = this.buildFrame("idle", null, "init");
  }

  snapshot(): CharacterStateFrame {
    return cloneCharacterStateFrame(this.current);
  }

  get state(): CharacterState {
    return this.current.state;
  }

  get isAvatarVisible(): boolean {
    return this.avatarVisible;
  }

  subscribe(listener: (frame: CharacterStateFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Her caption and what she last finished. Once it goes she is shown idle, saying nothing. */
  readonly words: WordsKept = listOfWords<CharacterStateFrame>({
    all: () => [this.current],
    // Idle, only the detail is anyone's: the caption is the app's own.
    words: ({ state, caption, outcomeSummary }) => [
      state === "idle" ? null : caption.text,
      caption.detail,
      ...textsIn(outcomeSummary),
    ],
    at: ({ updatedAt }) => updatedAt,
    remove: () => {
      this.dispatch({ type: "idle" });
    },
  });

  setAvatarVisible(visible: boolean): CharacterStateFrame {
    return this.dispatch({ type: "avatar_visibility_changed", avatarVisible: visible });
  }

  dispatch(event: CharacterRuntimeEvent): CharacterStateFrame {
    const prev = this.current.state;
    switch (event.type) {
      case "avatar_visibility_changed": {
        this.avatarVisible = event.avatarVisible;
        return this.commit(
          this.buildFrame(this.current.state, prev, event.type, {
            detail: this.current.caption.detail,
            textOverride: this.current.caption.text,
            moodOverride: this.current.expression.mood,
            prosodyOverride: this.current.voice.prosody,
            outcomeSummary: this.current.outcomeSummary ?? null,
          }),
        );
      }

      case "idle":
        return this.commit(this.buildFrame("idle", prev, event.type, { detail: event.detail }));

      case "voice_listening":
        return this.commit(
          this.buildFrame("listening", prev, event.type, {
            detail: event.detail ?? (event.hearing ? "Hearing you" : undefined),
            textOverride: event.hearing ? "Hearing you" : undefined,
          }),
        );

      case "turn_thinking":
        return this.commit(
          this.buildFrame("thinking", prev, event.type, {
            detail: event.detail,
          }),
        );

      case "tool_started":
        return this.commit(
          this.buildFrame("working", prev, event.type, {
            detail: event.label?.trim() || event.tool,
            textOverride: event.label?.trim() || `Running ${event.tool}`,
          }),
        );

      case "approval_requested":
        return this.commit(
          this.buildFrame("waiting_approval", prev, event.type, {
            detail: event.detail ? `${event.title} — ${event.detail}` : event.title,
            textOverride: event.title,
          }),
        );

      case "approval_resolved":
        return this.commit(
          event.allowed
            ? this.buildFrame("working", prev, event.type, {
                detail: event.detail ?? "Approved — running action",
                textOverride: event.detail ?? "Running approved action",
              })
            : this.buildFrame("thinking", prev, event.type, {
                detail: event.detail ?? "Approval declined — action was not run",
                textOverride: "Approval declined",
              }),
        );

      case "tool_outcome": {
        const outcome = event.outcome;
        const singleLedger = new OutcomeLedger();
        singleLedger.record(outcome);
        const summary = singleLedger.summarize();
        const targetText = outcome.target ?? outcome.summary;
        if (outcome.kind === "drafted") {
          return this.commit(
            this.buildFrame("drafted_only", prev, event.type, {
              detail: targetText,
              textOverride: `Draft ready (not sent): ${targetText}`,
              outcomeSummary: summary,
            }),
          );
        }
        if (outcome.kind === "verified_sent" || outcome.kind === "verified_complete") {
          return this.commit(
            this.buildFrame("verified_complete", prev, event.type, {
              detail: targetText,
              textOverride:
                outcome.kind === "verified_sent"
                  ? `Verified sent: ${targetText}`
                  : `Verified: ${targetText}`,
              outcomeSummary: summary,
            }),
          );
        }
        if (outcome.kind === "failed") {
          return this.commit(
            this.buildFrame("error_alert", prev, event.type, {
              detail: outcome.summary,
              textOverride: outcome.summary,
              outcomeSummary: summary,
            }),
          );
        }
        return this.commit(
          this.buildFrame("idle", prev, event.type, {
            detail: outcome.summary,
            outcomeSummary: summary,
          }),
        );
      }

      case "turn_completed": {
        const summary = event.ledger.summarize();
        const state = summary.recommendedState;
        const detail = formatOutcomeDetail(summary);
        const textOverride = (() => {
          if (state === "drafted_only") {
            return detail
              ? `Draft ready (not sent yet): ${detail}`
              : "Draft prepared — not sent yet";
          }
          if (state === "verified_complete") {
            if (summary.hasVerifiedSent) {
              const sentList = summary.verifiedSent.map((r) => r.target ?? r.summary).join(", ");
              return `Verified sent: ${sentList}`;
            }
            return detail ? `Verified: ${detail}` : "Completed and verified";
          }
          if (state === "error_alert") {
            return detail || "Action failed";
          }
          return undefined;
        })();
        return this.commit(
          this.buildFrame(state, prev, event.type, {
            detail,
            textOverride,
            prosodyOverride:
              state === "verified_complete" && event.celebrate ? "celebratory" : undefined,
            outcomeSummary: summary,
          }),
        );
      }

      case "speaking_started": {
        const preview = event.text ? cleanSingleLine(event.text, 120) : undefined;
        return this.commit(
          this.buildFrame("speaking", prev, event.type, {
            detail: preview,
            textOverride: preview ?? "Speaking",
            moodOverride: event.mood,
            prosodyOverride: event.prosody,
            outcomeSummary: this.current.outcomeSummary ?? null,
          }),
        );
      }

      case "speaking_ended":
        return this.commit(this.buildFrame("idle", prev, event.type));

      case "recap_ready": {
        const detail = cleanSingleLine(event.summary, 140);
        return this.commit(
          this.buildFrame("recap", prev, event.type, {
            detail,
            textOverride:
              typeof event.count === "number" && event.count > 0
                ? `Recap (${event.count} items): ${detail}`
                : detail,
          }),
        );
      }

      case "error_raised": {
        const detail = cleanSingleLine(event.message, 140);
        return this.commit(
          this.buildFrame("error_alert", prev, event.type, {
            detail,
            textOverride: detail,
          }),
        );
      }
    }
  }

  private buildFrame(
    state: CharacterState,
    previousState: CharacterState | null,
    trigger: CharacterRuntimeEvent["type"] | "init",
    opts: {
      detail?: string;
      textOverride?: string;
      moodOverride?: Mood;
      prosodyOverride?: CharacterVoiceProsody;
      outcomeSummary?: OutcomeLedgerSummary | null;
    } = {},
  ): CharacterStateFrame {
    const preset = STATE_PRESETS[state];
    const cleanDetail = opts.detail?.trim() ? cleanSingleLine(opts.detail, 140) : undefined;
    const captionText = opts.textOverride?.trim()
      ? cleanSingleLine(opts.textOverride, 140)
      : preset.defaultText;
    const mood = opts.moodOverride ?? preset.expression.mood;
    const prosody = opts.prosodyOverride ?? preset.voice.prosody;

    return {
      state,
      previousState,
      sequence: this.sequence,
      updatedAt: this.now(),
      avatarVisible: this.avatarVisible,
      trigger,
      gaze: { ...preset.gaze },
      expression: {
        mood,
        expression: preset.expression.expression,
        posture: preset.expression.posture,
      },
      voice: {
        cue: preset.voice.cue,
        prosody,
      },
      caption: {
        badge: preset.badge,
        text: captionText,
        ...(cleanDetail ? { detail: cleanDetail } : {}),
        avatarHiddenFallback: preset.buildFallback(cleanDetail),
      },
      ...(opts.outcomeSummary !== undefined ? { outcomeSummary: opts.outcomeSummary } : {}),
    };
  }

  private commit(frame: CharacterStateFrame): CharacterStateFrame {
    this.sequence += 1;
    const committed: CharacterStateFrame = { ...frame, sequence: this.sequence };
    this.current = committed;
    const snap = cloneCharacterStateFrame(committed);
    for (const listener of this.listeners) {
      try {
        listener(cloneCharacterStateFrame(committed));
      } catch {
        // One failing observer never disrupts state transitions.
      }
    }
    return snap;
  }
}

function formatOutcomeDetail(summary: OutcomeLedgerSummary): string | undefined {
  const parts: string[] = [];
  if (summary.drafted.length > 0) {
    parts.push(
      `Drafted (not sent): ${summary.drafted.map((r) => r.target ?? r.summary).join(", ")}`,
    );
  }
  if (summary.verifiedSent.length > 0) {
    parts.push(`Sent: ${summary.verifiedSent.map((r) => r.target ?? r.summary).join(", ")}`);
  }
  if (summary.verifiedComplete.length > 0) {
    parts.push(
      `Verified: ${summary.verifiedComplete.map((r) => r.target ?? r.summary).join(", ")}`,
    );
  }
  if (summary.executedUnverified.length > 0) {
    parts.push(
      `Unverified: ${summary.executedUnverified.map((r) => r.target ?? r.summary).join(", ")}`,
    );
  }
  if (summary.failed.length > 0) {
    parts.push(`Failed: ${summary.failed.map((r) => r.target ?? r.summary).join(", ")}`);
  }
  if (summary.cancelled.length > 0) {
    parts.push(`Cancelled: ${summary.cancelled.map((r) => r.target ?? r.summary).join(", ")}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}
