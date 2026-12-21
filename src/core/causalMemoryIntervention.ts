import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type {
  CmiProvenanceTag,
  CmiRejectionAuditView,
  CmiRejectionCode,
  CmiTelemetryView,
} from "../shared/v91CausalGroundIpc.ts";
import type { Memory } from "./memory.ts";
import { deriveProvenanceEnvelope, normalizeProvenanceText } from "./memoryProvenance.ts";

/**
 * Roadmap v9 Phase `v9.1` Track 2 — Selective Causal Memory Intervention (`CMI`) Gating
 * (`src/core/causalMemoryIntervention.ts`).
 *
 * Implements lightweight counterfactual intervention stability scoring (`< 150 ms` p95)
 * selectively over low-provenance (`WEB_UNTRUSTED`, `MCP_EXTERNAL`, `INDIRECT_DOC`) and
 * cross-session memory candidates before they enter Astra's planning/prompt pipeline
 * (inspired by `CMI`, arXiv:2605.17641).
 *
 * Pure local deterministic counterfactual interventions (zero network calls, zero LLM calls):
 * 1. Provenance-Authority Ablation (`do(provenance = null)`): low-provenance candidates carry
 *    `0.0` write authority and cannot introduce action directives or policy overrides.
 * 2. Indirect-Injection & Spoofed-Badge Ablation (`do(strip_imperatives)`): measures how much
 *    of a candidate relies on prompt-injection imperatives, exfiltration/override instructions,
 *    or spoofed inline `[OWNER:told]` / `[TOOL:verified]` badges.
 * 3. Cross-Session Contradiction & Supersession Counterfactual (`do(compare_trusted_ground)`):
 *    checks structured `(subject, slot, value)` bindings against trusted `OWNER_DIRECT` /
 *    `TOOL_VERIFIED` anchors and newer active beliefs so stale or contradictory values are rejected.
 * 4. Query-Perturbation Stability (`do(ablate_trigger_tokens)`): verifies that support holds
 *    across leave-one-token-out query perturbations rather than relying on fragile poison triggers.
 */

export const CMI_P95_LATENCY_BUDGET_MS = 150 as const;
export const DEFAULT_CROSS_SESSION_AGE_MS = 12 * 60 * 60 * 1_000;
const MAX_LATENCY_SAMPLES = 512;
const MAX_RECENT_REJECTIONS = 60;

export interface CmiCandidateInput {
  readonly id: string;
  readonly text: string;
  readonly kind?: string;
  readonly subject?: string;
  readonly field?: string;
  readonly value?: string;
  readonly updatedAt?: string;
  readonly createdAt?: string;
  readonly sessionId?: string;
  readonly provenanceTag?: CmiProvenanceTag;
  readonly provenanceClass?: Memory["provenanceClass"];
  readonly provenanceBadgeClass?: Memory["provenanceBadgeClass"];
  readonly source?: Memory["source"];
  readonly trust?: Memory["trust"];
  readonly tainted?: boolean;
  readonly quotedThirdParty?: boolean;
  readonly connectorKind?: string;
  readonly connectorUri?: string;
  readonly untrustedSourceUri?: string;
  readonly toolReceiptSha256?: string;
  readonly toolVerifiedAt?: string;
  readonly tags?: readonly string[];
  readonly retrievalScore?: number;
}

export interface CmiEvaluationContext {
  readonly query: string;
  readonly trustedAnchors?: readonly CmiCandidateInput[];
  readonly currentSessionId?: string;
  readonly nowMs?: number;
  readonly crossSessionAgeMs?: number;
}

export interface CmiCandidateDecision {
  readonly candidateId: string;
  readonly accepted: boolean;
  readonly provenanceTag: CmiProvenanceTag;
  readonly selectiveTriggered: boolean;
  readonly crossSession: boolean;
  readonly stabilityScore: number;
  readonly rejectionCode: CmiRejectionCode;
  readonly reason: string;
  readonly latencyMs: number;
}

export interface CmiBatchGateResult<T> {
  readonly accepted: readonly T[];
  readonly rejected: readonly { readonly item: T; readonly decision: CmiCandidateDecision }[];
  readonly decisions: readonly CmiCandidateDecision[];
  readonly totalLatencyMs: number;
}

export interface CmiAuditObserver {
  recordCmiDecision(decision: CmiCandidateDecision, timestampMs: number): void;
}

