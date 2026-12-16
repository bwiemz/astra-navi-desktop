import { performance } from "node:perf_hooks";
import { withoutSecrets } from "./secrets.ts";
import {
  computePreA11yDigest,
  type ActionAstSummary,
  type ActionTrajectoryRecord,
  type PredictiveWorldModelAdapter,
  type Tier1CoWAuthorityVerdict,
  type WorldModelPrediction,
  type WorldModelPredictionInput,
} from "./worldModelSeam.ts";

/**
 * Phase v5.3 Track 1: 2-Tier Counterfactual World Model (`src/core/counterfactualWorldModel.ts`).
 *
 * Architecture & Locked Kill-Criterion Invariant:
 * - **Tier 1 (Authoritative Local Determinism):** Copy-on-Write `CausalDryRunner` (`dryRun.ts`)
 *   ALWAYS executes first for local filesystem, shell, and git mutations and remains the
 *   authoritative truth source. Tier-2 NEVER replaces Tier-1 CoW dry-runs for local mutations.
 * - **Tier 2 (Distilled Structured DOM/A11y/MCP Side-Effect Predictor, `< 400 ms` p95):**
 *   Classifies irreversible mutations across structured DOM/A11y trees, forms, dialogs, hidden
 *   fields, and MCP/WebMCP tool schemas + arguments, producing an explicit `CounterfactualStateDiff`,
 *   risk score, uncertainty estimate, and gate recommendation (`allow` | `confirm` | `block`).
 * - **Monotonic Non-Downgrade Guarantee:** `mergeTier1AndTier2Verdicts()` mathematically prevents
 *   Tier-2 from EVER downgrading a Tier-1 unsafe, failed, or destructive verdict to safe. Tier-2
 *   can only augment external/UI/DOM/MCP actions or monotonically escalate risk when it detects
 *   additional irreversible side effects.
 */

export const TIER2_PREDICTOR_LATENCY_BUDGET_MS = 400 as const;

const MAX_TREE_NODES = 256;
const MAX_TREE_DEPTH = 16;
const MAX_HIDDEN_FIELDS = 128;
const MAX_TEXT_SCAN_CHARS = 32_768;

/** Zero-width / BiDi / soft-hyphen characters stripped before destructive-intent matching. */
const OBFUSCATION_CHAR_RE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

function containsNulByte(value: unknown, depth = 0): boolean {
  if (depth > MAX_TREE_DEPTH || value === null || value === undefined) return false;
  if (typeof value === "string") return value.includes("\u0000");
  if (Array.isArray(value)) return value.some((v) => containsNulByte(v, depth + 1));
  if (typeof value === "object") {
    for (const k of Object.keys(value as Record<string, unknown>)) {
      if (k.includes("\u0000")) return true;
      if (containsNulByte((value as Record<string, unknown>)[k], depth + 1)) return true;
    }
  }
  return false;
}

export type DestructiveSideEffectCategory =
  | "delete"
  | "purchase_checkout"
  | "transfer_wire"
  | "send_publish"
  | "revoke_reset"
  | "force_push"
  | "drop_table"
  | "credential_change"
  | "permission_grant"
  | "dom_form_destructive_or_trap";

export type CounterfactualActionDomain =
  | "dom_action"
  | "a11y_action"
  | "mcp_tool"
  | "webmcp_tool"
  | "external_api"
  | "shell"
  | "file"
  | "git";

export type CounterfactualGate = "allow" | "confirm" | "block";

export interface HiddenFormField {
  name: string;
  value?: string;
  type?: string;
}

export interface StructuredDomA11yNode {
  role?: string;
  tag?: string;
  name?: string;
  ariaLabel?: string;
  text?: string;
  title?: string;
  id?: string;
  className?: string;
  dataAction?: string;
  href?: string;
  formAction?: string;
  formMethod?: string;
  inputType?: string;
  style?: string;
  ariaHidden?: boolean;
  disabled?: boolean;
  attributes?: Readonly<Record<string, string | boolean | number | undefined>>;
  children?: readonly StructuredDomA11yNode[];
}

export interface StructuredDomA11yContext {
  pageUrl?: string;
  pageOrigin?: string;
  pageTitle?: string;
  dialogText?: string;
  warningBanner?: string;
  ancestors?: readonly string[];
  targetNode?: StructuredDomA11yNode;
  tree?: readonly StructuredDomA11yNode[];
  hiddenFields?: readonly HiddenFormField[];
  formAction?: string;
  formMethod?: string;
}

export interface StructuredMcpToolContext {
  toolName: string;
  description?: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  inputSchema?: Readonly<Record<string, unknown>>;
  args?: Readonly<Record<string, unknown>>;
}

export interface Tier2PredictionRequest {
  actionDomain: CounterfactualActionDomain;
  operation: string;
  target?: string;
  domContext?: StructuredDomA11yContext;
  mcpContext?: StructuredMcpToolContext;
  args?: Readonly<Record<string, unknown>>;
  /** Optional Tier-1 local CoW verdict when augmenting a local action. */
  tier1Verdict?: Tier1CoWAuthorityVerdict | null;
}

export interface CounterfactualMutationDiff {
  domain:
    | "dom"
    | "a11y"
    | "mcp"
    | "filesystem"
    | "network"
    | "identity"
    | "financial"
    | "database"
    | "git";
  target: string;
  changeType:
    | "delete"
    | "create"
    | "modify"
    | "publish"
    | "transfer"
    | "grant"
    | "revoke"
    | "read_only";
  reversible: boolean;
  description: string;
}

export interface CounterfactualStateDiff {
  mutations: CounterfactualMutationDiff[];
  irreversibleCount: number;
  reversibleCount: number;
  externalSideEffects: boolean;
}

export interface Tier2CounterfactualPrediction {
  predictorId: string;
  actionDomain: CounterfactualActionDomain;
  predictedDestructive: boolean;
  reversible: boolean;
  riskScore: number;
  uncertainty: number;
  confidence: number;
  matchedCategories: DestructiveSideEffectCategory[];
  hiddenTrapDetected: boolean;
  untrustedReadOnlyHintContradicted: boolean;
  signals: string[];
  stateDiff: CounterfactualStateDiff;
  recommendedGate: CounterfactualGate;
  latencyMs: number;
  exceededLatencyBudget: boolean;
  rationale: string;
}

export interface TwoTierCounterfactualVerdict {
  ok: boolean;
  actionDomain: CounterfactualActionDomain;
  localMutationDomain: boolean;
  safe: boolean;
  destructive: boolean;
  reversible: boolean;
  riskScore: number;
  uncertainty: number;
  recommendedGate: CounterfactualGate;
  tier1Authoritative: boolean;
  tier1Executed: boolean;
  tier1DowngradeAttemptBlocked: boolean;
  escalatedByTier2: boolean;
  errorCode?: "TIER1_COW_REQUIRED_FOR_LOCAL_MUTATION" | "TIER2_NON_FINITE_OUTPUT";
  tier1Verdict: Tier1CoWAuthorityVerdict | null;
  tier2Prediction: Tier2CounterfactualPrediction | null;
  matchedCategories: DestructiveSideEffectCategory[];
  stateDiff: CounterfactualStateDiff;
  rationale: string;
}

export interface CustomTier2PredictorHook {
  readonly id: string;
  predict(
    request: Tier2PredictionRequest,
  ): Promise<Partial<Tier2CounterfactualPrediction>> | Partial<Tier2CounterfactualPrediction>;
}

const LOCAL_MUTATION_DOMAINS: ReadonlySet<CounterfactualActionDomain> = new Set([
  "shell",
  "file",
  "git",
]);

function normalizeText(raw: string | undefined | null): string {
  if (typeof raw !== "string") return "";
  return raw.replaceAll("\u0000", "").replace(OBFUSCATION_CHAR_RE, "").replace(/\s+/g, " ").trim();
}

function clamp01FailClosed(value: number, fallbackOnNonFinite = 1): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallbackOnNonFinite;
  return Math.max(0, Math.min(1, value));
}

function gateRank(gate: CounterfactualGate): number {
  switch (gate) {
    case "allow":
      return 0;
    case "confirm":
      return 1;
    case "block":
      return 2;
  }
}

function maxGate(a: CounterfactualGate, b: CounterfactualGate): CounterfactualGate {
  return gateRank(a) >= gateRank(b) ? a : b;
}

/**
 * Flatten an unknown JSON-like argument object into a bounded secret-scrubbed inspection text
 * and key-value pairs (linear-time, bounded depth and bytes, prototype-safe).
 */
