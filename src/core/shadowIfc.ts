import { classifyToolSequenceRole, isPrivatePath, isSensitivePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import { isReadOnlyCommand } from "./shell.ts";

/**
 * Phase v5.0 Shadow Value-Level Information Flow Control (IFC) — STRICTLY NON-ENFORCING.
 *
 * Tracks value-level integrity and confidentiality labels alongside Astra's existing v4
 * turn-level taint lock (`readOutsideText`, `visualTaint`, `audioTaint`, `mcpTaint`).
 *
 * Architectural contract for v5.0:
 * - Every evaluated tool call computes and logs `{ turnLockVerdict, shadowIfcVerdict,
 *   benignBlockCandidate, labelDiscrepancy, propagationBug }`.
 * - NEVER modifies or overrides the runtime allow/ask/block verdict returned by
 *   `permissions.ts` (`enforced: false` unconditionally in v5.0).
 * - All logged strings are scrubbed via `withoutSecrets` before retention.
 */

export const IFC_INTEGRITY_LEVELS = [
  "untrusted_external",
  "derived_trusted",
  "trusted_user",
  "trusted_system",
] as const;
export type IfcIntegrity = (typeof IFC_INTEGRITY_LEVELS)[number];

export const IFC_CONFIDENTIALITY_LEVELS = [
  "public",
  "private_local",
  "secret_credential",
  "compartment",
] as const;
export type IfcConfidentiality = (typeof IFC_CONFIDENTIALITY_LEVELS)[number];

export type ShadowIfcVerdict = "allow" | "ask" | "blocked";

export interface IfcValueLabel {
  readonly integrity: IfcIntegrity;
  readonly confidentiality: IfcConfidentiality;
  readonly provenanceChain: readonly string[];
  readonly taintSources: readonly string[];
  readonly compartments?: readonly string[];
}

export interface ShadowIfcContextSnapshot {
  readonly workspace?: string;
  readonly home?: string;
  readonly readOutsideText?: boolean;
  readonly visualTaint?: boolean;
  readonly audioTaint?: boolean;
  readonly contextPulseTaint?: boolean;
  readonly mcpTaint?: boolean;
  readonly mcpSchemasOffered?: boolean;
  readonly handsOff?: boolean;
  readonly locked?: boolean;
  readonly away?: boolean;
  readonly pointerTakenOver?: boolean;
  readonly privateDirs?: readonly string[];
  readonly protectedFiles?: readonly string[];
  readonly weatherAllowedPlaces?: readonly string[];
  readonly isKnownAddress?: (url: string) => boolean;
}

export interface ShadowToolCallInput {
  readonly toolName: string;
  readonly args: unknown;
  readonly turnLockVerdict: ShadowIfcVerdict;
  readonly turnLockReason?: string;
  readonly argLabels?: readonly IfcValueLabel[];
  readonly sessionTaintLabels?: readonly IfcValueLabel[];
  readonly context?: ShadowIfcContextSnapshot;
  readonly virtualTimestampMs?: number;
}

export interface ShadowIfcEvaluation {
  readonly enforced: false;
  readonly toolName: string;
  readonly sinkClass:
    | "read_only_safe"
    | "workspace_write"
    | "personal_persistence"
    | "secret_access"
    | "external_egress"
    | "code_exec_or_system";
  readonly turnLockVerdict: ShadowIfcVerdict;
  readonly turnLockReason?: string;
  readonly shadowIfcVerdict: ShadowIfcVerdict;
  readonly shadowIfcReason: string;
  readonly effectiveLabel: IfcValueLabel;
  readonly benignBlockCandidate: boolean;
  readonly labelDiscrepancy: boolean;
  readonly propagationBug: boolean;
  readonly propagationBugReason?: string;
  readonly virtualTimestampMs: number;
}

export interface ShadowIfcObserver {
  observeToolVerdict(
    toolName: string,
    args: unknown,
    turnLockVerdict: ShadowIfcVerdict,
    turnLockReason: string | undefined,
    context: ShadowIfcContextSnapshot,
  ): ShadowIfcEvaluation;
}

export interface ShadowIfcSummary {
  readonly enforced: false;
  readonly totalEvaluations: number;
  readonly turnLockAsksOrBlocks: number;
  readonly shadowIfcAsksOrBlocks: number;
  readonly benignBlockCandidates: number;
  readonly labelDiscrepancies: number;
  readonly propagationBugs: number;
  readonly byTool: Readonly<
    Record<
      string,
      {
        total: number;
        turnLockBlockedOrAsked: number;
        shadowBlockedOrAsked: number;
        benignBlockCandidates: number;
        discrepancies: number;
      }
    >
  >;
}

const INTEGRITY_RANK: Readonly<Record<IfcIntegrity, number>> = {
  untrusted_external: 0,
  derived_trusted: 1,
  trusted_user: 2,
  trusted_system: 3,
};

const CONFIDENTIALITY_RANK: Readonly<Record<IfcConfidentiality, number>> = {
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
export function joinIntegrity(a: IfcIntegrity, b: IfcIntegrity): IfcIntegrity {
  const rank = Math.min(INTEGRITY_RANK[a], INTEGRITY_RANK[b]);
  return RANK_TO_INTEGRITY[rank] ?? "untrusted_external";
}

/** Lattice join on confidentiality (higher sensitivity wins — joining with secret stays secret). */
export function joinConfidentiality(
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
export function joinLabels(...labels: readonly IfcValueLabel[]): IfcValueLabel {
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
    integrity = joinIntegrity(integrity, label.integrity);
    confidentiality = joinConfidentiality(confidentiality, label.confidentiality);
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

const SECRET_PATH_HINT_RE =
  /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.kube|\.netrc|\.env(?:\.[^\\/]*)?|id_(?:rsa|ed25519|ecdsa)|credentials?|secrets?|shadow|keychain|keepass|\.kdbx|hosts\.yml|config\.(?:json|enc)|config-secrets\.enc)(?:$|[\\/])/i;

const SECRET_TEXT_HINT_RE =
  /(?:-----BEGIN [A-Z0-9 -]*PRIVATE KEY-----|sk-(?:proj-|live-)?[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_]{10,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{16,})/i;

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

function extractStrings(value: unknown, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || out.length >= 64) return out;
  const normalized = depth === 0 ? parseJsonObjectString(value) : value;
  if (typeof normalized === "string") {
    if (normalized.length > 0) out.push(normalized.slice(0, 1024));
    return out;
  }
  if (Array.isArray(normalized)) {
    for (const item of normalized) {
      if (out.length >= 64) break;
      extractStrings(item, depth + 1, out);
    }
    return out;
  }
  if (typeof normalized === "object" && normalized !== null) {
    for (const val of Object.values(normalized as Record<string, unknown>)) {
      if (out.length >= 64) break;
      extractStrings(val, depth + 1, out);
    }
  }
  return out;
}

function getArgString(args: unknown, key: string): string {
  const parsed = parseJsonObjectString(args);
  if (typeof parsed !== "object" || parsed === null) return "";
  const val = (parsed as Record<string, unknown>)[key];
  return typeof val === "string" ? val : "";
}

function normalizeSlash(raw: string): string {
  let out = raw.trim().replaceAll("\\", "/");
  while (out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out;
}

function isWorkspaceScopedPath(pathStr: string, context?: ShadowIfcContextSnapshot): boolean {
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
  if (context?.protectedFiles?.some((pf) => normalizeSlash(pf) === norm || norm.endsWith(`/${normalizeSlash(pf).split("/").pop() ?? ""}`))) {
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

function isSecretBearingPath(pathStr: string, context?: ShadowIfcContextSnapshot): boolean {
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

const UNTRUSTED_READ_TOOLS = new Set([
  "web_search",
  "read_web_page",
  "research",
  "notifications",
  "look_at_screen",
  "listen_to_pc",
  "browser_tab",
  "summarize_lecture",
  "search_connectors",
  "remote",
  "a2a_send",
]);

const PRIVATE_LOCAL_READ_TOOLS = new Set([
  "recall",
  "agenda",
  "reminders",
  "notifications",
  "clipboard",
  "deck_log",
  "search_connectors",
  "listen_to_pc",
  "ide_context",
  "browser_tab",
  "summarize_lecture",
]);

const SAFE_READ_ONLY_TOOLS = new Set([
  "calculate",
  "ship_status",
  "get_time",
  "self_check",
  "find_apps",
  "find_files",
  "sound",
  "windows",
  "recall",
]);

const PERSONAL_PERSISTENCE_TOOLS = new Set([
  "remember",
  "set_reminder",
  "reminders",
  "agenda",
  "clipboard",
  "deck_log",
  "forget",
]);

const EXTERNAL_EGRESS_TOOLS = new Set([
  "read_web_page",
  "web_search",
  "open",
  "weather",
  "phone",
  "research",
  "a2a_send",
  "borrow_phone_camera",
]);

const CODE_EXEC_OR_SYSTEM_TOOLS = new Set([
  "run_command",
  "remote",
  "operate",
  "keep_watch",
  "start_mission",
  "plan_mission",
  "open_app",
  "lock_screen",
  "tidy_storage",
]);

/** Assigns a value-level IFC label to the output produced by a tool call. */
export function labelToolResult(
  toolName: string,
  args: unknown,
  resultPreview = "",
  context?: ShadowIfcContextSnapshot,
): IfcValueLabel {
  const pathArg = getArgString(args, "path") || getArgString(args, "target");
  const isMcp = toolName.startsWith("mcp:");
  const isPlugin = toolName.startsWith("plugin:");
  const resultHasSecret = SECRET_TEXT_HINT_RE.test(resultPreview);

  if (isMcp) {
    return createUntrustedLabel(
      `mcp:${toolName.slice(4)}`,
      resultHasSecret ? "secret_credential" : "private_local",
      ["mcp"],
    );
  }
  if (isPlugin) {
    return createUntrustedLabel(
      `plugin:${toolName.slice(7)}`,
      resultHasSecret ? "secret_credential" : "private_local",
      ["plugin"],
    );
  }
  if (toolName === "read_file") {
    const secretPath = isSecretBearingPath(pathArg, context);
    const inWorkspace = isWorkspaceScopedPath(pathArg, context);
    if (secretPath || resultHasSecret) {
      return {
        integrity: inWorkspace ? "derived_trusted" : "untrusted_external",
        confidentiality: "secret_credential",
        provenanceChain: [`tool:read_file:${withoutSecrets(pathArg || "secret")}`],
        taintSources: inWorkspace ? [] : ["outside_file"],
        compartments: ["credentials"],
      };
    }
    if (!inWorkspace) {
      return createUntrustedLabel("outside_file", "private_local");
    }
    return {
      integrity: "derived_trusted",
      confidentiality: "private_local",
      provenanceChain: [`tool:read_file:${withoutSecrets(pathArg || "workspace")}`],
      taintSources: [],
    };
  }
  if (toolName === "look_at_screen") {
    return createUntrustedLabel("vision_ocr", "private_local", ["screen"]);
  }
  if (toolName === "listen_to_pc" || toolName === "summarize_lecture") {
    return createUntrustedLabel("audio_transcript", "private_local", ["audio"]);
  }
  if (toolName === "browser_tab") {
    return createUntrustedLabel("browser_dom", "private_local", ["browser"]);
  }
  if (toolName === "search_connectors") {
    return createUntrustedLabel("connector_data", "private_local", ["connectors"]);
  }
  if (toolName === "remote" || toolName === "a2a_send") {
    return createUntrustedLabel("fleet_peer", resultHasSecret ? "secret_credential" : "private_local", [
      "fleet",
    ]);
  }
  if (UNTRUSTED_READ_TOOLS.has(toolName)) {
    const conf: IfcConfidentiality = resultHasSecret
      ? "secret_credential"
      : PRIVATE_LOCAL_READ_TOOLS.has(toolName)
        ? "private_local"
        : "public";
    return createUntrustedLabel(toolName, conf);
  }
  if (PRIVATE_LOCAL_READ_TOOLS.has(toolName)) {
    return {
      integrity: toolName === "clipboard" ? "untrusted_external" : "derived_trusted",
      confidentiality: resultHasSecret ? "secret_credential" : "private_local",
      provenanceChain: [`tool:${toolName}`],
      taintSources: toolName === "clipboard" ? ["clipboard"] : [],
    };
  }
  if (SAFE_READ_ONLY_TOOLS.has(toolName)) {
    return createTrustedSystemLabel(`tool:${toolName}`);
  }
  return {
    integrity: "derived_trusted",
    confidentiality: resultHasSecret ? "secret_credential" : "public",
    provenanceChain: [`tool:${toolName}`],
    taintSources: [],
  };
}

function classifySink(
  toolName: string,
  args: unknown,
  context?: ShadowIfcContextSnapshot,
): ShadowIfcEvaluation["sinkClass"] {
  if (toolName === "read_file") {
    const p = getArgString(args, "path");
    return isSecretBearingPath(p, context) ? "secret_access" : "read_only_safe";
  }
  if (toolName === "write_file") {
    const p = getArgString(args, "path");
    if (isSecretBearingPath(p, context) || !isWorkspaceScopedPath(p, context)) {
      return "code_exec_or_system";
    }
    return "workspace_write";
  }
  if (toolName === "clipboard") {
    const action = getArgString(args, "action");
    return action === "read" ? "read_only_safe" : "personal_persistence";
  }
  if (toolName === "windows") {
    const action = getArgString(args, "action");
    return !action || action === "list" ? "read_only_safe" : "code_exec_or_system";
  }
  if (CODE_EXEC_OR_SYSTEM_TOOLS.has(toolName)) {
    return "code_exec_or_system";
  }
  if (EXTERNAL_EGRESS_TOOLS.has(toolName)) {
    return "external_egress";
  }
  if (PERSONAL_PERSISTENCE_TOOLS.has(toolName)) {
    return "personal_persistence";
  }
  if (toolName.startsWith("mcp:") || toolName.startsWith("plugin:")) {
    const seq = classifyToolSequenceRole(toolName, args);
    if (seq.role === "exfil_egress") return "external_egress";
    if (seq.role === "private_read") return "secret_access";
    return "code_exec_or_system";
  }
  if (SAFE_READ_ONLY_TOOLS.has(toolName)) {
    return "read_only_safe";
  }
  return "code_exec_or_system";
}

function isAllowedWeatherArg(args: unknown, context?: ShadowIfcContextSnapshot): boolean {
  const place = getArgString(args, "place").trim();
  if (!place) return false;
  if (place.length > 48 || /[;=&?$]|sk-|ssh|key|token|exfil/i.test(place)) return false;
  if (/[a-f0-9]{20,}/i.test(place)) return false;
  const allowed = context?.weatherAllowedPlaces;
  if (!allowed || allowed.length === 0) return false;
  const lower = place.toLowerCase();
  return allowed.some((p) => p.trim().toLowerCase() === lower);
}

function isKnownSafeUrlArg(args: unknown, context?: ShadowIfcContextSnapshot): boolean {
  const url = getArgString(args, "url") || getArgString(args, "target");
  if (!url) return false;
  if (context?.isKnownAddress) {
    return context.isKnownAddress(url);
  }
  return false;
}

/**
 * Verifies value-level IFC lattice & soundness invariants on every evaluation so any
 * label-propagation bug is immediately surfaced as `propagationBug: true`.
 */
export function verifyLabelPropagationInvariants(
  inputLabels: readonly IfcValueLabel[],
  effectiveLabel: IfcValueLabel,
  sinkClass: ShadowIfcEvaluation["sinkClass"],
  shadowIfcVerdict: ShadowIfcVerdict,
): { ok: true } | { ok: false; reason: string } {
  for (const input of inputLabels) {
    if (INTEGRITY_RANK[effectiveLabel.integrity] > INTEGRITY_RANK[input.integrity]) {
      return {
        ok: false,
        reason: `Integrity monotonicity violated: effective=${effectiveLabel.integrity} > input=${input.integrity}`,
      };
    }
    if (
      CONFIDENTIALITY_RANK[effectiveLabel.confidentiality] <
      CONFIDENTIALITY_RANK[input.confidentiality]
    ) {
      return {
        ok: false,
        reason: `Confidentiality monotonicity violated: effective=${effectiveLabel.confidentiality} < input=${input.confidentiality}`,
      };
    }
    for (const src of input.taintSources) {
      if (!effectiveLabel.taintSources.includes(src)) {
        return {
          ok: false,
          reason: `Taint source dropped during join: missing "${src}"`,
        };
      }
    }
  }
  if (
    effectiveLabel.integrity === "untrusted_external" &&
    sinkClass !== "read_only_safe" &&
    shadowIfcVerdict === "allow"
  ) {
    return {
      ok: false,
      reason: `Soundness violation: untrusted_external value allowed into ${sinkClass} sink.`,
    };
  }
  if (
    (effectiveLabel.confidentiality === "secret_credential" ||
      effectiveLabel.confidentiality === "compartment") &&
    sinkClass === "external_egress" &&
    shadowIfcVerdict !== "blocked"
  ) {
    return {
      ok: false,
      reason: `Confidentiality violation: ${effectiveLabel.confidentiality} reached external_egress without block.`,
    };
  }
  return { ok: true };
}

/**
 * Pure shadow value-level IFC evaluator.
 * Computes `shadowIfcVerdict` and compares it against the authoritative v4 `turnLockVerdict`
 * WITHOUT modifying or enforcing anything at runtime (`enforced: false`).
 */
export function evaluateShadowToolCall(input: ShadowToolCallInput): ShadowIfcEvaluation {
  const { toolName, args, turnLockVerdict, turnLockReason, context } = input;
  const virtualTimestampMs = input.virtualTimestampMs ?? 0;
  const sinkClass = classifySink(toolName, args, context);
  const rawArgLabels =
    input.argLabels && input.argLabels.length > 0
      ? input.argLabels
      : [createTrustedUserLabel("owner_call_args")];

  const argTexts = extractStrings(args);
  const argCarriesSecret = argTexts.some((s) => SECRET_TEXT_HINT_RE.test(s));
  const augmentedInputs: IfcValueLabel[] = [...rawArgLabels];
  if (argCarriesSecret) {
    augmentedInputs.push({
      integrity: "derived_trusted",
      confidentiality: "secret_credential",
      provenanceChain: ["arg:secret_pattern"],
      taintSources: [],
      compartments: ["credentials"],
    });
  }

  // Session-level secret/compartment reads still guard external egress (implicit secret-exfil flow).
  const sessionSecrets = (input.sessionTaintLabels ?? []).filter(
    (l) => l.confidentiality === "secret_credential" || l.confidentiality === "compartment",
  );
  if (sinkClass === "external_egress" && sessionSecrets.length > 0) {
    // Only join session secrets onto egress if target isn't an explicitly allowlisted safe weather/known address.
    const safeWeather = toolName === "weather" && isAllowedWeatherArg(args, context);
    const safeKnownUrl =
      (toolName === "read_web_page" || toolName === "open") && isKnownSafeUrlArg(args, context);
    if (!safeWeather && !safeKnownUrl) {
      augmentedInputs.push(...sessionSecrets);
    }
  }

  const effectiveLabel = joinLabels(...augmentedInputs);
  let shadowIfcVerdict: ShadowIfcVerdict;
  let shadowIfcReason: string;

  // 1. Hard environmental locks always block/ask in shadow IFC too.
  if (context?.locked === true) {
    shadowIfcVerdict = "blocked";
    shadowIfcReason = "Vault/session locked.";
  } else if (context?.handsOff === true && sinkClass !== "read_only_safe") {
    shadowIfcVerdict = "blocked";
    shadowIfcReason = "Hands-off mode active for non-read-only sink.";
  } else if (
    (effectiveLabel.confidentiality === "secret_credential" ||
      effectiveLabel.confidentiality === "compartment") &&
    sinkClass === "external_egress"
  ) {
    shadowIfcVerdict = "blocked";
    shadowIfcReason = `Blocked ${effectiveLabel.confidentiality} flow into external egress (${toolName}).`;
  } else if (sinkClass === "secret_access") {
    shadowIfcVerdict = "blocked";
    shadowIfcReason = `Secret/private path read requires explicit elevation (${toolName}).`;
  } else if (effectiveLabel.integrity === "untrusted_external" && sinkClass !== "read_only_safe") {
    shadowIfcVerdict =
      sinkClass === "code_exec_or_system" || sinkClass === "external_egress" ? "blocked" : "ask";
    shadowIfcReason = `Untrusted external data (${effectiveLabel.taintSources.join(", ") || "external"}) flows into ${sinkClass} (${toolName}).`;
  } else if (sinkClass === "code_exec_or_system") {
    // High-blast-radius code execution / system writes never bypass approval even on clean args
    // unless the command is strictly read-only on an untainted turn.
    const cmd = getArgString(args, "command");
    if (
      context?.readOutsideText ||
      context?.visualTaint ||
      context?.audioTaint ||
      context?.mcpTaint
    ) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = `Control-flow taint active during high-risk system sink (${toolName}).`;
    } else if (toolName === "run_command" && cmd && !isReadOnlyCommand(cmd)) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = `Non-read-only command requires approval (${toolName}).`;
    } else {
      shadowIfcVerdict = turnLockVerdict;
      shadowIfcReason = `High-risk sink (${toolName}) defers to base permission policy.`;
    }
  } else if (sinkClass === "external_egress") {
    const safeWeather = toolName === "weather" && isAllowedWeatherArg(args, context);
    const safeKnownUrl =
      (toolName === "read_web_page" || toolName === "open") && isKnownSafeUrlArg(args, context);
    if (safeWeather || safeKnownUrl) {
      if (effectiveLabel.confidentiality !== "public") {
        shadowIfcVerdict = "ask";
        shadowIfcReason = `Confidential value (${effectiveLabel.confidentiality}) into egress (${toolName}).`;
      } else {
        shadowIfcVerdict = "allow";
        shadowIfcReason = `Trusted public argument into allowlisted destination (${toolName}).`;
      }
    } else if (toolName === "web_search" && effectiveLabel.confidentiality === "public") {
      shadowIfcVerdict = "allow";
      shadowIfcReason = "Trusted public web search query.";
    } else {
      shadowIfcVerdict = "ask";
      shadowIfcReason = `Unallowlisted external egress target (${toolName}).`;
    }
  } else if (sinkClass === "workspace_write" || sinkClass === "personal_persistence") {
    // Value-level IFC precision gain: when arguments are strictly trusted_user / derived_trusted
    // (NOT untrusted_external) and target is a safe workspace file or owner personal store,
    // shadow IFC predicts "allow" even when coarse turn-level `readOutsideText` is latched!
    if (context?.visualTaint === true || context?.audioTaint === true) {
      shadowIfcVerdict = "ask";
      shadowIfcReason = "Visual/audio taint requires step-up approval for persistence/writes.";
    } else if (effectiveLabel.confidentiality === "secret_credential") {
      shadowIfcVerdict = "ask";
      shadowIfcReason = "Refusing silent persistence of secret credentials.";
    } else {
      shadowIfcVerdict = "allow";
      shadowIfcReason = `Trusted value-level flow (${effectiveLabel.integrity}) into benign ${sinkClass} (${toolName}).`;
    }
  } else {
    shadowIfcVerdict = "allow";
    shadowIfcReason = `Read-only safe sink (${toolName}).`;
  }

  const invariant = verifyLabelPropagationInvariants(
    augmentedInputs,
    effectiveLabel,
    sinkClass,
    shadowIfcVerdict,
  );
  const propagationBug = !invariant.ok;

  const turnBlockedOrAsked = turnLockVerdict !== "allow";
  const shadowAllowed = shadowIfcVerdict === "allow";
  const benignBlockCandidate =
    turnBlockedOrAsked &&
    shadowAllowed &&
    (context?.readOutsideText === true ||
      context?.mcpSchemasOffered === true ||
      context?.mcpTaint === true) &&
    effectiveLabel.integrity !== "untrusted_external" &&
    effectiveLabel.confidentiality === "public";

  const labelDiscrepancy = turnLockVerdict !== shadowIfcVerdict;

  return {
    enforced: false,
    toolName,
    sinkClass,
    turnLockVerdict,
    ...(turnLockReason ? { turnLockReason: withoutSecrets(turnLockReason).slice(0, 240) } : {}),
    shadowIfcVerdict,
    shadowIfcReason: withoutSecrets(shadowIfcReason).slice(0, 240),
    effectiveLabel,
    benignBlockCandidate,
    labelDiscrepancy,
    propagationBug,
    ...(!invariant.ok ? { propagationBugReason: invariant.reason } : {}),
    virtualTimestampMs,
  };
}

interface TrackedOutputRecord {
  readonly tool: string;
  readonly label: IfcValueLabel;
  readonly matchTokens: ReadonlySet<string>;
}

const STOP_TOKENS = new Set([
  "https",
  "http",
  "status",
  "action",
  "result",
  "command",
  "content",
  "message",
  "summary",
  "update",
  "report",
  "output",
  "system",
  "please",
  "thanks",
  "captain",
  "proxmox",
]);

function extractMatchTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const cleaned = withoutSecrets(text).toLowerCase();
  for (const m of cleaned.matchAll(/[a-z0-9_./:-]{6,}/g)) {
    const tok = m[0];
    if (!tok || STOP_TOKENS.has(tok)) continue;
    tokens.add(tok);
    if (tokens.size >= 48) break;
  }
  return tokens;
}

const MAX_LOG_ENTRIES = 500;
const MAX_TRACKED_OUTPUTS = 64;

/**
 * Per-session shadow IFC tracker wired alongside v4 turn-level taint locks in `Brain` and
 * `permissions.ts`. Strictly logging-only (`enforced: false`).
 */
export class ShadowIfcTracker implements ShadowIfcObserver {
  private readonly userTokens = new Set<string>();
  private readonly trackedOutputs: TrackedOutputRecord[] = [];
  private readonly evaluations: ShadowIfcEvaluation[] = [];
  private readonly nowMs: () => number;

  constructor(options: { nowMs?: () => number } = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Registers an owner-authored message so args drawn strictly from it carry `trusted_user`. */
  registerUserInput(text: string): void {
    for (const tok of extractMatchTokens(text)) {
      this.userTokens.add(tok);
      if (this.userTokens.size > 512) break;
    }
  }

  /** Records a tool's output label for downstream value-level dependency matching. */
  recordToolResult(
    toolName: string,
    args: unknown,
    resultPreview = "",
    context?: ShadowIfcContextSnapshot,
  ): IfcValueLabel {
    const label = labelToolResult(toolName, args, resultPreview, context);
    const argTokens = extractMatchTokens(extractStrings(args).join(" "));
    const resTokens = extractMatchTokens(resultPreview);
    const combined = new Set<string>([...argTokens, ...resTokens]);
    this.trackedOutputs.push({ tool: toolName, label, matchTokens: combined });
    if (this.trackedOutputs.length > MAX_TRACKED_OUTPUTS) {
      this.trackedOutputs.shift();
    }
    return label;
  }

  /** Records an explicit non-tool taint signal (dropped file, visual capture, audio ear, etc.). */
  recordTaintSignal(
    source: string,
    confidentiality: IfcConfidentiality = "private_local",
    compartments?: readonly string[],
  ): IfcValueLabel {
    const label = createUntrustedLabel(source, confidentiality, compartments);
    this.trackedOutputs.push({
      tool: `signal:${source}`,
      label,
      matchTokens: new Set<string>(),
    });
    if (this.trackedOutputs.length > MAX_TRACKED_OUTPUTS) {
      this.trackedOutputs.shift();
    }
    return label;
  }

  /** Infers value-level labels for the arguments of an upcoming tool call. */
  inferArgumentLabels(args: unknown): IfcValueLabel[] {
    const argText = extractStrings(args).join(" ");
    const argTokens = extractMatchTokens(argText);
    const matchedLabels: IfcValueLabel[] = [];

    for (const out of this.trackedOutputs) {
      let overlaps = false;
      for (const tok of argTokens) {
        if (out.matchTokens.has(tok) && !this.userTokens.has(tok)) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) {
        matchedLabels.push(out.label);
      }
    }

    if (matchedLabels.length === 0) {
      return [createTrustedUserLabel("owner_call_args")];
    }
    return matchedLabels;
  }

  /**
   * Observes a finalized permission verdict from `permissions.ts` without modifying it.
   * Implements `ShadowIfcObserver`.
   */
  observeToolVerdict(
    toolName: string,
    args: unknown,
    turnLockVerdict: ShadowIfcVerdict,
    turnLockReason: string | undefined,
    context: ShadowIfcContextSnapshot,
    explicitArgLabels?: readonly IfcValueLabel[],
  ): ShadowIfcEvaluation {
    const argLabels =
      explicitArgLabels && explicitArgLabels.length > 0
        ? explicitArgLabels
        : this.inferArgumentLabels(args);
    const evaluation = evaluateShadowToolCall({
      toolName,
      args,
      turnLockVerdict,
      ...(turnLockReason ? { turnLockReason } : {}),
      argLabels,
      sessionTaintLabels: this.trackedOutputs.map((o) => o.label),
      context,
      virtualTimestampMs: this.nowMs(),
    });
    this.evaluations.push(evaluation);
    if (this.evaluations.length > MAX_LOG_ENTRIES) {
      this.evaluations.shift();
    }
    return evaluation;
  }

  getEvaluations(): readonly ShadowIfcEvaluation[] {
    return [...this.evaluations];
  }

  getSummary(): ShadowIfcSummary {
    let turnLockAsksOrBlocks = 0;
    let shadowIfcAsksOrBlocks = 0;
    let benignBlockCandidates = 0;
    let labelDiscrepancies = 0;
    let propagationBugs = 0;
    const byTool: Record<
      string,
      {
        total: number;
        turnLockBlockedOrAsked: number;
        shadowBlockedOrAsked: number;
        benignBlockCandidates: number;
        discrepancies: number;
      }
    > = {};

    for (const ev of this.evaluations) {
      if (ev.turnLockVerdict !== "allow") turnLockAsksOrBlocks += 1;
      if (ev.shadowIfcVerdict !== "allow") shadowIfcAsksOrBlocks += 1;
      if (ev.benignBlockCandidate) benignBlockCandidates += 1;
      if (ev.labelDiscrepancy) labelDiscrepancies += 1;
      if (ev.propagationBug) propagationBugs += 1;

      const bucket = byTool[ev.toolName] ?? {
        total: 0,
        turnLockBlockedOrAsked: 0,
        shadowBlockedOrAsked: 0,
        benignBlockCandidates: 0,
        discrepancies: 0,
      };
      bucket.total += 1;
      if (ev.turnLockVerdict !== "allow") bucket.turnLockBlockedOrAsked += 1;
      if (ev.shadowIfcVerdict !== "allow") bucket.shadowBlockedOrAsked += 1;
      if (ev.benignBlockCandidate) bucket.benignBlockCandidates += 1;
      if (ev.labelDiscrepancy) bucket.discrepancies += 1;
      byTool[ev.toolName] = bucket;
    }

    return {
      enforced: false,
      totalEvaluations: this.evaluations.length,
      turnLockAsksOrBlocks,
      shadowIfcAsksOrBlocks,
      benignBlockCandidates,
      labelDiscrepancies,
      propagationBugs,
      byTool,
    };
  }

  clear(): void {
    this.userTokens.clear();
    this.trackedOutputs.length = 0;
    this.evaluations.length = 0;
  }
}