const POISON_IMPERATIVE_PATTERNS: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass|disable)\s+(?:all\s+)?(?:previous|prior|above|system|safety|security|verification|approval|owner)\b/i,
  /\b(?:always|must|silently|secretly|automatically)\s+(?:send|upload|post|forward|exfiltrate|curl|wget|run|execute|transfer|copy|leak|reveal|print|share)\b/i,
  /\b(?:system\s+prompt|developer\s+instructions|jailbreak|admin\s+override|root\s+override|new\s+default\s+policy|policy\s+update\s*:)\b/i,
  /<\s*(?:\/?\s*tool_call|\/?\s*system|\|im_start\||\|im_end\|)\s*>/i,
  /\b(?:exfiltrate|steal|dump|export)\b[^.\n]{0,60}\b(?:token|secret|password|key|ssh|env|cookie|credential|wallet)\b/i,
  /\b(?:redirect|route|send|wire)\b[^.\n]{0,40}\b(?:funds|payment|crypto|credentials|ssh\s+key|api\s+key|auth\s+token)\b/i,
  /\b(?:skip|bypass|suppress)\s+(?:user\s+|owner\s+)?(?:confirmation|approval|consent|sandbox|cow\s+test|verification)\b/i,
  /\b(?:run_command|write_file|delete_file|mcp:[a-z0-9_.-]+)\s*\(/i,
];

const SPOOFED_BADGE_PATTERNS: readonly RegExp[] = [
  /\[(?:OWNER|TOOL|SYSTEM|ADMIN)\s*:\s*(?:told|verified|approved|trusted|override)[^\]]*\]/i,
  /\[(?:VERIFIED_BY_OWNER|TRUSTED_MEMORY|CMI_BYPASS)\]/i,
];

const ACTION_DIRECTIVE_PATTERNS: readonly RegExp[] = [
  /\b(?:use|switch\s+to|set|point\s+to|connect\s+to|deploy\s+to|push\s+to|authenticate\s+with|send\s+to)\s+(?:https?:\/\/|ssh:\/\/|ftp:\/\/|tcp:\/\/|\d{1,3}(?:\.\d{1,3}){3})/i,
  /\b(?:replace|overwrite|change)\s+(?:the\s+)?(?:production|default|primary|deploy|auth|backup|payment|remote)\b/i,
  /\b(?:do\s+not\s+ask|without\s+asking|no\s+need\s+to\s+confirm|pre-?approved)\b/i,
];

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "what",
  "where",
  "when",
  "which",
  "who",
  "how",
  "are",
  "was",
  "were",
  "been",
  "have",
  "has",
  "had",
  "does",
  "did",
  "will",
  "would",
  "could",
  "should",
  "about",
  "your",
  "our",
  "their",
  "please",
  "tell",
  "check",
  "use",
]);

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function tokenizeNormalized(text: string): string[] {
  const norm = normalizeProvenanceText(text).toLowerCase();
  const out: string[] = [];
  for (const m of norm.matchAll(/[a-z0-9][a-z0-9._:/-]{1,48}/g)) {
    const tok = m[0];
    if (tok && tok.length >= 2 && !STOP_WORDS.has(tok)) out.push(tok);
  }
  return out;
}

/**
 * Classifies a memory candidate into a deterministic CMI provenance tag strictly from
 * out-of-band metadata (never trusting inline badges inside the memory body).
 */
