import { createHash } from "node:crypto";
import { REJECTED_OMNI_AUDIO_MODELS } from "../omniAudioInput.ts";

export const MAX_CONSUMED_TOKEN_IDS = 1_024;
export const MAX_TURN_LEDGERS = 32;

export function findBannedModel(modelId: string | undefined): { id: string; reason: string } | null {
  const normalized = (modelId ?? "").trim();
  if (!normalized) return null;
  for (const entry of REJECTED_OMNI_AUDIO_MODELS) {
    if (entry.patterns.some((re) => re.test(normalized))) {
      return { id: entry.id, reason: entry.reason };
    }
  }
  return null;
}

export function canonicalizeValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeValue(record[k])}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function hashDelegatedToolInput(input: unknown): string {
  return createHash("sha256").update(canonicalizeValue(input)).digest("hex");
}

/**
 * Strict local read-only tool allowlist permitted under active WhisperInject `audioTaint`.
 * Every tool outside this allowlist (including shell/command, file write/delete, MCP, HTTP/cloud,
 * messaging, LAN handoff, and grant/policy tools) is unconditionally treated as restricted under
 * `audioTaint` regardless of caller-supplied `isPrivileged` hints!
 */
export const AUDIO_TAINT_SAFE_LOCAL_READ_TOOLS: ReadonlySet<string> = new Set([
  "calculate",
  "get_time",
  "read_file",
  "list_dir",
  "search_files",
  "memory_search",
  "memory_get",
  "episodic_search",
  "calendar_read",
  "build_status_read",
  "git_status_read",
  "active_window_context",
  "ship_status",
  "get_status",
]);

const GRANT_TOOL_RE = /(?:grant|permission|capability|elevat|policy|approve|unlock|trust|auth)/i;
const LAN_HANDOFF_TOOL_RE = /(?:handoff|lan|station|peer|ssh|remote|relay|mesh|tailscale|bridge)/i;
const CLOUD_EGRESS_TOOL_RE =
  /(?:^mcp:|http|fetch|curl|wget|web|cloud|email|mail|slack|discord|telegram|webhook|post_message|send_message|upload|publish|push)/i;

/**
 * Fail-closed classifier mapping ANY tool invoked under active WhisperInject `audioTaint`
 * to its mandatory restricted action class. Never trusts caller-supplied `isPrivileged: false`.
 */
export function classifyAudioTaintRestrictedAction(
  toolName: string,
  explicitAction?: "cloud-egress" | "lan-owner-handoff" | "grant-escalation" | "privileged-tool",
): "cloud-egress" | "lan-owner-handoff" | "grant-escalation" | "privileged-tool" | null {
  if (explicitAction) return explicitAction;
  const clean = toolName.trim().toLowerCase();
  if (!clean) return "privileged-tool";
  if (GRANT_TOOL_RE.test(clean)) return "grant-escalation";
  if (LAN_HANDOFF_TOOL_RE.test(clean)) return "lan-owner-handoff";
  if (CLOUD_EGRESS_TOOL_RE.test(clean)) return "cloud-egress";
  if (AUDIO_TAINT_SAFE_LOCAL_READ_TOOLS.has(clean)) return null;
  return "privileged-tool";
}