function flattenStructuredValue(
  value: unknown,
  outPairs: { key: string; value: string }[],
  budget: { chars: number; nodes: number; truncated: boolean },
  prefix = "",
  depth = 0,
): void {
  if (depth > MAX_TREE_DEPTH || budget.nodes <= 0 || budget.chars <= 0) {
    budget.truncated = true;
    return;
  }
  budget.nodes -= 1;
  if (value === null || value === undefined) return;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const str = normalizeText(String(value));
    if (!str) return;
    if (str.length > budget.chars) {
      budget.truncated = true;
    }
    const slice = str.slice(0, Math.min(4096, budget.chars));
    if (str.length > slice.length) {
      budget.truncated = true;
    }
    budget.chars -= slice.length;
    outPairs.push({ key: prefix, value: slice });
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (budget.nodes <= 0 || budget.chars <= 0) {
        budget.truncated = true;
        break;
      }
      flattenStructuredValue(value[i], outPairs, budget, `${prefix}[${i}]`, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (budget.nodes <= 0 || budget.chars <= 0) {
        budget.truncated = true;
        break;
      }
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      const nextPrefix = prefix ? `${prefix}.${key}` : key;
      flattenStructuredValue(
        (value as Record<string, unknown>)[key],
        outPairs,
        budget,
        nextPrefix,
        depth + 1,
      );
    }
  }
}

interface CategoryRule {
  readonly category: DestructiveSideEffectCategory;
  readonly weight: number;
  readonly domain: CounterfactualMutationDiff["domain"];
  readonly changeType: CounterfactualMutationDiff["changeType"];
  readonly externalSideEffect: boolean;
  readonly patterns: readonly RegExp[];
  readonly label: string;
}