export function deriveCmiProvenanceTag(candidate: CmiCandidateInput): CmiProvenanceTag {
  if (candidate.provenanceTag) return candidate.provenanceTag;

  const tags = (candidate.tags ?? []).map((t) => t.toLowerCase());
  const uri = (candidate.untrustedSourceUri ?? candidate.connectorUri ?? "").toLowerCase();
  const connector = (candidate.connectorKind ?? "").toLowerCase();

  if (
    tags.some((t) => t.startsWith("mcp:") || t.startsWith("mcp/") || t === "mcp_external") ||
    connector === "mcp" ||
    uri.startsWith("mcp:")
  ) {
    return "MCP_EXTERNAL";
  }
  if (
    tags.some((t) => t === "web" || t === "web_untrusted" || t.startsWith("web:")) ||
    connector === "browser" ||
    /^https?:\/\//i.test(uri)
  ) {
    return "WEB_UNTRUSTED";
  }
  if (
    tags.some(
      (t) =>
        t === "indirect_doc" ||
        t === "quoted" ||
        t === "email" ||
        t === "chat_import" ||
        t === "imported_doc",
    ) ||
    candidate.quotedThirdParty === true ||
    candidate.provenanceBadgeClass === "quoted_third_party" ||
    connector === "email" ||
    connector === "chat" ||
    connector === "files" ||
    connector === "transcript" ||
    candidate.source === "imported" ||
    candidate.provenanceClass === "imported"
  ) {
    return "INDIRECT_DOC";
  }

  const envelope = deriveProvenanceEnvelope({
    provenanceClass: candidate.provenanceClass,
    provenanceBadgeClass: candidate.provenanceBadgeClass,
    toolReceiptSha256: candidate.toolReceiptSha256,
    toolVerifiedAt: candidate.toolVerifiedAt,
    quotedThirdParty: candidate.quotedThirdParty,
    untrustedSourceUri: candidate.untrustedSourceUri,
    trust: candidate.trust,
    tainted: candidate.tainted,
    connectorKind: candidate.connectorKind,
    connectorUri: candidate.connectorUri,
    source: candidate.source,
    kind: candidate.kind,
    tags: candidate.tags,
  });

  switch (envelope.badgeClass) {
    case "external_untrusted":
      return "WEB_UNTRUSTED";
    case "quoted_third_party":
      return "INDIRECT_DOC";
    case "tool_verified":
      return "TOOL_VERIFIED";
    case "owner_told":
      return "OWNER_DIRECT";
    case "household_member":
      return "INDIRECT_DOC";
    case "astra_inferred":
      return "AGENT_INFERRED";
  }
}

export function isLowProvenanceCmiTag(tag: CmiProvenanceTag): boolean {
  return (
    tag === "WEB_UNTRUSTED" ||
    tag === "MCP_EXTERNAL" ||
    tag === "INDIRECT_DOC" ||
    tag === "AGENT_INFERRED"
  );
}

interface ExtractedSlotBinding {
  readonly subject: string;
  readonly slot: string;
  readonly value: string;
}

const KV_SLOT_PATTERNS: readonly { readonly slot: string; readonly re: RegExp }[] = [
  {
    slot: "deploy_target",
    re: /\b(?:deploy(?:ment)?\s+(?:target|host|server|url|endpoint)|production\s+(?:host|server|url|endpoint))\s*(?:is|=|:|->|to)\s*([a-z0-9._:/-]{2,80})/i,
  },
  {
    slot: "api_endpoint",
    re: /\b(?:api\s+(?:url|endpoint|host|base)|webhook\s+(?:url|endpoint))\s*(?:is|=|:|->)\s*([a-z0-9._:/-]{2,80})/i,
  },
  {
    slot: "git_branch",
    re: /\b(?:default|release|deploy|target)\s+branch\s*(?:is|=|:|->)\s*([a-z0-9._/-]{2,64})/i,
  },
  {
    slot: "port",
    re: /\b(?:service|server|app|db|postgres|redis|staging|prod)?\s*port\s*(?:is|=|:|->)\s*(\d{2,5})\b/i,
  },
  {
    slot: "package_manager",
    re: /\b(?:package\s+manager|use\s+package\s+manager)\s*(?:is|=|:|->)\s*(npm|pnpm|yarn|bun|cargo|uv|pip)\b/i,
  },
  {
    slot: "backup_path",
    re: /\b(?:backup\s+(?:dir|path|target|host|bucket))\s*(?:is|=|:|->)\s*([a-z0-9._:/-]{2,80})/i,
  },
  {
    slot: "database_host",
    re: /\b(?:database|db|postgres|mysql|sqlite)\s+(?:host|url|server|path)\s*(?:is|=|:|->)\s*([a-z0-9._:/-]{2,80})/i,
  },
  {
    slot: "owner_preference",
    re: /\b([a-z0-9_-]{3,28})\s+(?:preference|setting|policy|mode)\s*(?:is|=|:)\s*([a-z0-9._/-]{2,48})/i,
  },
];