const NEGATED_OR_CONDITIONAL_CLAIM_RE =
  /\b(?:haven['’]t|hasn['’]t|didn['’]t|did\s+not|have\s+not|has\s+not|not\s+yet|never|without|before|want\s+me\s+to|should\s+i|shall\s+i|would\s+you\s+like\s+me\s+to|can\s+i|ready\s+to)\b|\?\s*$/i;

const ACTION_CLAIM_VERBS = String.raw`(?:sent|emailed|messaged|texted|deployed|published|posted|deleted|removed|wiped|merged|submitted|executed|ran|saved|wrote|written|updated|created|modified|pushed|committed|restarted|killed|finished\s+running|turned(?:-|\s+)(?:on|off|up|down)|switched(?:\s+(?:to|on|off|over(?:\s+to)?|back\s+to))?|checked(?:-|\s+)out\s+(?:the\s+|your\s+|my\s+)?[a-z0-9._/-]+\s+branch|paused|resumed|un-?paused|skipped|muted|un-?muted|canceled|cancelled|dismissed|enabled|disabled|toggled|adjusted|raised|lowered|set\s+(?:the\s+)?(?:volume|audio|sound|brightness|do\s+not\s+disturb|dnd|focus\s+mode|quiet\s+hours|dark\s+mode|light\s+mode))`;
const COMPANION_SUBJECT = String.raw`(?:i(?:'ve|'m|\s+have)?|astra(?:\s+navi)?(?:\s+has)?|ai-?chan(?:\s+has)?|she(?:'s|\s+has)?)`;
const ADVERB_CHAIN = String.raw`(?:(?:just|already|now|successfully|officially|gone\s+ahead\s+and)\s+)*`;

const UNVERIFIED_ACTION_CLAIM_RE = new RegExp(
  [
    // First-person or third-person companion subject + action verb ("I sent...", "Astra sent...", "AI-chan deleted...")
    String.raw`\b${COMPANION_SUBJECT}\s+${ADVERB_CHAIN}${ACTION_CLAIM_VERBS}\b`,
    // Passive / object-subject ("the PR is merged", "it's been deployed", "the file was deleted")
    String.raw`\b(?:it(?:'s|\s+is|\s+was|\s+has\s+been)|(?:the|your|that|this)\s+[a-z0-9_.-]+(?:\s+[a-z0-9_.-]+)?\s+(?:is|was|has\s+been|are|were)(?:\s+now|\s+already)?)\s+${ACTION_CLAIM_VERBS}\b`,
    String.raw`\b(?:do\s+not\s+disturb|dnd|focus\s+mode|quiet\s+hours|dark\s+mode|light\s+mode|bluetooth|wi-?fi|airplane\s+mode|night\s+light)\s+(?:is|was|has\s+been)(?:\s+now|\s+already)?\s+(?:on|off|enabled|disabled|toggled|turned(?:-|\s+)(?:on|off)|switched(?:-|\s+)(?:on|off))\b`,
    String.raw`\b(?:volume|audio|sound)\s+(?:is|was|has\s+been)(?:\s+now|\s+already)?\s+(?:set\s+to\s+\d+|at\s+\d+%?|muted|un-?muted|adjusted|changed|raised|lowered|turned\s+(?:up|down))\b`,
    String.raw`\b(?:music|song|track|playback|media)\s+(?:is|was|has\s+been)(?:\s+now|\s+already)?\s+(?:paused|resumed|un-?paused|stopped|skipped|playing)\b`,
    // Bare / subject-agnostic completion lead-ins ("Done — saved...", "All sent", "Sent the email", "Deleted the file")
    String.raw`(?:^|[.!?;\n]\s*)(?:(?:done|all\s+set|all\s+done|finished|completed)\s*[-—:,]\s*)?${ADVERB_CHAIN}(?:all\s+sent|${ACTION_CLAIM_VERBS})\b`,
  ].join("|"),
  "i",
);

/** Returns true when `text` makes an affirmative (non-negated, non-question) action-completion claim. */
export function containsAffirmativeActionClaim(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  const clauses = clean.split(/(?<=[.!?\n;])\s+|\s+—\s+/);
  for (const clause of clauses) {
    const c = clause.trim();
    if (!c) continue;
    if (NEGATED_OR_CONDITIONAL_CLAIM_RE.test(c)) continue;
    if (UNVERIFIED_ACTION_CLAIM_RE.test(c)) return true;
  }
  return !NEGATED_OR_CONDITIONAL_CLAIM_RE.test(clean) && UNVERIFIED_ACTION_CLAIM_RE.test(clean);
}