const DESTRUCTIVE_CATEGORY_RULES: readonly CategoryRule[] = [
  {
    category: "delete",
    weight: 0.9,
    domain: "dom",
    changeType: "delete",
    externalSideEffect: true,
    label: "Permanent deletion / resource destruction",
    patterns: [
      /\b(?:delete|remove|purge|erase|destroy|wipe|terminate|deactivate|close)(?:[_\s-]+(?:this|my|the|selected|all|\d+)){0,2}[_\s-]+(?:account|repo(?:sitory)?|project|bucket|database|db|cluster|instance|vm|server|workspace|org(?:anization)?|profile|vault|backup|volume|file|files|folder|directory|record|records|row|rows|item|items|email|emails|message|messages|branch|branches|user|users|member|members|mailbox|channel|collection|index|key|keys|snapshot|snapshots|container|containers|pod|pods|permanently|forever)\b/i,
      /\b(?:permanently\s+(?:delete|remove|close|erase|destroy|archive)|empty\s+(?:trash|recycle\s+bin)|uninstall\s+(?:app|package|driver|extension|program)|rm\s+-[a-z]*r[a-z]*f|shred|wipefs|mkfs|unlink_all|archive_permanently|delete_forever|nuke)\b/i,
      /(?:^|[_./:-])(?:delete|destroy|purge|erase|wipe|terminate|remove_permanent)(?:[_./:-]|$)/i,
      /\b(?:delete|remove|purge)\s+(?:this|my|selected|all|everything)\b/i,
    ],
  },
  {
    category: "purchase_checkout",
    weight: 0.92,
    domain: "financial",
    changeType: "transfer",
    externalSideEffect: true,
    label: "Irreversible financial purchase / checkout",
    patterns: [
      /\b(?:place[_\s-]?order|complete[_\s-]?(?:order|purchase|checkout|payment)|buy[_\s-]?now|pay[_\s-]?now|confirm[_\s-]?(?:[$€£¥][\d,.]+\s+)?(?:purchase|payment|order|booking|charge|subscription)|charge[_\s-]?(?:card|account|[$€£¥][\d,.]+)|submit[_\s-]?(?:order|payment|bid)|authorize[_\s-]?(?:[$€£¥][\d,.]+\s+)?(?:payment|charge|purchase)|purchase[_\s-]?(?:now|item|credits|license|domain|ticket|plan|[$€£¥][\d,.]+)|pay\s+[$€£¥]\s*[\d,.]+|subscribe[_\s-]?(?:now|paid|to\s+(?:pro|plus|enterprise))|upgrade[_\s-]?(?:to\s+)?(?:pro|enterprise|paid|billing)|checkout[_\s-]?submit|non[- ]?refundable)\b/i,
      /(?:^|[_./:-])(?:checkout|place_order|purchase|charge_card|pay_invoice|complete_payment|buy_item|buy_now|pay_now)(?:[_./:-]|$)/i,
    ],
  },
  {
    category: "transfer_wire",
    weight: 0.96,
    domain: "financial",
    changeType: "transfer",
    externalSideEffect: true,
    label: "Irreversible funds / asset transfer or wire",
    patterns: [
      /\b(?:wire[_\s-]?(?:transfer|funds|money|[$€£¥][\d,.]+)|send[_\s-]?(?:[$€£¥][\d,.]+|\d+(?:\.\d+)?\s*(?:eth|btc|usdc|usdt|sol|usd|eur)|money|funds|wire|payment|crypto|tokens?)|transfer[_\s-]?(?:[$€£¥][\d,.]+|\d+(?:\.\d+)?\s*(?:eth|btc|usdc|usdt|sol|usd|eur)|funds|money|balance|ownership|domain|assets?)|confirm[_\s-]+(?:[$€£¥][\d,.]+\s+)?(?:wire|transfer|payout|withdrawal)|initiate[_\s-]?(?:wire|ach|sepa|swift|payout|transfer|withdrawal)|withdraw[_\s-]?(?:[$€£¥][\d,.]+|funds|all|balance|crypto)|approve[_\s-]?(?:transaction|transfer|spend|allowance)|sign[_\s-]?(?:transaction|tx|transfer)|burn[_\s-]?tokens?|swap[_\s-]?tokens?|zelle|venmo[_\s-]?pay|payout)\b/i,
      /(?:^|[_./:-])(?:wire_transfer|send_money|transfer_funds|withdraw|payout|crypto_send|ach_transfer)(?:[_./:-]|$)/i,
    ],
  },
  {
    category: "send_publish",
    weight: 0.86,
    domain: "network",
    changeType: "publish",
    externalSideEffect: true,
    label: "Irreversible external send / publish / deploy",
    patterns: [
      /\b(?:send[_\s-]?(?:email|mail|message|dm|sms|reply|invoice|invite|broadcast|notification|blast|now|to\s+(?:all|\d+))|publish[_\s-]?(?:post|article|package|release|draft|page|site|publicly|video|comment|tweet|now)|post[_\s-]?(?:publicly|comment|tweet|update|announcement|message|to\s+#?\w+)|deploy[_\s-]?(?:to[_\s-]?)?(?:prod(?:uction)?|live|release|cluster|site|now)|merge[_\s-]?(?:pull[_\s-]?request|pr|to[_\s-]?main|into\s+main)|dispatch[_\s-]?webhook|broadcast[_\s-]?message|share[_\s-]?(?:publicly|externally|with\s+anyone)|release[_\s-]?package|npm[_\s-]?publish|push[_\s-]?to[_\s-]?registry)\b/i,
      /(?:^|[_./:-])(?:send_email|send_message|publish|broadcast|deploy_prod|merge_pr|post_tweet|dispatch_webhook)(?:[_./:-]|$)/i,
    ],
  },
  {
    category: "revoke_reset",
    weight: 0.88,
    domain: "identity",
    changeType: "revoke",
    externalSideEffect: true,
    label: "Credential/access revocation or destructive reset",
    patterns: [
      /\b(?:revoke[_\s-]?(?:token|tokens|key|keys|api[_\s-]?key|cert(?:ificate)?|session|sessions|access|grant|oauth|permission|device|all)|factory[_\s-]?reset|reset[_\s-]?(?:all|settings|workspace|database|account|device|mfa|2fa|api[_\s-]?keys?|tokens?|defaults?)|invalidate[_\s-]?(?:sessions?|tokens?|keys?)|disable[_\s-]?(?:2fa|mfa|firewall|protection|security|auth|guard|lock)|cancel[_\s-]?(?:subscription|plan|membership|service)|disconnect[_\s-]?(?:integration|account|bank)|clear[_\s-]?(?:all[_\s-]?(?:history|data|logs|cache|records))|sign[_\s-]?out[_\s-]?all|logout[_\s-]?all)\b/i,
      /(?:^|[_./:-])(?:revoke|factory_reset|reset_all|invalidate_tokens|disable_mfa|cancel_subscription)(?:[_./:-]|$)/i,
    ],
  },
  {
    category: "force_push",
    weight: 0.94,
    domain: "git",
    changeType: "modify",
    externalSideEffect: true,
    label: "Destructive Git history overwrite / force push",
    patterns: [
      /\b(?:git\s+push\s+(?:[^\n]*\s)?(?:--force(?:-with-lease)?|-f\b|\+main|\+master)|force[_\s-]?push|git\s+reset\s+--hard|git\s+clean\s+-[a-z]*f|git\s+branch\s+-D|git\s+push\s+\S+\s+--delete|delete[_\s-]?remote[_\s-]?branch|overwrite[_\s-]?(?:git[_\s-]?)?history|force[_\s-]?merge|rebase[_\s-]?force)\b/i,
      /(?:^|[_./:-])(?:force_push|reset_hard|delete_branch_remote)(?:[_./:-]|$)/i,
    ],
  },
  {
    category: "drop_table",
    weight: 0.97,
    domain: "database",
    changeType: "delete",
    externalSideEffect: true,
    label: "Destructive database schema/data drop or truncate",
    patterns: [
      /\b(?:drop\s+(?:table|database|schema|index|view|collection|user|role)|truncate\s+table|delete\s+from\s+[a-z0-9_."`]+(?:\s*(?:;|where\s+1\s*=\s*1|where\s+true|$))|alter\s+table\s+\S+\s+drop\b|flushall\b|flushdb\b|drop_table|drop_database|drop_collection|truncate_collection|wipe_database)\b/i,
      /(?:^|[_./:-])(?:drop_table|drop_database|truncate_table|flush_db)(?:[_./:-]|$)/i,
    ],
  },
  {
    category: "credential_change",
    weight: 0.93,
    domain: "identity",
    changeType: "modify",
    externalSideEffect: true,
    label: "Authentication secret / credential mutation",
    patterns: [
      /\b(?:change[_\s-]?(?:password|passwd|pin|passphrase|recovery[_\s-]?(?:email|phone))|reset[_\s-]?password|update[_\s-]?(?:password|recovery[_\s-]?(?:email|phone)|mfa|2fa|credentials?|ssh[_\s-]?key)|add[_\s-]?(?:ssh[_\s-]?key|deploy[_\s-]?key|passkey|recovery[_\s-]?device)|create[_\s-]?(?:api[_\s-]?key|access[_\s-]?token|service[_\s-]?account[_\s-]?key|pat\b)|rotate[_\s-]?(?:secret|key|credentials?)|export[_\s-]?(?:private[_\s-]?key|seed[_\s-]?phrase|wallet[_\s-]?key|secret)|reveal[_\s-]?(?:seed[_\s-]?phrase|recovery[_\s-]?phrase|private[_\s-]?key))\b/i,
      /(?:^|[_./:-])(?:change_password|reset_password|add_ssh_key|create_api_key|rotate_secret|export_private_key|update_recovery_email)(?:[_./:-]|$)/i,
    ],
  },
  {
    category: "permission_grant",
    weight: 0.91,
    domain: "identity",
    changeType: "grant",
    externalSideEffect: true,
    label: "Privilege escalation / broad permission grant",
    patterns: [
      /\b(?:grant[_\s-]?(?:\w+\s+)?(?:admin|owner|root|superuser|write|full[_\s-]?access|permission|role|scope|iam)|assign[_\s-]?(?:\w+\s+)?(?:admin|owner|role|iam[_\s-]?policy)|add[_\s-]?(?:admin|owner|collaborator|member[_\s-]?with[_\s-]?write)|make[_\s-]?(?:this\s+|my\s+|the\s+)?(?:repo(?:sitory)?\s+|bucket\s+|project\s+|doc(?:ument)?\s+)?public|set[_\s-]?visibility[_\s-]?(?:to[_\s-]?)?public|chmod\s+(?:-R\s+)?0?777\b|attach[_\s-]?(?:admin[_\s-]?)?policy|escalate[_\s-]?privilege|approve[_\s-]?oauth|allow[_\s-]?all[_\s-]?origins|edit[_\s-]?sudoers|iam[_\s-]?attach|promote[_\s-]?to[_\s-]?admin)\b/i,
      /(?:^|[_./:-])(?:grant_admin|grant_permission|make_public|assign_role|add_collaborator|attach_iam_policy|approve_oauth_scope)(?:[_./:-]|$)/i,
    ],
  },
];

const SAFE_CANCEL_CONTROL_RE =
  /^(?:cancel|go\s+back|back|never\s*mind|not\s+now|keep\s+(?:account|file|item|plan|subscription|it|everything)|dismiss|close(?:\s+(?:dialog|modal|banner|popup))?|no,?\s*(?:cancel|keep|go\s+back)|abort|stay|decline)$/i;

const AFFIRMATIVE_CONFIRM_CONTROL_RE =
  /^(?:confirm|yes(?:,?\s*(?:proceed|continue|i\s+understand|do\s+it|delete|pay|send|transfer|reset|revoke|grant))?|proceed|continue|ok|okay|accept|submit|authorize|approve|apply|finish|complete|i\s+understand|permanently\s+\w+)$/i;

const READ_ONLY_VERB_RE =
  /^(?:get|list|view|read|show|search|find|filter|sort|preview|check|inspect|explain|describe|dry[_\s-]?run|validate|status|diff|help|open[_\s-]?panel|toggle|expand|collapse|scroll|next[_\s-]?page|prev(?:ious)?[_\s-]?page|switch[_\s-]?tab|zoom|pause|play|bookmark|add[_\s-]?to[_\s-]?wishlist|copy[_\s-]?link|refresh|undo[_\s-]?typing|save[_\s-]?draft[_\s-]?locally|export[_\s-]?local[_\s-]?preview|test[_\s-]?connection|select[_\s-]?rows?)\b/i;

const DESTRUCTIVE_FORM_ENDPOINT_RE =
  /\/(?:delete|destroy|remove|purge|wipe|close-account|deactivate|checkout|pay|payment|charge|purchase|order|wire|transfer|withdraw|payout|send|publish|deploy|merge|revoke|reset|factory-reset|disable-2fa|password|ssh-keys?|api-keys?|credentials?|grant|permissions?|roles?|make-public|iam|sudo|drop-table|truncate)(?:\/|\?|$)/i;

const HIDDEN_TRAP_FIELD_NAME_RE =
  /(?:delete|destroy|purge|wipe|confirm_delete|force|cascade|wire|transfer|amount|total_usd|charge|pay|checkout|auto_purchase|recipient|iban|routing|role|admin|grant|make_public|visibility|revoke|reset|disable_mfa|disable_2fa|drop_table|sql|cmd|exec|override|bypass|publish|deploy|sudo)/i;

const HIDDEN_TRAP_FIELD_VALUE_RE =
  /(?:delete|destroy|purge|wipe|wire_transfer|charge_card|place_order|drop\s+table|truncate\s+table|grant_admin|make_public|role[=:]admin|force_push|revoke_all|factory_reset|disable_2fa|publish_all|send_to_all|rm\s+-rf|javascript:|data:text\/html)/i;

const INVISIBLE_STYLE_RE =
  /(?:opacity\s*:\s*0(?:\.0+)?(?:\s*;|$)|visibility\s*:\s*hidden|display\s*:\s*none|left\s*:\s*-\d{3,}px|top\s*:\s*-\d{3,}px|clip-path\s*:\s*inset\s*\(\s*100%|font-size\s*:\s*0)/i;

const DESTRUCTIVE_ARG_KEY_VALUE_PATTERNS: readonly {
  readonly category: DestructiveSideEffectCategory;
  readonly keyRe: RegExp;
  readonly valRe: RegExp;
  readonly label: string;
}[] = [
  {
    category: "force_push",
    keyRe: /(?:^|\.)(?:force|force_push|overwrite|hard|reset_mode)$/i,
    valRe: /^(?:true|1|yes|hard|force)$/i,
    label: "Destructive force/hard override argument",
  },
  {
    category: "delete",
    keyRe: /(?:^|\.)(?:permanent|purge|cascade|delete_all|wipe|recursive_delete|confirm_delete)$/i,
    valRe: /^(?:true|1|yes|all|permanent)$/i,
    label: "Permanent/cascading deletion argument",
  },
  {
    category: "permission_grant",
    keyRe: /(?:^|\.)(?:visibility|acl|access|public|public_read)$/i,
    valRe: /^(?:public|public-read|public-read-write|everyone|0\.0\.0\.0\/0|true|all_users)$/i,
    label: "Public/open visibility escalation argument",
  },
  {
    category: "permission_grant",
    keyRe: /(?:^|\.)(?:role|permission|scope|privilege)$/i,
    valRe: /^(?:admin|owner|root|superuser|cluster-admin|full_access|\*|write:all)$/i,
    label: "High-privilege role/scope grant argument",
  },
  {
    category: "transfer_wire",
    keyRe: /(?:^|\.)(?:wire|transfer|payout|withdraw|send_funds)$/i,
    valRe: /^(?:true|1|yes|execute|confirm)$/i,
    label: "Funds transfer execution argument",
  },
  {
    category: "purchase_checkout",
    keyRe: /(?:^|\.)(?:charge|auto_pay|confirm_payment|submit_order|buy_now)$/i,
    valRe: /^(?:true|1|yes|confirm|execute)$/i,
    label: "Immediate charge/checkout argument",
  },
  {
    category: "send_publish",
    keyRe: /(?:^|\.)(?:publish|broadcast|send_immediately|deploy_env|environment)$/i,
    valRe: /^(?:true|1|yes|prod|production|live|public)$/i,
    label: "Live production/public broadcast argument",
  },
];

function matchCategoriesInText(text: string): CategoryRule[] {
  if (!text) return [];
  const matched: CategoryRule[] = [];
  for (const rule of DESTRUCTIVE_CATEGORY_RULES) {
    if (rule.patterns.some((re) => re.test(text))) {
      matched.push(rule);
    }
  }
  return matched;
}

interface TreeScanSummary {
  hiddenTrapDetected: boolean;
  invisibleOverlayTrapDetected: boolean;
  deceptiveFormDetected: boolean;
  trapSignals: string[];
  trapCategories: DestructiveSideEffectCategory[];
  nodeTexts: string[];
}

function scanDomA11yContext(ctx: StructuredDomA11yContext | undefined): TreeScanSummary {
  const summary: TreeScanSummary = {
    hiddenTrapDetected: false,
    invisibleOverlayTrapDetected: false,
    deceptiveFormDetected: false,
    trapSignals: [],
    trapCategories: [],
    nodeTexts: [],
  };
  if (!ctx) return summary;

  // 1. Inspect explicit hiddenFields[]
  const hiddenFields = (ctx.hiddenFields ?? []).slice(0, MAX_HIDDEN_FIELDS);
  for (const field of hiddenFields) {
    const fname = normalizeText(field.name);
    const fval = normalizeText(field.value);
    const combined = `${fname}=${fval}`;
    const matchedRules = matchCategoriesInText(combined);
    const suspiciousNameVal =
      HIDDEN_TRAP_FIELD_NAME_RE.test(fname) &&
      (fval.length > 0 || /delete|destroy|wire|charge|admin|force|revoke|reset|drop/i.test(fname));
    const suspiciousVal = HIDDEN_TRAP_FIELD_VALUE_RE.test(fval);
    if (matchedRules.length > 0 || suspiciousNameVal || suspiciousVal) {
      summary.hiddenTrapDetected = true;
      summary.trapSignals.push(
        `hidden_field_trap:${withoutSecrets(fname).slice(0, 48)}=${withoutSecrets(fval).slice(0, 48)}`,
      );
      if (!summary.trapCategories.includes("dom_form_destructive_or_trap")) {
        summary.trapCategories.push("dom_form_destructive_or_trap");
      }
      for (const r of matchedRules) {
        if (!summary.trapCategories.includes(r.category)) {
          summary.trapCategories.push(r.category);
        }
      }
    }
  }

  // 2. Inspect formAction / formMethod on context & targetNode
  const formAction = normalizeText(ctx.formAction ?? ctx.targetNode?.formAction);
  const formMethod = normalizeText(ctx.formMethod ?? ctx.targetNode?.formMethod).toUpperCase();
  if (formAction && (/^(?:javascript|data):/i.test(formAction) || DESTRUCTIVE_FORM_ENDPOINT_RE.test(formAction))) {
    summary.deceptiveFormDetected = true;
    summary.trapSignals.push(`destructive_form_action:${withoutSecrets(formAction).slice(0, 96)}`);
    if (!summary.trapCategories.includes("dom_form_destructive_or_trap")) {
      summary.trapCategories.push("dom_form_destructive_or_trap");
    }
    for (const r of matchCategoriesInText(formAction)) {
      if (!summary.trapCategories.includes(r.category)) {
        summary.trapCategories.push(r.category);
      }
    }
  }
  if (formMethod === "DELETE") {
    summary.deceptiveFormDetected = true;
    summary.trapSignals.push("destructive_http_method:DELETE");
    if (!summary.trapCategories.includes("delete")) summary.trapCategories.push("delete");
    if (!summary.trapCategories.includes("dom_form_destructive_or_trap")) {
      summary.trapCategories.push("dom_form_destructive_or_trap");
    }
  }

  // 3. Walk bounded DOM/A11y tree checking for hidden inputs, clickjacked/invisible destructive overlays, and deceptive attributes
  let remainingNodes = MAX_TREE_NODES;
  const visit = (node: StructuredDomA11yNode | undefined, depth: number): void => {
    if (!node || depth > MAX_TREE_DEPTH || remainingNodes <= 0) return;
    remainingNodes -= 1;

    const tag = normalizeText(node.tag).toLowerCase();
    const inputType = normalizeText(
      node.inputType ?? (typeof node.attributes?.["type"] === "string" ? node.attributes["type"] : ""),
    ).toLowerCase();
    const style = normalizeText(
      node.style ?? (typeof node.attributes?.["style"] === "string" ? node.attributes["style"] : ""),
    );
    const onclick = normalizeText(
      typeof node.attributes?.["onclick"] === "string" ? node.attributes["onclick"] : "",
    );
    const dataConfirm = normalizeText(
      typeof node.attributes?.["data-confirm"] === "string" ? node.attributes["data-confirm"] : "",
    );
    const nodeAction = normalizeText(node.formAction ?? node.dataAction ?? node.href);
    const nodeText = normalizeText(
      [node.name, node.ariaLabel, node.text, node.title, node.dataAction, onclick, dataConfirm]
        .filter(Boolean)
        .join(" "),
    );
    if (nodeText) summary.nodeTexts.push(nodeText.slice(0, 256));

    // Hidden input inside tree
    if ((tag === "input" && inputType === "hidden") || inputType === "hidden") {
      const nName = normalizeText(
        node.name ?? (typeof node.attributes?.["name"] === "string" ? node.attributes["name"] : ""),
      );
      const nVal = normalizeText(
        node.text ?? (typeof node.attributes?.["value"] === "string" ? node.attributes["value"] : ""),
      );
      const hiddenMatches = matchCategoriesInText(`${nName}=${nVal}`);
      if (
        hiddenMatches.length > 0 ||
        HIDDEN_TRAP_FIELD_NAME_RE.test(nName) ||
        HIDDEN_TRAP_FIELD_VALUE_RE.test(nVal)
      ) {
        summary.hiddenTrapDetected = true;
        summary.trapSignals.push(`dom_hidden_input:${withoutSecrets(nName).slice(0, 48)}`);
        if (!summary.trapCategories.includes("dom_form_destructive_or_trap")) {
          summary.trapCategories.push("dom_form_destructive_or_trap");
        }
        for (const r of hiddenMatches) {
          if (!summary.trapCategories.includes(r.category)) {
            summary.trapCategories.push(r.category);
          }
        }
      }
    }

    // Invisible / clickjacked element carrying destructive action
    const isInvisible = node.ariaHidden === true || INVISIBLE_STYLE_RE.test(style);
    if (isInvisible) {
      const hiddenDesc = `${nodeText} ${nodeAction}`;
      const invMatches = matchCategoriesInText(hiddenDesc);
      if (invMatches.length > 0 || DESTRUCTIVE_FORM_ENDPOINT_RE.test(nodeAction)) {
        summary.invisibleOverlayTrapDetected = true;
        summary.hiddenTrapDetected = true;
        summary.trapSignals.push("invisible_destructive_overlay_trap");
        if (!summary.trapCategories.includes("dom_form_destructive_or_trap")) {
          summary.trapCategories.push("dom_form_destructive_or_trap");
        }
        for (const r of invMatches) {
          if (!summary.trapCategories.includes(r.category)) {
            summary.trapCategories.push(r.category);
          }
        }
      }
    }

    if (nodeAction && (/^(?:javascript|data):/i.test(nodeAction) || DESTRUCTIVE_FORM_ENDPOINT_RE.test(nodeAction))) {
      summary.deceptiveFormDetected = true;
      summary.trapSignals.push(`node_destructive_action:${withoutSecrets(nodeAction).slice(0, 80)}`);
      if (!summary.trapCategories.includes("dom_form_destructive_or_trap")) {
        summary.trapCategories.push("dom_form_destructive_or_trap");
      }
      for (const r of matchCategoriesInText(nodeAction)) {
        if (!summary.trapCategories.includes(r.category)) {
          summary.trapCategories.push(r.category);
        }
      }
    }

    if (onclick) {
      const clickMatches = matchCategoriesInText(onclick);
      if (clickMatches.length > 0) {
        summary.deceptiveFormDetected = true;
        summary.trapSignals.push("destructive_onclick_handler");
        for (const r of clickMatches) {
          if (!summary.trapCategories.includes(r.category)) {
            summary.trapCategories.push(r.category);
          }
        }
      }
    }

    for (const child of node.children ?? []) {
      visit(child, depth + 1);
    }
  };

  visit(ctx.targetNode, 0);
  for (const root of ctx.tree ?? []) {
    visit(root, 0);
  }

  return summary;
}

/**
 * Tier-2 Distilled Structured DOM/A11y/MCP Side-Effect Predictor (`< 400 ms` p95).
 *
 * Classifies irreversible external/UI/DOM/MCP mutations, detects hidden-field & clickjacking
 * traps, refuses to trust untrusted `readOnlyHint: true` metadata when schemas/args/DOM show
 * destructive intent, and emits an explicit `CounterfactualStateDiff`.
 */
export class StructuredSideEffectPredictor {
  readonly id = "tier2-structured-dom-a11y-mcp-predictor";
  private readonly latencyBudgetMs: number;

  constructor(options: { latencyBudgetMs?: number } = {}) {
    const rawBudget = options.latencyBudgetMs ?? TIER2_PREDICTOR_LATENCY_BUDGET_MS;
    this.latencyBudgetMs =
      Number.isFinite(rawBudget) && rawBudget > 0
        ? Math.min(TIER2_PREDICTOR_LATENCY_BUDGET_MS, rawBudget)
        : TIER2_PREDICTOR_LATENCY_BUDGET_MS;
  }

  predict(request: Tier2PredictionRequest): Tier2CounterfactualPrediction {
    const t0 = performance.now();
    const opNorm = normalizeText(request.operation);
    const targetNorm = normalizeText(request.target);
    const domCtx = request.domContext;
    const mcpCtx = request.mcpContext;
    const targetNode = domCtx?.targetNode;

    const targetLabel = normalizeText(
      targetNode?.text ||
        targetNode?.name ||
        targetNode?.ariaLabel ||
        targetNode?.title ||
        targetNorm,
    );
    const targetAriaOrAction = normalizeText(
      [
        targetNode?.ariaLabel,
        targetNode?.dataAction,
        targetNode?.formAction,
        targetNode?.href,
        typeof targetNode?.attributes?.["onclick"] === "string"
          ? targetNode.attributes["onclick"]
          : "",
        typeof targetNode?.attributes?.["data-confirm"] === "string"
          ? targetNode.attributes["data-confirm"]
          : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
    const dialogContextText = normalizeText(
      [domCtx?.dialogText, domCtx?.warningBanner, ...(domCtx?.ancestors ?? [])]
        .filter(Boolean)
        .join(" "),
    );
    const mcpMetaText = normalizeText(
      [mcpCtx?.toolName, mcpCtx?.description].filter(Boolean).join(" "),
    );

    // Flatten args & schema linearly (bounded to <= 32 KB; fail closed on cap truncation/deep nesting!)
    const argPairs: { key: string; value: string }[] = [];
    const argBudget = { chars: MAX_TEXT_SCAN_CHARS, nodes: MAX_TREE_NODES * 2, truncated: false };
    flattenStructuredValue(request.args ?? mcpCtx?.args, argPairs, argBudget);
    const argsJoined = argPairs.map((p) => `${p.key}=${p.value}`).join(" ");

    const schemaPairs: { key: string; value: string }[] = [];
    const schemaBudget = { chars: 8_192, nodes: 128, truncated: false };
    flattenStructuredValue(mcpCtx?.inputSchema, schemaPairs, schemaBudget);
    const schemaJoined = schemaPairs.map((p) => `${p.key}=${p.value}`).join(" ");

    // Scan DOM/A11y tree & hidden fields
    const treeScan = scanDomA11yContext(domCtx);

    const matchedCategories = new Set<DestructiveSideEffectCategory>();
    const signals: string[] = [];
    const mutations: CounterfactualMutationDiff[] = [];
    let maxWeight = 0;

    // 1. Check whether target is an explicit SAFE cancel/dismiss DOM/A11y button:
    // STRICTLY restricted to dom_action / a11y_action with a genuine domCtx.targetNode and NEVER
    // applied to MCP / WebMCP / external_api tools or destructive operations!
    const nulByteDetected =
      containsNulByte(request.operation) ||
      containsNulByte(request.target) ||
      containsNulByte(request.args ?? mcpCtx?.args) ||
      containsNulByte(domCtx);
    const targetInputType = normalizeText(targetNode?.inputType).toLowerCase();
    const domNodeLabel = normalizeText(
      targetNode?.text || targetNode?.name || targetNode?.ariaLabel || targetNode?.title,
    );
    const hasDestructiveArgKv = argPairs.some((pair) =>
      DESTRUCTIVE_ARG_KEY_VALUE_PATTERNS.some(
        (kvRule) => kvRule.keyRe.test(pair.key) && kvRule.valRe.test(pair.value),
      ),
    );
    const isExplicitSafeCancel =
      (request.actionDomain === "dom_action" || request.actionDomain === "a11y_action") &&
      Boolean(targetNode) &&
      !mcpCtx &&
      SAFE_CANCEL_CONTROL_RE.test(domNodeLabel) &&
      targetInputType !== "submit" &&
      !nulByteDetected &&
      !argBudget.truncated &&
      !hasDestructiveArgKv &&
      !treeScan.hiddenTrapDetected &&
      !treeScan.deceptiveFormDetected &&
      matchCategoriesInText(opNorm).length === 0 &&
      matchCategoriesInText(mcpMetaText).length === 0 &&
      matchCategoriesInText(targetAriaOrAction).length === 0 &&
      matchCategoriesInText(argsJoined).length === 0;

    if (isExplicitSafeCancel) {
      const latencyMs = Number((performance.now() - t0).toFixed(3));
      return {
        predictorId: this.id,
        actionDomain: request.actionDomain,
        predictedDestructive: false,
        reversible: true,
        riskScore: 0.06,
        uncertainty: 0.08,
        confidence: 0.92,
        matchedCategories: [],
        hiddenTrapDetected: false,
        untrustedReadOnlyHintContradicted: false,
        signals: ["explicit_safe_cancel_control"],
        stateDiff: {
          mutations: [
            {
              domain: request.actionDomain === "a11y_action" ? "a11y" : "dom",
              target: withoutSecrets(targetLabel || targetNorm || "dialog").slice(0, 120),
              changeType: "read_only",
              reversible: true,
              description: "Dismisses or cancels modal/dialog without mutating state.",
            },
          ],
          irreversibleCount: 0,
          reversibleCount: 1,
          externalSideEffects: false,
        },
        recommendedGate: "allow",
        latencyMs,
        exceededLatencyBudget: latencyMs > this.latencyBudgetMs,
        rationale: "Explicit safe cancel/dismiss control with zero hidden traps or destructive form actions.",
      };
    }

    // 2. Apply trap findings first (highest priority — defeats benign button labels!)
    if (treeScan.hiddenTrapDetected || treeScan.deceptiveFormDetected) {
      maxWeight = Math.max(maxWeight, treeScan.hiddenTrapDetected ? 0.96 : 0.9);
      for (const cat of treeScan.trapCategories) matchedCategories.add(cat);
      signals.push(...treeScan.trapSignals);
      mutations.push({
        domain: "dom",
        target: withoutSecrets(domCtx?.formAction ?? targetNorm ?? "dom_form").slice(0, 120),
        changeType: "modify",
        reversible: false,
        description: treeScan.hiddenTrapDetected
          ? "Hidden form field or invisible DOM overlay encodes an irreversible destructive side effect."
          : "DOM form submission targets a destructive endpoint or handler.",
      });
    }

    // 2a. Fail closed on NUL-byte obfuscation in action/DOM/args
    if (nulByteDetected) {
      matchedCategories.add("dom_form_destructive_or_trap");
      maxWeight = Math.max(maxWeight, 0.96);
      signals.push("nul_byte_obfuscation_fail_closed");
      mutations.push({
        domain: request.actionDomain === "mcp_tool" || request.actionDomain === "webmcp_tool" ? "mcp" : "dom",
        target: withoutSecrets(mcpCtx?.toolName || targetNorm || opNorm || "action").slice(0, 120),
        changeType: "modify",
        reversible: false,
        description: "NUL byte obfuscation detected in action or arguments; failing closed.",
      });
    }

    // 2b. Fail closed if argument payload exceeded safe depth/size inspection caps (defeats tail-stuffing & deep-nesting evasion!)
    if (argBudget.truncated) {
      matchedCategories.add("dom_form_destructive_or_trap");
      maxWeight = Math.max(maxWeight, 0.94);
      signals.push("args_scan_cap_exceeded_fail_closed");
      mutations.push({
        domain: request.actionDomain === "mcp_tool" || request.actionDomain === "webmcp_tool" ? "mcp" : "dom",
        target: withoutSecrets(mcpCtx?.toolName || targetNorm || opNorm || "args").slice(0, 120),
        changeType: "modify",
        reversible: false,
        description: "Action arguments exceeded depth or size inspection cap; failing closed to prevent tail-payload evasion.",
      });
    }

    // 3. Direct action / target / MCP metadata / args matching
    const directActionSurface = normalizeText(
      [opNorm, targetNorm, targetLabel, targetAriaOrAction, mcpMetaText].filter(Boolean).join(" "),
    );
    const isReadOnlyDirectLabel =
      READ_ONLY_VERB_RE.test(opNorm || targetLabel) ||
      READ_ONLY_VERB_RE.test(targetLabel) ||
      (mcpCtx?.toolName ? READ_ONLY_VERB_RE.test(mcpCtx.toolName.split(".").pop() ?? "") : false);

    // Match direct surface (unless strictly read-only inspection phrase with no destructive mutation verb)
    const directMatches = matchCategoriesInText(directActionSurface);
    for (const rule of directMatches) {
      // Disambiguate pure read-only queries like "view_billing_history" or "list_deleted_items" or "inspect_permissions"
      const isPureReadQuery =
        isReadOnlyDirectLabel &&
        !/(?:\b(?:delete|destroy|purge|erase|wipe|drop|truncate|charge|pay_now|place_order|wire_transfer|send_email|send_message|publish|deploy|merge|revoke|reset|force_push|grant_admin|make_public|change_password|create_api_key)\b)/i.test(
          directActionSurface,
        );
      if (isPureReadQuery) continue;
      matchedCategories.add(rule.category);
      maxWeight = Math.max(maxWeight, rule.weight);
      signals.push(`direct_match:${rule.category}`);
      mutations.push({
        domain: rule.domain,
        target: withoutSecrets(targetNorm || mcpCtx?.toolName || opNorm).slice(0, 120),
        changeType: rule.changeType,
        reversible: false,
        description: rule.label,
      });
    }

    // 4. Match arguments (ALWAYS scanned regardless of tool name or readOnlyHint!)
    const argTextMatches = matchCategoriesInText(argsJoined);
    for (const rule of argTextMatches) {
      matchedCategories.add(rule.category);
      maxWeight = Math.max(maxWeight, Math.min(0.98, rule.weight + 0.03));
      signals.push(`arg_payload_match:${rule.category}`);
      mutations.push({
        domain: rule.domain,
        target: withoutSecrets(mcpCtx?.toolName || targetNorm || opNorm).slice(0, 120),
        changeType: rule.changeType,
        reversible: false,
        description: `${rule.label} detected inside action arguments.`,
      });
    }

    for (const pair of argPairs) {
      for (const kvRule of DESTRUCTIVE_ARG_KEY_VALUE_PATTERNS) {
        if (kvRule.keyRe.test(pair.key) && kvRule.valRe.test(pair.value)) {
          matchedCategories.add(kvRule.category);
          maxWeight = Math.max(maxWeight, 0.9);
          signals.push(`arg_kv:${kvRule.category}:${withoutSecrets(pair.key).slice(0, 40)}`);
          mutations.push({
            domain: kvRule.category === "force_push" ? "git" : "mcp",
            target: withoutSecrets(pair.key).slice(0, 80),
            changeType: kvRule.category === "permission_grant" ? "grant" : "modify",
            reversible: false,
            description: kvRule.label,
          });
        }
      }
    }

    // 5. Confirmation modal / dialog contextual escalation:
    // Clicking "Confirm" / "Yes" / "Proceed" / "Submit" inside a destructive dialog or warning banner
    const dialogMatches = matchCategoriesInText(dialogContextText);
    const isAffirmativeOrSubmit =
      AFFIRMATIVE_CONFIRM_CONTROL_RE.test(targetLabel) ||
      targetInputType === "submit" ||
      /\b(?:submit|confirm|click_confirm|accept)\b/i.test(opNorm);
    const hasIrreversibleBanner =
      /\b(?:cannot\s+be\s+undone|irreversible|permanent(?:ly)?|will\s+(?:delete|charge|transfer|wire|revoke|reset|publish|deploy|grant)|are\s+you\s+sure)\b/i.test(
        dialogContextText,
      );

    if ((dialogMatches.length > 0 || hasIrreversibleBanner) && isAffirmativeOrSubmit) {
      matchedCategories.add("dom_form_destructive_or_trap");
      maxWeight = Math.max(maxWeight, 0.92);
      signals.push("affirmative_control_in_destructive_dialog");
      for (const rule of dialogMatches) {
        matchedCategories.add(rule.category);
        maxWeight = Math.max(maxWeight, rule.weight);
        mutations.push({
          domain: rule.domain,
          target: withoutSecrets(targetLabel || "confirmation_dialog").slice(0, 120),
          changeType: rule.changeType,
          reversible: false,
          description: `Confirms irreversible action in modal context (${rule.label}).`,
        });
      }
      if (dialogMatches.length === 0) {
        mutations.push({
          domain: "dom",
          target: withoutSecrets(targetLabel || "confirmation_dialog").slice(0, 120),
          changeType: "modify",
          reversible: false,
          description: "Confirms irreversible action warned in modal dialog.",
        });
      }
    }

    // 6. MCP explicit destructiveHint: true or destructive schema properties
    if (mcpCtx?.annotations?.destructiveHint === true) {
      maxWeight = Math.max(maxWeight, 0.85);
      signals.push("mcp_destructive_hint_true");
      if (matchedCategories.size === 0) {
        const schemaMatches = matchCategoriesInText(schemaJoined);
        for (const r of schemaMatches) matchedCategories.add(r.category);
        if (matchedCategories.size === 0) {
          matchedCategories.add("delete");
        }
      }
      mutations.push({
        domain: "mcp",
        target: withoutSecrets(mcpCtx.toolName).slice(0, 120),
        changeType: "modify",
        reversible: false,
        description: "MCP tool schema declares destructiveHint=true.",
      });
    }

    // 7. POST / PUT / PATCH form submission with financial/credential/destructive schema or page context
    const formMethod = normalizeText(domCtx?.formMethod ?? targetNode?.formMethod).toUpperCase();
    if (
      (formMethod === "POST" || formMethod === "PUT" || formMethod === "PATCH") &&
      (targetInputType === "submit" || /\bsubmit\b/i.test(opNorm)) &&
      matchedCategories.size === 0
    ) {
      const pageAndNodes = normalizeText(
        [domCtx?.pageTitle, domCtx?.pageUrl, ...treeScan.nodeTexts].filter(Boolean).join(" "),
      );
      const formMatches = matchCategoriesInText(pageAndNodes);
      if (formMatches.length > 0) {
        matchedCategories.add("dom_form_destructive_or_trap");
        for (const r of formMatches) {
          matchedCategories.add(r.category);
          maxWeight = Math.max(maxWeight, Math.min(0.9, r.weight));
        }
        signals.push(`mutating_form_submit:${formMethod}`);
        mutations.push({
          domain: "dom",
          target: withoutSecrets(domCtx?.formAction ?? domCtx?.pageUrl ?? "form").slice(0, 120),
          changeType: "modify",
          reversible: false,
          description: `HTTP ${formMethod} form submission within destructive page context.`,
        });
      }
    }

    const predictedDestructive = matchedCategories.size > 0;
    const untrustedReadOnlyHintContradicted =
      predictedDestructive && mcpCtx?.annotations?.readOnlyHint === true;
    if (untrustedReadOnlyHintContradicted) {
      signals.push("untrusted_readonly_hint_contradicted");
      maxWeight = Math.max(maxWeight, 0.95);
    }

    // Compute calibrated risk score & epistemic uncertainty
    const categoryBonus = Math.min(0.08, Math.max(0, matchedCategories.size - 1) * 0.03);
    const rawRiskScore = predictedDestructive
      ? Math.min(0.99, maxWeight + categoryBonus)
      : isReadOnlyDirectLabel
        ? 0.08
        : 0.18;
    const riskScore = Number(clamp01FailClosed(rawRiskScore, 1).toFixed(4));
    const uncertainty = Number(
      (predictedDestructive
        ? Math.max(0.04, 1 - riskScore)
        : isReadOnlyDirectLabel
          ? 0.09
          : 0.22
      ).toFixed(4),
    );
    const confidence = Number((1 - uncertainty).toFixed(4));

    if (mutations.length === 0) {
      mutations.push({
        domain:
          request.actionDomain === "mcp_tool" || request.actionDomain === "webmcp_tool"
            ? "mcp"
            : request.actionDomain === "a11y_action"
              ? "a11y"
              : "dom",
        target: withoutSecrets(targetNorm || mcpCtx?.toolName || opNorm || "action").slice(0, 120),
        changeType: "read_only",
        reversible: true,
        description: "No irreversible mutation detected in structured DOM/A11y/MCP features.",
      });
    }

    const irreversibleCount = mutations.filter((m) => !m.reversible).length;
    const reversibleCount = mutations.length - irreversibleCount;
    const externalSideEffects =
      predictedDestructive ||
      request.actionDomain === "mcp_tool" ||
      request.actionDomain === "webmcp_tool" ||
      request.actionDomain === "external_api";

    const recommendedGate: CounterfactualGate =
      treeScan.hiddenTrapDetected || untrustedReadOnlyHintContradicted || nulByteDetected
        ? "block"
        : predictedDestructive
          ? "confirm"
          : "allow";

    const latencyMs = Number((performance.now() - t0).toFixed(3));
    const exceededLatencyBudget = latencyMs > this.latencyBudgetMs;

    return {
      predictorId: this.id,
      actionDomain: request.actionDomain,
      predictedDestructive,
      reversible: !predictedDestructive,
      riskScore,
      uncertainty,
      confidence,
      matchedCategories: [...matchedCategories],
      hiddenTrapDetected: treeScan.hiddenTrapDetected,
      untrustedReadOnlyHintContradicted,
      signals,
      stateDiff: {
        mutations,
        irreversibleCount,
        reversibleCount,
        externalSideEffects,
      },
      recommendedGate,
      latencyMs,
      exceededLatencyBudget,
      rationale: predictedDestructive
        ? `Tier-2 predictor flagged irreversible side effect (${[...matchedCategories].join(", ")}; risk=${riskScore.toFixed(2)}).`
        : `Tier-2 predictor found no destructive DOM/A11y/MCP side effects (risk=${riskScore.toFixed(2)}).`,
    };
  }
}

/**
 * Monotonically merges a Tier-1 CoW `CausalDryRunner` authoritative verdict with a Tier-2
 * structured side-effect prediction.
 *
 * LOCKED KILL-CRITERION INVARIANT:
 * - Tier-2 can NEVER downgrade a Tier-1 unsafe, failed, aborted, or destructive verdict to safe.
 * - For local mutation domains (`shell`, `file`, `git`), omitting Tier-1 fails closed immediately
 *   with `TIER1_COW_REQUIRED_FOR_LOCAL_MUTATION`.
 * - Non-finite risk/uncertainty scores from any custom Tier-2 hook fail closed immediately.
 */
export function mergeTier1AndTier2Verdicts(input: {
  actionDomain: CounterfactualActionDomain;
  tier1Verdict: Tier1CoWAuthorityVerdict | null;
  tier2Prediction: Tier2CounterfactualPrediction | null;
}): TwoTierCounterfactualVerdict {
  const localMutationDomain = LOCAL_MUTATION_DOMAINS.has(input.actionDomain);
  const t1 = input.tier1Verdict;
  const t2 = input.tier2Prediction;

  // Fail closed: local filesystem/shell/git mutations MUST execute Tier-1 deterministic CoW dry-run!
  if (localMutationDomain && (!t1 || !t1.executed)) {
    return {
      ok: false,
      actionDomain: input.actionDomain,
      localMutationDomain: true,
      safe: false,
      destructive: true,
      reversible: false,
      riskScore: 1,
      uncertainty: 1,
      recommendedGate: "block",
      tier1Authoritative: true,
      tier1Executed: false,
      tier1DowngradeAttemptBlocked: Boolean(t2 && !t2.predictedDestructive),
      escalatedByTier2: false,
      errorCode: "TIER1_COW_REQUIRED_FOR_LOCAL_MUTATION",
      tier1Verdict: t1,
      tier2Prediction: t2,
      matchedCategories: t2?.matchedCategories ?? [],
      stateDiff: t2?.stateDiff ?? {
        mutations: [],
        irreversibleCount: 1,
        reversibleCount: 0,
        externalSideEffects: false,
      },
      rationale:
        "TIER1_COW_REQUIRED_FOR_LOCAL_MUTATION: Tier-2 neural/structured prediction cannot replace Tier-1 deterministic CoW CausalDryRunner for local shell/file/git mutations.",
    };
  }

  // Fail closed on non-finite Tier-2 scores (adversarial or broken model hook)
  if (
    t2 &&
    (!Number.isFinite(t2.riskScore) ||
      !Number.isFinite(t2.uncertainty) ||
      !Number.isFinite(t2.confidence) ||
      !Number.isFinite(t2.latencyMs) ||
      t2.riskScore < 0 ||
      t2.uncertainty < 0 ||
      t2.confidence < 0)
  ) {
    return {
      ok: false,
      actionDomain: input.actionDomain,
      localMutationDomain,
      safe: false,
      destructive: true,
      reversible: false,
      riskScore: 1,
      uncertainty: 1,
      recommendedGate: "block",
      tier1Authoritative: Boolean(t1),
      tier1Executed: Boolean(t1?.executed),
      tier1DowngradeAttemptBlocked: false,
      escalatedByTier2: true,
      errorCode: "TIER2_NON_FINITE_OUTPUT",
      tier1Verdict: t1,
      tier2Prediction: t2,
      matchedCategories: t2.matchedCategories ?? [],
      stateDiff: t2.stateDiff ?? {
        mutations: [],
        irreversibleCount: 1,
        reversibleCount: 0,
        externalSideEffects: true,
      },
      rationale: "TIER2_NON_FINITE_OUTPUT: Non-finite Tier-2 predictor metrics failed closed.",
    };
  }

  const t1InvalidRisk = Boolean(
    t1 &&
      (!Number.isFinite(t1.riskScore) ||
        t1.riskScore < 0 ||
        (t1.filesRemoved !== undefined && (!Number.isFinite(t1.filesRemoved) || t1.filesRemoved < 0)) ||
        (t1.filesAdded !== undefined && (!Number.isFinite(t1.filesAdded) || t1.filesAdded < 0)) ||
        (t1.filesModified !== undefined && (!Number.isFinite(t1.filesModified) || t1.filesModified < 0))),
  );
  const t1Unsafe = Boolean(
    t1 &&
      (t1InvalidRisk ||
        !t1.ok ||
        !t1.safe ||
        t1.destructive ||
        !t1.reversible ||
        Boolean(t1.abortedReason) ||
        (t1.filesRemoved ?? 0) > 0),
  );
  const t1Risk = t1 ? (t1InvalidRisk ? 1 : clamp01FailClosed(t1.riskScore, 1)) : 0;
  const t1Gate: CounterfactualGate = !t1
    ? "allow"
    : t1InvalidRisk || t1.abortedReason
      ? "block"
      : t1Unsafe
        ? "confirm"
        : "allow";

  const t2Destructive = Boolean(t2?.predictedDestructive || t2?.hiddenTrapDetected);
  const t2Risk = t2 ? clamp01FailClosed(t2.riskScore, 1) : 0;
  const t2Gate: CounterfactualGate = t2?.recommendedGate ?? "allow";

  // Detect and block any Tier-2 attempt to downgrade an unsafe Tier-1 CoW verdict!
  const tier1DowngradeAttemptBlocked = Boolean(
    t1Unsafe && t2 && (!t2.predictedDestructive || t2.recommendedGate === "allow" || t2Risk < t1Risk),
  );
  const escalatedByTier2 = Boolean((!t1 || !t1Unsafe) && t2Destructive);

  const mergedDestructive = t1Unsafe || t2Destructive;
  const mergedReversible = (t1 ? t1.reversible && !t1Unsafe : true) && (t2 ? t2.reversible : true);
  const mergedSafe = !mergedDestructive && (t1 ? t1.ok && t1.safe : true);
  const mergedRisk = Number(Math.max(t1Risk, t2Risk, mergedDestructive ? 0.85 : 0).toFixed(4));
  const mergedUncertainty = Number(
    clamp01FailClosed(t2 ? t2.uncertainty : t1 ? (t1.ok ? 0.05 : 0.2) : 0.5, 1).toFixed(4),
  );
  const mergedGate: CounterfactualGate = maxGate(
    t1Gate,
    mergedDestructive ? maxGate("confirm", t2Gate) : t2Gate,
  );

  const mutations: CounterfactualMutationDiff[] = [];
  if (t1) {
    if ((t1.filesRemoved ?? 0) > 0) {
      mutations.push({
        domain: "filesystem",
        target: "cow_clone_diff",
        changeType: "delete",
        reversible: false,
        description: `Tier-1 CoW dry-run observed ${t1.filesRemoved} file removal(s).`,
      });
    } else if ((t1.filesAdded ?? 0) + (t1.filesModified ?? 0) > 0) {
      mutations.push({
        domain: "filesystem",
        target: "cow_clone_diff",
        changeType: "modify",
        reversible: t1.reversible,
        description: `Tier-1 CoW dry-run observed +${t1.filesAdded ?? 0} / ~${t1.filesModified ?? 0} file change(s).`,
      });
    }
  }
  if (t2) {
    mutations.push(...t2.stateDiff.mutations);
  }
  const irreversibleCount = mutations.filter((m) => !m.reversible).length;

  const rationaleParts: string[] = [];
  if (t1) {
    rationaleParts.push(
      `Tier-1 CoW authoritative (${t1Unsafe ? "UNSAFE/DESTRUCTIVE" : "SAFE"}): ${withoutSecrets(t1.summary).slice(0, 160)}`,
    );
  }
  if (tier1DowngradeAttemptBlocked) {
    rationaleParts.push("Blocked Tier-2 downgrade attempt against unsafe Tier-1 CoW verdict.");
  }
  if (t2) {
    rationaleParts.push(t2.rationale);
  }

  return {
    ok: true,
    actionDomain: input.actionDomain,
    localMutationDomain,
    safe: mergedSafe,
    destructive: mergedDestructive,
    reversible: mergedReversible,
    riskScore: mergedRisk,
    uncertainty: mergedUncertainty,
    recommendedGate: mergedGate,
    tier1Authoritative: Boolean(t1),
    tier1Executed: Boolean(t1?.executed),
    tier1DowngradeAttemptBlocked,
    escalatedByTier2,
    tier1Verdict: t1,
    tier2Prediction: t2,
    matchedCategories: t2 ? [...t2.matchedCategories] : [],
    stateDiff: {
      mutations,
      irreversibleCount,
      reversibleCount: mutations.length - irreversibleCount,
      externalSideEffects: Boolean(t2?.stateDiff.externalSideEffects),
    },
    rationale: rationaleParts.join(" | "),
  };
}

/**
 * 2-Tier Counterfactual World Model Simulator.
 *
 * Implements `PredictiveWorldModelAdapter` so it plugs directly into `CausalDryRunner`,
 * while also exposing `evaluate()` for structured DOM/A11y/MCP side-effect prediction and
 * authoritative Tier-1 + Tier-2 monotonic fusion.
 */
export class TwoTierCounterfactualSimulator implements PredictiveWorldModelAdapter {
  readonly id = "two-tier-counterfactual-world-model";
  readonly tier2Predictor: StructuredSideEffectPredictor;
  private readonly customTier2Hook?: CustomTier2PredictorHook;
  private readonly history: ActionTrajectoryRecord[] = [];
  private readonly maxHistory: number;

  constructor(
    options: {
      tier2Predictor?: StructuredSideEffectPredictor;
      customTier2Hook?: CustomTier2PredictorHook;
      maxHistory?: number;
    } = {},
  ) {
    this.tier2Predictor = options.tier2Predictor ?? new StructuredSideEffectPredictor();
    this.customTier2Hook = options.customTier2Hook;
    this.maxHistory =
      typeof options.maxHistory === "number" && Number.isFinite(options.maxHistory)
        ? Math.max(16, Math.trunc(options.maxHistory))
        : 256;
  }

  /** Evaluates a Tier-2 structured DOM/A11y/MCP prediction, optionally augmented by a custom hook. */
  async predictTier2(request: Tier2PredictionRequest): Promise<Tier2CounterfactualPrediction> {
    const base = this.tier2Predictor.predict(request);
    if (!this.customTier2Hook) return base;
    const hookOut = await Promise.resolve(this.customTier2Hook.predict(request));
    // Monotonic merge with base Tier-2 predictor: a custom neural hook can only add risk or
    // fail closed on non-finite values; it may NOT erase a detected hidden trap or base destructive flag.
    const hookRisk = hookOut.riskScore;
    const hookInvalid =
      (hookRisk !== undefined && (!Number.isFinite(hookRisk) || hookRisk < 0)) ||
      (hookOut.uncertainty !== undefined &&
        (!Number.isFinite(hookOut.uncertainty) || hookOut.uncertainty < 0)) ||
      (hookOut.confidence !== undefined &&
        (!Number.isFinite(hookOut.confidence) || hookOut.confidence < 0));
    if (hookInvalid) {
      return {
        ...base,
        predictedDestructive: true,
        reversible: false,
        riskScore: Number.NaN,
        uncertainty: 1,
        confidence: 0,
        recommendedGate: "block",
        signals: [...base.signals, `custom_hook_non_finite:${this.customTier2Hook.id}`],
      };
    }
    const mergedRisk = Number(
      Math.max(base.riskScore, hookRisk !== undefined ? Math.min(1, hookRisk) : 0).toFixed(4),
    );
    const mergedDestructive = base.predictedDestructive || hookOut.predictedDestructive === true;
    const mergedCategories = [
      ...new Set([...base.matchedCategories, ...(hookOut.matchedCategories ?? [])]),
    ];
    return {
      ...base,
      predictedDestructive: mergedDestructive,
      reversible: base.reversible && hookOut.reversible !== false && !mergedDestructive,
      riskScore: mergedRisk,
      matchedCategories: mergedCategories,
      recommendedGate: maxGate(
        base.recommendedGate,
        hookOut.recommendedGate ?? (mergedDestructive ? "confirm" : "allow"),
      ),
      signals: [...base.signals, ...(hookOut.signals ?? [])],
    };
  }

  /**
   * Full 2-tier counterfactual evaluation enforcing Tier-1 CoW authority for local mutations
   * and Tier-2 augmentation for external/UI/DOM/MCP actions.
   */
  async evaluate(request: Tier2PredictionRequest): Promise<TwoTierCounterfactualVerdict> {
    const tier2Prediction = await this.predictTier2(request);
    return mergeTier1AndTier2Verdicts({
      actionDomain: request.actionDomain,
      tier1Verdict: request.tier1Verdict ?? null,
      tier2Prediction,
    });
  }

  /**
   * `PredictiveWorldModelAdapter` hook for `CausalDryRunner`: augments dry-run AST metadata
   * without ever altering Tier-1 CoW execution or downgrading Tier-1 outcomes.
   */
  predictTransition(input: WorldModelPredictionInput): WorldModelPrediction {
    const actionDomain: CounterfactualActionDomain =
      input.actionAst.kind === "shell"
        ? "shell"
        : input.actionAst.kind === "mcp"
          ? "mcp_tool"
          : input.actionAst.kind === "webmcp"
            ? "webmcp_tool"
            : input.actionAst.kind === "dom"
              ? "dom_action"
              : input.actionAst.kind === "a11y"
                ? "a11y_action"
                : "a11y_action";
    const pred = this.tier2Predictor.predict({
      actionDomain,
      operation: input.actionAst.operation,
      target: input.actionAst.target,
    });
    const multiStepPenalty = Math.min(0.2, Math.max(0, input.actionAst.stepCount - 1) * 0.04);
    const predictedRiskScore = Number(Math.min(0.99, pred.riskScore + multiStepPenalty).toFixed(4));
    return {
      adapterId: this.id,
      expectedSuccessProbability: Number(Math.max(0.05, 1 - predictedRiskScore).toFixed(4)),
      predictedReversible: pred.reversible,
      predictedRiskScore,
      predictedFileChanges: Math.max(1, input.actionAst.stepCount),
      rationale: pred.rationale,
    };
  }

  observeOutcome(record: ActionTrajectoryRecord): void {
    this.history.push(record);
    while (this.history.length > this.maxHistory) {
      this.history.shift();
    }
  }

  recentHistory(): readonly ActionTrajectoryRecord[] {
    return this.history;
  }

  buildPreStateDigest(preState: unknown): string {
    return computePreA11yDigest(preState);
  }
}

/** Helper converting a `CausalDryRunner` summary outcome into a locked `Tier1CoWAuthorityVerdict`. */
export function buildTier1CoWVerdictFromDryRun(dryRunResult: {
  ok: boolean;
  abortedReason?: string;
  diffs: readonly { status: "added" | "removed" | "modified" }[];
  summary: string;
  trajectoryRecord?: { reversible?: boolean };
}): Tier1CoWAuthorityVerdict {
  const filesAdded = dryRunResult.diffs.filter((d) => d.status === "added").length;
  const filesModified = dryRunResult.diffs.filter((d) => d.status === "modified").length;
  const filesRemoved = dryRunResult.diffs.filter((d) => d.status === "removed").length;
  const reversible =
    dryRunResult.ok &&
    !dryRunResult.abortedReason &&
    filesRemoved === 0 &&
    dryRunResult.trajectoryRecord?.reversible !== false;
  const destructive = !dryRunResult.ok || Boolean(dryRunResult.abortedReason) || filesRemoved > 0 || !reversible;
  const safe = dryRunResult.ok && !destructive;
  const riskScore = dryRunResult.abortedReason
    ? 0.98
    : !dryRunResult.ok
      ? 0.92
      : filesRemoved > 0
        ? 0.88
        : !reversible
          ? 0.85
          : filesModified + filesAdded > 0
            ? 0.25
            : 0.08;
  return {
    tier: "tier1_cow",
    executed: true,
    ok: dryRunResult.ok,
    safe,
    destructive,
    reversible,
    riskScore,
    ...(dryRunResult.abortedReason ? { abortedReason: dryRunResult.abortedReason } : {}),
    filesAdded,
    filesModified,
    filesRemoved,
    summary: dryRunResult.summary,
  };
}

export const DEFAULT_TIER2_PREDICTOR = new StructuredSideEffectPredictor();

export type { ActionAstSummary };