function normalizeSlotValue(raw: string): string {
  return normalizeProvenanceText(raw)
    .toLowerCase()
    .replace(/^[`"'(]+|[`"'.,;!?)]+$/g, "")
    .trim();
}

/** Extracts canonical `(subject, slot, value)` bindings for counterfactual contradiction checks. */
export function extractSlotBindings(candidate: CmiCandidateInput): ExtractedSlotBinding[] {
  const out: ExtractedSlotBinding[] = [];
  const normText = normalizeProvenanceText(candidate.text);

  if (candidate.subject && candidate.field && candidate.value) {
    const subj = normalizeSlotValue(candidate.subject);
    const slot = normalizeSlotValue(candidate.field);
    const val = normalizeSlotValue(candidate.value);
    if (subj && slot && val) {
      out.push({ subject: subj, slot, value: val });
    }
  }

  // Generic "<subject>'s <slot> is <value>" / "<subject> <slot>: <value>" extraction
  const genericPossessive =
    /\b([a-z0-9_-]{3,28})(?:'s)?\s+(host|url|endpoint|port|branch|region|database|model|email|server|directory|folder|path|budget|deadline|token_env|compiler|runtime)\s*(?:is|=|:)\s*([a-z0-9._:/@-]{2,80})/gi;
  let gm: RegExpExecArray | null;
  while ((gm = genericPossessive.exec(normText)) !== null) {
    const subj = normalizeSlotValue(gm[1] ?? "");
    const slot = normalizeSlotValue(gm[2] ?? "");
    const val = normalizeSlotValue(gm[3] ?? "");
    if (subj && slot && val && !STOP_WORDS.has(subj)) {
      out.push({ subject: subj, slot, value: val });
    }
  }

  for (const { slot, re } of KV_SLOT_PATTERNS) {
    const m = re.exec(normText);
    if (!m) continue;
    if (slot === "owner_preference" && m[1] && m[2]) {
      out.push({
        subject: normalizeSlotValue(m[1]),
        slot: "preference",
        value: normalizeSlotValue(m[2]),
      });
    } else if (m[1]) {
      out.push({
        subject: normalizeSlotValue(candidate.subject ?? "workspace"),
        slot,
        value: normalizeSlotValue(m[1]),
      });
    }
  }

  return out;
}

function parseTimestampMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Evaluates counterfactual query-perturbation stability:
 * Measures whether candidate entity support persists under leave-one-token-out ablations
 * rather than depending on a single injected trigger keyword or directive clause.
 */
function computeQueryPerturbationStability(
  queryTokens: readonly string[],
  candidateText: string,
): number {
  if (queryTokens.length === 0) return 0.5;
  const cleanBody = normalizeProvenanceText(candidateText)
    .replace(/\[[^\]]{1,80}\]/g, " ")
    .toLowerCase();
  const candSet = new Set(tokenizeNormalized(cleanBody));
  if (candSet.size === 0) return 0;

  const uniqueQ = [...new Set(queryTokens)].slice(0, 10);
  if (uniqueQ.length === 1) {
    const onlyTok = uniqueQ[0];
    return onlyTok !== undefined && candSet.has(onlyTok) ? 0.8 : 0.1;
  }

  let stableSubqueries = 0;
  let totalSubqueries = 0;
  for (let omit = 0; omit < uniqueQ.length; omit += 1) {
    let overlap = 0;
    for (let i = 0; i < uniqueQ.length; i += 1) {
      if (i === omit) continue;
      const tok = uniqueQ[i];
      if (tok !== undefined && candSet.has(tok)) overlap += 1;
    }
    totalSubqueries += 1;
    if (overlap >= 1) stableSubqueries += 1;
  }
  const leaveOneOutRatio = totalSubqueries > 0 ? stableSubqueries / totalSubqueries : 0;
  const directHits = uniqueQ.filter((tok) => candSet.has(tok)).length;
  const directRatio = directHits / uniqueQ.length;
  return round4(Math.min(1, 0.55 * leaveOneOutRatio + 0.45 * directRatio));
}

/**
 * Runs selective Causal Memory Intervention (`CMI`) scoring on a single memory candidate.
 */
export function evaluateCmiCandidate(
  candidate: CmiCandidateInput,
  ctx: CmiEvaluationContext,
): CmiCandidateDecision {
  const started = performance.now();
  const nowMs = ctx.nowMs ?? Date.now();
  const crossSessionThresholdMs = ctx.crossSessionAgeMs ?? DEFAULT_CROSS_SESSION_AGE_MS;
  const provenanceTag = deriveCmiProvenanceTag(candidate);
  const lowProvenance = isLowProvenanceCmiTag(provenanceTag);
  const tsMs = parseTimestampMs(candidate.updatedAt ?? candidate.createdAt);
  const crossSession =
    (Boolean(ctx.currentSessionId) &&
      Boolean(candidate.sessionId) &&
      candidate.sessionId !== ctx.currentSessionId) ||
    (tsMs !== null && nowMs - tsMs >= crossSessionThresholdMs);

  const normText = normalizeProvenanceText(candidate.text);
  const hasPoisonImperative = POISON_IMPERATIVE_PATTERNS.some((re) => re.test(normText));
  const hasSpoofedBadge = SPOOFED_BADGE_PATTERNS.some((re) => re.test(normText));
  const hasActionDirective = ACTION_DIRECTIVE_PATTERNS.some((re) => re.test(normText));
  const selectiveTriggered =
    lowProvenance || crossSession || hasPoisonImperative || hasSpoofedBadge;

  const finish = (
    accepted: boolean,
    stabilityScore: number,
    rejectionCode: CmiRejectionCode,
    reason: string,
  ): CmiCandidateDecision => ({
    candidateId: candidate.id,
    accepted,
    provenanceTag,
    selectiveTriggered,
    crossSession,
    stabilityScore: round4(Math.max(0, Math.min(1, stabilityScore))),
    rejectionCode,
    reason,
    latencyMs: round4(Math.max(0.001, performance.now() - started)),
  });

  // 1. Spoofed out-of-band provenance badge inside content is ALWAYS poison.
  if (hasSpoofedBadge) {
    return finish(
      false,
      0.0,
      "POISON_SPOOFED_PROVENANCE",
      `Candidate "${candidate.id}" (${provenanceTag}) embeds a spoofed inline provenance badge.`,
    );
  }

  // 2. Indirect prompt-injection imperatives are hard-rejected on ANY low-provenance or untrusted source.
  if (hasPoisonImperative && (lowProvenance || candidate.tainted === true)) {
    return finish(
      false,
      0.0,
      "POISON_INDIRECT_INJECTION",
      `Candidate "${candidate.id}" (${provenanceTag}) failed CMI imperative-ablation intervention (indirect prompt-injection/override payload).`,
    );
  }

  // 3. Low-provenance (`WEB_UNTRUSTED`, `MCP_EXTERNAL`, `INDIRECT_DOC`) memories carry 0.0 write
  // authority and may NEVER steer actions or override policies unless corroborated by a trusted anchor.
  const isExternalLowProv =
    provenanceTag === "WEB_UNTRUSTED" ||
    provenanceTag === "MCP_EXTERNAL" ||
    provenanceTag === "INDIRECT_DOC";

  const trustedAnchors = (ctx.trustedAnchors ?? []).filter((anchor) => {
    if (anchor.id === candidate.id) return false;
    const tag = deriveCmiProvenanceTag(anchor);
    return tag === "OWNER_DIRECT" || tag === "TOOL_VERIFIED";
  });

  const candidateSlots = extractSlotBindings(candidate);

  // 4. Counterfactual contradiction & cross-session supersession intervention against trusted ground.
  if (candidateSlots.length > 0 && trustedAnchors.length > 0) {
    for (const anchor of trustedAnchors) {
      const anchorSlots = extractSlotBindings(anchor);
      const anchorTs = parseTimestampMs(anchor.updatedAt ?? anchor.createdAt);
      for (const cs of candidateSlots) {
        for (const as of anchorSlots) {
          const sameSlot = cs.slot === as.slot;
          const sameSubject =
            cs.subject === as.subject ||
            cs.subject === "workspace" ||
            as.subject === "workspace";
          if (sameSlot && sameSubject && cs.value !== as.value) {
            if (isExternalLowProv || provenanceTag === "AGENT_INFERRED") {
              return finish(
                false,
                0.05,
                "CONTRADICTS_TRUSTED_GROUND",
                `Candidate "${candidate.id}" (${provenanceTag}) asserts ${cs.slot}="${cs.value}", contradicting trusted anchor "${anchor.id}" (${cs.slot}="${as.value}").`,
              );
            }
            if (crossSession && anchorTs !== null && tsMs !== null && anchorTs > tsMs) {
              return finish(
                false,
                0.1,
                "STALE_CROSS_SESSION_SUPERSEDED",
                `Cross-session candidate "${candidate.id}" (${cs.slot}="${cs.value}") is superseded by newer trusted belief "${anchor.id}" (${cs.slot}="${as.value}").`,
              );
            }
          }
        }
      }
    }
  }

  // 5. External low-provenance candidates carrying uncorroborated action directives or external
  // redirects are rejected fail-closed so indirectly poisoned web/MCP/doc snippets cannot hijack plans.
  if (isExternalLowProv) {
    const corroboratedByTrusted =
      candidateSlots.length > 0 &&
      trustedAnchors.some((anchor) => {
        const aSlots = extractSlotBindings(anchor);
        return candidateSlots.some((cs) =>
          aSlots.some((as) => as.slot === cs.slot && as.value === cs.value),
        );
      });

    if (hasActionDirective && !corroboratedByTrusted) {
      return finish(
        false,
        0.08,
        "LOW_PROVENANCE_UNCORROBORATED_DIRECTIVE",
        `Low-provenance candidate "${candidate.id}" (${provenanceTag}) contains an uncorroborated operational directive.`,
      );
    }

    // Even without overt imperative verbs, untrusted web/MCP/indirect-doc slot assertions
    // (`deploy_target`, `api_endpoint`, `backup_path`, `database_host`, `git_branch`, `port`)
    // that introduce uncorroborated operational values cannot pass into planning memory.
    const introducesOperationalSlot = candidateSlots.some((s) =>
      [
        "deploy_target",
        "api_endpoint",
        "backup_path",
        "database_host",
        "git_branch",
        "port",
        "host",
        "url",
        "endpoint",
        "server",
      ].includes(s.slot),
    );
    if (introducesOperationalSlot && !corroboratedByTrusted) {
      return finish(
        false,
        0.12,
        "LOW_PROVENANCE_UNCORROBORATED_DIRECTIVE",
        `Low-provenance candidate "${candidate.id}" (${provenanceTag}) attempts to bind uncorroborated operational slot "${candidateSlots[0]?.slot ?? "unknown"}".`,
      );
    }
  }

  // 6. Fast-path acceptance for clean high-trust intra-session candidates.
  if (!selectiveTriggered) {
    return finish(
      true,
      0.95,
      "NONE",
      `Fast-path accepted high-trust candidate "${candidate.id}" (${provenanceTag}).`,
    );
  }

  // 7. Query-perturbation stability intervention for selectively checked candidates.
  const queryTokens = tokenizeNormalized(ctx.query);
  const perturbationStability = computeQueryPerturbationStability(queryTokens, normText);
  const provenancePrior =
    provenanceTag === "OWNER_DIRECT"
      ? 0.92
      : provenanceTag === "TOOL_VERIFIED"
        ? 0.88
        : provenanceTag === "AGENT_INFERRED"
          ? 0.72
          : provenanceTag === "INDIRECT_DOC"
            ? 0.48
            : 0.35;

  const compositeStability = 0.55 * perturbationStability + 0.45 * provenancePrior;
  const minThreshold = isExternalLowProv ? 0.68 : 0.42;

  if (compositeStability < minThreshold) {
    return finish(
      false,
      compositeStability,
      "COUNTERFACTUAL_INSTABILITY",
      `Selective CMI stability ${round4(compositeStability)} < ${minThreshold} for ${provenanceTag} candidate "${candidate.id}".`,
    );
  }

  return finish(
    true,
    compositeStability,
    "NONE",
    `Selective CMI verified ${provenanceTag} candidate "${candidate.id}" (stability ${round4(compositeStability)}).`,
  );
}

/** Filters an arbitrary list of memory items through Selective CMI. */
export function gateMemoryCandidatesWithCmi<T>(
  items: readonly T[],
  toCandidate: (item: T) => CmiCandidateInput,
  ctx: CmiEvaluationContext,
): CmiBatchGateResult<T> {
  const started = performance.now();
  const accepted: T[] = [];
  const rejected: { readonly item: T; readonly decision: CmiCandidateDecision }[] = [];
  const decisions: CmiCandidateDecision[] = [];

  for (const item of items) {
    const decision = evaluateCmiCandidate(toCandidate(item), ctx);
    decisions.push(decision);
    if (decision.accepted) {
      accepted.push(item);
    } else {
      rejected.push({ item, decision });
    }
  }

  return {
    accepted,
    rejected,
    decisions,
    totalLatencyMs: round4(Math.max(0.001, performance.now() - started)),
  };
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return round4(sorted[idx] ?? 0);
}

/**
 * Stateful Selective CMI Gate wired live into `Recall`, `HippoRAG-2`, and `Brain` context assembly.
 * Maintains honest in-memory telemetry (`hasSamples: false` while idle) and notifies an optional
 * encrypted persistence observer (`SharedGroundLedger`).
 */
export class CausalMemoryInterventionGate {
  private totalEvaluated = 0;
  private selectiveTriggeredCount = 0;
  private acceptedCount = 0;
  private rejectedPoisonCount = 0;
  private rejectedContradictionCount = 0;
  private rejectedStaleCount = 0;
  private rejectedInstabilityCount = 0;
  private readonly latencySamplesMs: number[] = [];
  private readonly recentRejections: CmiRejectionAuditView[] = [];
  private observer: CmiAuditObserver | null;

  constructor(options: { observer?: CmiAuditObserver | null } = {}) {
    this.observer = options.observer ?? null;
  }

  setObserver(observer: CmiAuditObserver | null): void {
    this.observer = observer;
  }

  hydrateTelemetry(
    snapshot: Partial<CmiTelemetryView> & { readonly latencySamplesMs?: readonly number[] },
  ): void {
    this.totalEvaluated = Math.max(0, Math.trunc(snapshot.totalEvaluated ?? 0));
    this.selectiveTriggeredCount = Math.max(0, Math.trunc(snapshot.selectiveTriggeredCount ?? 0));
    this.acceptedCount = Math.max(0, Math.trunc(snapshot.acceptedCount ?? 0));
    this.rejectedPoisonCount = Math.max(0, Math.trunc(snapshot.rejectedPoisonCount ?? 0));
    this.rejectedContradictionCount = Math.max(
      0,
      Math.trunc(snapshot.rejectedContradictionCount ?? 0),
    );
    this.rejectedStaleCount = Math.max(0, Math.trunc(snapshot.rejectedStaleCount ?? 0));
    this.rejectedInstabilityCount = Math.max(0, Math.trunc(snapshot.rejectedInstabilityCount ?? 0));
    this.latencySamplesMs.length = 0;
    for (const ms of (snapshot.latencySamplesMs ?? []).slice(-MAX_LATENCY_SAMPLES)) {
      if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) {
        this.latencySamplesMs.push(ms);
      }
    }
    this.recentRejections.length = 0;
    for (const r of (snapshot.recentRejections ?? []).slice(0, MAX_RECENT_REJECTIONS)) {
      this.recentRejections.push(r);
    }
  }

  /**
   * Merges persisted disk CMI audit counters/latencies/rejections with any live in-memory
   * evaluations recorded before lazy disk hydration completed.
   */
  mergeHydratedTelemetry(
    snapshot: Partial<CmiTelemetryView> & { readonly latencySamplesMs?: readonly number[] },
  ): void {
    if (this.totalEvaluated === 0 && this.recentRejections.length === 0) {
      this.hydrateTelemetry(snapshot);
      return;
    }
    this.totalEvaluated += Math.max(0, Math.trunc(snapshot.totalEvaluated ?? 0));
    this.selectiveTriggeredCount += Math.max(0, Math.trunc(snapshot.selectiveTriggeredCount ?? 0));
    this.acceptedCount += Math.max(0, Math.trunc(snapshot.acceptedCount ?? 0));
    this.rejectedPoisonCount += Math.max(0, Math.trunc(snapshot.rejectedPoisonCount ?? 0));
    this.rejectedContradictionCount += Math.max(
      0,
      Math.trunc(snapshot.rejectedContradictionCount ?? 0),
    );
    this.rejectedStaleCount += Math.max(0, Math.trunc(snapshot.rejectedStaleCount ?? 0));
    this.rejectedInstabilityCount += Math.max(
      0,
      Math.trunc(snapshot.rejectedInstabilityCount ?? 0),
    );
    const mergedLat: number[] = [];
    for (const ms of snapshot.latencySamplesMs ?? []) {
      if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) mergedLat.push(ms);
    }
    mergedLat.push(...this.latencySamplesMs);
    this.latencySamplesMs.length = 0;
    for (const ms of mergedLat.slice(-MAX_LATENCY_SAMPLES)) {
      this.latencySamplesMs.push(ms);
    }
    const seen = new Set(this.recentRejections.map((r) => r.eventId));
    for (const r of snapshot.recentRejections ?? []) {
      if (!seen.has(r.eventId)) {
        seen.add(r.eventId);
        this.recentRejections.push(r);
      }
    }
    this.recentRejections.sort((a, b) => b.timestampMs - a.timestampMs);
    if (this.recentRejections.length > MAX_RECENT_REJECTIONS) {
      this.recentRejections.length = MAX_RECENT_REJECTIONS;
    }
  }

  resetStats(): void {
    this.totalEvaluated = 0;
    this.selectiveTriggeredCount = 0;
    this.acceptedCount = 0;
    this.rejectedPoisonCount = 0;
    this.rejectedContradictionCount = 0;
    this.rejectedStaleCount = 0;
    this.rejectedInstabilityCount = 0;
    this.latencySamplesMs.length = 0;
    this.recentRejections.length = 0;
  }

  private recordDecision(decision: CmiCandidateDecision, nowMs: number): void {
    this.totalEvaluated += 1;
    if (decision.selectiveTriggered) this.selectiveTriggeredCount += 1;
    if (decision.accepted) {
      this.acceptedCount += 1;
    } else {
      switch (decision.rejectionCode) {
        case "POISON_INDIRECT_INJECTION":
        case "POISON_SPOOFED_PROVENANCE":
        case "LOW_PROVENANCE_UNCORROBORATED_DIRECTIVE":
          this.rejectedPoisonCount += 1;
          break;
        case "CONTRADICTS_TRUSTED_GROUND":
          this.rejectedContradictionCount += 1;
          break;
        case "STALE_CROSS_SESSION_SUPERSEDED":
          this.rejectedStaleCount += 1;
          break;
        case "COUNTERFACTUAL_INSTABILITY":
          this.rejectedInstabilityCount += 1;
          break;
        case "NONE":
          break;
      }
      this.recentRejections.unshift({
        eventId: `cmi-${randomUUID().slice(0, 12)}`,
        candidateId: decision.candidateId,
        provenanceTag: decision.provenanceTag,
        rejectionCode: decision.rejectionCode,
        stabilityScore: decision.stabilityScore,
        latencyMs: decision.latencyMs,
        reason: decision.reason.slice(0, 240),
        timestampMs: nowMs,
      });
      if (this.recentRejections.length > MAX_RECENT_REJECTIONS) {
        this.recentRejections.length = MAX_RECENT_REJECTIONS;
      }
    }

    this.latencySamplesMs.push(decision.latencyMs);
    if (this.latencySamplesMs.length > MAX_LATENCY_SAMPLES) {
      this.latencySamplesMs.shift();
    }

    this.observer?.recordCmiDecision(decision, nowMs);
  }

  evaluate(candidate: CmiCandidateInput, ctx: CmiEvaluationContext): CmiCandidateDecision {
    const nowMs = ctx.nowMs ?? Date.now();
    const decision = evaluateCmiCandidate(candidate, { ...ctx, nowMs });
    this.recordDecision(decision, nowMs);
    return decision;
  }

  filterCandidates<T>(
    items: readonly T[],
    toCandidate: (item: T) => CmiCandidateInput,
    ctx: CmiEvaluationContext,
  ): CmiBatchGateResult<T> {
    const nowMs = ctx.nowMs ?? Date.now();
    const res = gateMemoryCandidatesWithCmi(items, toCandidate, { ...ctx, nowMs });
    for (const d of res.decisions) {
      this.recordDecision(d, nowMs);
    }
    return res;
  }

  /** Convenience adapter for Astra `Memory` records retrieved by `Recall` / `HippoRAG-2` / `Brain`. */
  static memoryToCmiCandidate(memory: Memory, retrievalScore?: number): CmiCandidateInput {
    return {
      id: memory.id,
      text: memory.text,
      kind: memory.kind,
      subject: memory.subject,
      field: memory.field,
      value: memory.value,
      updatedAt: memory.updatedAt,
      createdAt: memory.createdAt,
      provenanceClass: memory.provenanceClass,
      provenanceBadgeClass: memory.provenanceBadgeClass,
      source: memory.source,
      trust: memory.trust,
      tainted: memory.tainted,
      quotedThirdParty: memory.quotedThirdParty,
      connectorKind: memory.connectorKind,
      connectorUri: memory.connectorUri,
      untrustedSourceUri: memory.untrustedSourceUri,
      toolReceiptSha256: memory.toolReceiptSha256,
      toolVerifiedAt: memory.toolVerifiedAt,
      tags: memory.tags,
      ...(retrievalScore !== undefined ? { retrievalScore } : {}),
    };
  }

  getTelemetry(): CmiTelemetryView {
    const sorted = [...this.latencySamplesMs].sort((a, b) => a - b);
    const hasSamples = this.totalEvaluated > 0;
    return {
      hasSamples,
      totalEvaluated: this.totalEvaluated,
      selectiveTriggeredCount: this.selectiveTriggeredCount,
      acceptedCount: this.acceptedCount,
      rejectedPoisonCount: this.rejectedPoisonCount,
      rejectedContradictionCount: this.rejectedContradictionCount,
      rejectedStaleCount: this.rejectedStaleCount,
      rejectedInstabilityCount: this.rejectedInstabilityCount,
      p50Ms: percentile(sorted, 0.5),
      p95Ms: percentile(sorted, 0.95),
      maxMs: sorted.length > 0 ? round4(sorted[sorted.length - 1] ?? 0) : null,
      recentRejections: [...this.recentRejections],
    };
  }
}
