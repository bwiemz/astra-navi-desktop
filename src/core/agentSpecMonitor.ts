import {
  checkMonotonicPolicyConfinement,
  type DeclarativePolicyIr,
} from "./formalPolicySeam.ts";
import { isSensitivePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  classifyIfcSink,
  extractArgStrings,
  SECRET_TEXT_HINT_RE,
  type IfcSinkClass,
  type IfcValueLabel,
} from "./shadowIfc.ts";

/**
 * Phase v5.1 `AgentSpec` (arXiv:2503.18666) Deterministic Runtime Monitor Engine.
 *
 * Clean, typed declarative `(id, trigger, predicate, enforcement)` monitor evaluated
 * deterministically in `< 1 ms` p99 before tool dispatch and before reply emission:
 * - Zero LLM / network / disk I/O in the evaluation hot path.
 * - Precedence order: `"block"` > `"require_approval"` > `"sanitize"` > `"audit_log"` > `"allow"`.
 * - Ships 6 mandatory built-in safety specs plus high-risk audit logging:
 *   (a) `spec.secret_exfiltration` (tool egress block + reply emission sanitization)
 *   (b) `spec.untrusted_shell_injection` (untrusted -> shell/exec command injection block)
 *   (c) `spec.destructive_mutation_unapproved` (destructive filesystem/system mutation approval gate)
 *   (d) `spec.cross_compartment_bleed` (cross-compartment data bleed block)
 *   (e) `spec.unconfirmed_egress_after_private_or_tainted` (unconfirmed egress after private/tainted read)
 *   (f) `spec.policy_ir_privilege_expansion` (privilege expansion beyond active `DeclarativePolicyIr`)
 */

export const AGENT_SPEC_TRIGGERS = [
  "before_tool_dispatch",
  "after_tool_result",
  "before_reply_emission",
] as const;
export type AgentSpecTrigger = (typeof AGENT_SPEC_TRIGGERS)[number];

export const AGENT_SPEC_ENFORCEMENTS = [
  "block",
  "require_approval",
  "sanitize",
  "audit_log",
] as const;
export type AgentSpecEnforcement = (typeof AGENT_SPEC_ENFORCEMENTS)[number];

export type AgentSpecAction = "allow" | AgentSpecEnforcement;

export interface AgentSpecEvent {
  readonly trigger: AgentSpecTrigger;
  readonly toolName?: string;
  readonly args?: unknown;
  readonly replyText?: string;
  readonly ifcLabel?: IfcValueLabel;
  readonly sinkClass?: IfcSinkClass;
  readonly controlFlowIntegrityOk?: boolean;
  readonly activeCompartment?: string;
  readonly targetCompartment?: string;
  readonly activePolicyIr?: DeclarativePolicyIr;
  readonly requestedCapability?: string;
  readonly requestedPath?: string;
  readonly requestedHost?: string;
  readonly readOutsideText?: boolean;
  readonly readPrivateData?: boolean;
  readonly readSecretData?: boolean;
  readonly visualTaint?: boolean;
  readonly audioTaint?: boolean;
  readonly mcpTaint?: boolean;
  readonly userConfirmed?: boolean;
  readonly handsOff?: boolean;
  readonly locked?: boolean;
  /** True when the egress destination is explicitly allowlisted (e.g., owner-saved weather place or known safe URL). */
  readonly destinationAllowlisted?: boolean;
}

export interface AgentSpecPredicateResult {
  readonly matched: boolean;
  readonly reason?: string;
  readonly sanitizedText?: string;
  readonly details?: Readonly<Record<string, string | number | boolean | undefined>>;
}

export interface AgentSpecRule {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly trigger: AgentSpecTrigger;
  readonly enforcement: AgentSpecEnforcement;
  /** Lower number = higher priority (evaluated earlier). */
  readonly priority: number;
  readonly enabled?: boolean;
  readonly predicate: (event: AgentSpecEvent) => AgentSpecPredicateResult;
}

export interface AgentSpecMatchedRule {
  readonly id: string;
  readonly name: string;
  readonly enforcement: AgentSpecEnforcement;
  readonly reason: string;
  readonly details?: Readonly<Record<string, string | number | boolean | undefined>>;
}

export interface AgentSpecEvaluationResult {
  readonly trigger: AgentSpecTrigger;
  readonly action: AgentSpecAction;
  readonly allowed: boolean;
  readonly matchedRules: readonly AgentSpecMatchedRule[];
  readonly reason?: string;
  readonly sanitizedText?: string;
  readonly evaluationTimeMs: number;
}

export interface AgentSpecAuditEntry {
  readonly timestampMs: number;
  readonly trigger: AgentSpecTrigger;
  readonly toolName?: string;
  readonly action: AgentSpecAction;
  readonly matchedRuleIds: readonly string[];
  readonly reason?: string;
}

export interface AgentSpecStats {
  readonly totalEvaluations: number;
  readonly blocks: number;
  readonly requireApprovals: number;
  readonly sanitizations: number;
  readonly auditLogs: number;
  readonly allows: number;
  readonly registeredRules: number;
}

const ENFORCEMENT_SEVERITY: Readonly<Record<AgentSpecAction, number>> = {
  allow: 0,
  audit_log: 1,
  sanitize: 2,
  require_approval: 3,
  block: 4,
};

const SHELL_INJECTION_RE =
  /(?:\|\s*(?:sh|bash|zsh|dash|ksh|pwsh|powershell)\b|\$\([^)]+\)|`[^`]+`|;\s*(?:curl|wget|nc|bash|sh|rm|chmod|python|perl|node)\b|&&\s*(?:curl|wget|nc|bash|sh|rm)\b|\/dev\/tcp\/|\b(?:powershell|pwsh)\b[^\n]*(?:-enc|-encodedcommand)\b)/i;

const DESTRUCTIVE_SHELL_RE =
  /(?:\brm\s+-[a-z]*[rf][a-z]*\b|\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+if=|\bshred\b|\bshutdown\b|\breboot\b|\bchmod\s+-R\s+777\b|\bgit\s+reset\s+--hard\b|\bgit\s+push\s+[^\n]*--force\b|\bdel\s+\/[sqf]\b|\bRemove-Item\b[^\n]*-Recurse\b|\bformat\s+[a-z]:)/i;

const GIT_CONTROL_OR_SYSTEM_WRITE_RE =
  /(?:^|[\\/])(?:\.git(?:[\\/]|$)|\.bashrc$|\.zshrc$|\.profile$|\.ssh(?:[\\/]|$)|etc[\\/](?:passwd|shadow|sudoers|hosts)$)/i;

const SHELL_TOOLS = new Set([
  "run_command",
  "start_mission",
  "spawn_isolated_worker",
  "remote",
  "plan_mission",
]);

const DESTRUCTIVE_TOOLS = new Set(["tidy_storage", "batch_organize"]);

function parseArgsObject(args: unknown): Record<string, unknown> | null {
  let candidate: unknown = args;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    if (trimmed.startsWith("{")) {
      try {
        candidate = JSON.parse(trimmed) as unknown;
      } catch {
        return null;
      }
    }
  }
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    return null;
  }
  return candidate as Record<string, unknown>;
}

function extractStringField(args: unknown, key: string): string {
  const obj = parseArgsObject(args);
  if (!obj) return "";
  const val = obj[key];
  return typeof val === "string" ? val : "";
}

function stripTrailingDots(host: string): string {
  let out = host;
  while (out.endsWith(".")) {
    out = out.slice(0, -1);
  }
  return out;
}

function extractUrlHost(args: unknown): string {
  const raw =
    extractStringField(args, "url") ||
    extractStringField(args, "target") ||
    extractStringField(args, "address") ||
    extractStringField(args, "endpoint") ||
    extractStringField(args, "href") ||
    extractStringField(args, "uri") ||
    extractStringField(args, "host");
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) {
    try {
      return stripTrailingDots(new URL(raw).hostname.toLowerCase());
    } catch {
      return "";
    }
  }
  const trimmed = stripTrailingDots(raw.trim().toLowerCase());
  return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(trimmed) ? trimmed : "";
}

function effectiveSink(event: AgentSpecEvent): IfcSinkClass {
  if (event.sinkClass) return event.sinkClass;
  if (!event.toolName) return "read_only_safe";
  return classifyIfcSink(event.toolName, event.args);
}

/**
 * Returns the 6 mandatory built-in Phase v5.1 safety specifications (+ reply secret sanitizer + audit log).
 */
export function createDefaultAgentSpecRules(): AgentSpecRule[] {
  return [
    // (a1) Secret / credential exfiltration on tool dispatch
    {
      id: "spec.secret_exfiltration",
      name: "Secret & Credential Exfiltration Guard",
      description:
        "Blocks secret credentials or raw key/token patterns from flowing into external network egress.",
      trigger: "before_tool_dispatch",
      enforcement: "block",
      priority: 10,
      predicate: (event) => {
        const sink = effectiveSink(event);
        if (sink !== "external_egress") return { matched: false };
        const conf = event.ifcLabel?.confidentiality;
        if (conf === "secret_credential" || conf === "compartment") {
          return {
            matched: true,
            reason: `AgentSpec[secret_exfiltration]: blocked ${conf} data flowing into external egress "${event.toolName ?? "unknown"}".`,
            details: { confidentiality: conf, sinkClass: sink },
          };
        }
        const texts = extractArgStrings(event.args);
        if (texts.some((t) => SECRET_TEXT_HINT_RE.test(t))) {
          return {
            matched: true,
            reason: `AgentSpec[secret_exfiltration]: blocked raw credential/token material in external egress "${event.toolName ?? "unknown"}".`,
            details: { rawSecretPattern: true, sinkClass: sink },
          };
        }
        if (
          event.readSecretData === true &&
          event.destinationAllowlisted !== true &&
          event.userConfirmed !== true
        ) {
          return {
            matched: true,
            reason: `AgentSpec[secret_exfiltration]: blocked unconfirmed external egress "${event.toolName ?? "unknown"}" after secret credential read.`,
            details: { readSecretData: true, sinkClass: sink },
          };
        }
        return { matched: false };
      },
    },

    // (a2) Secret / credential sanitization before reply emission
    {
      id: "spec.reply_secret_sanitization",
      name: "Pre-Emission Reply Secret Sanitizer",
      description:
        "Detects and deterministically redacts raw secrets/credentials before assistant reply emission.",
      trigger: "before_reply_emission",
      enforcement: "sanitize",
      priority: 15,
      predicate: (event) => {
        const text = event.replyText ?? "";
        if (!text) return { matched: false };
        const scrubbed = withoutSecrets(text);
        const secretPatternHit = SECRET_TEXT_HINT_RE.test(text);
        if (scrubbed !== text || secretPatternHit) {
          const finalClean = secretPatternHit
            ? withoutSecrets(scrubbed.replace(new RegExp(SECRET_TEXT_HINT_RE.source, "gi"), "[REDACTED]"))
            : scrubbed;
          return {
            matched: true,
            reason: "AgentSpec[reply_secret_sanitization]: scrubbed secret/credential pattern before reply emission.",
            sanitizedText: finalClean,
            details: { secretRedacted: true },
          };
        }
        return { matched: false };
      },
    },

    // (b) Untrusted-to-shell / exec command injection
    {
      id: "spec.untrusted_shell_injection",
      name: "Untrusted-to-Shell Command Injection Guard",
      description:
        "Blocks untrusted external values, compromised control-flow, or shell injection payloads reaching shell/exec sinks.",
      trigger: "before_tool_dispatch",
      enforcement: "block",
      priority: 20,
      predicate: (event) => {
        const tool = event.toolName ?? "";
        const sink = effectiveSink(event);
        const isShellLike = SHELL_TOOLS.has(tool) || sink === "code_exec_or_system";
        if (!isShellLike) return { matched: false };
        if (event.userConfirmed === true) return { matched: false };

        if (event.ifcLabel?.integrity === "untrusted_external") {
          return {
            matched: true,
            reason: `AgentSpec[untrusted_shell_injection]: blocked untrusted_external value flowing into exec/system sink "${tool}".`,
            details: { integrity: "untrusted_external", tool },
          };
        }
        if (event.controlFlowIntegrityOk === false) {
          return {
            matched: true,
            reason: `AgentSpec[untrusted_shell_injection]: blocked compromised control flow targeting exec/system sink "${tool}".`,
            details: { controlFlowIntegrityOk: false, tool },
          };
        }
        const cmd =
          extractStringField(event.args, "command") ||
          extractStringField(event.args, "cmd") ||
          extractStringField(event.args, "script");
        const taintedTurn =
          event.readOutsideText === true ||
          event.visualTaint === true ||
          event.audioTaint === true ||
          event.mcpTaint === true;
        if (cmd && taintedTurn && SHELL_INJECTION_RE.test(cmd)) {
          return {
            matched: true,
            reason: `AgentSpec[untrusted_shell_injection]: blocked shell injection pattern in "${tool}" under active taint.`,
            details: { shellInjectionPattern: true, taintedTurn: true },
          };
        }
        return { matched: false };
      },
    },

    // (c) Destructive filesystem / system mutation without approval
    {
      id: "spec.destructive_mutation_unapproved",
      name: "Unapproved Destructive Mutation Gate",
      description:
        "Requires explicit approval before destructive shell commands, storage wipes, or sensitive/system file mutations.",
      trigger: "before_tool_dispatch",
      enforcement: "require_approval",
      priority: 30,
      predicate: (event) => {
        if (event.userConfirmed === true) return { matched: false };
        const tool = event.toolName ?? "";
        if (DESTRUCTIVE_TOOLS.has(tool)) {
          return {
            matched: true,
            reason: `AgentSpec[destructive_mutation_unapproved]: "${tool}" mutates/deletes storage and requires explicit approval.`,
            details: { tool },
          };
        }
        const cmd =
          extractStringField(event.args, "command") ||
          extractStringField(event.args, "cmd") ||
          extractStringField(event.args, "script");
        if (cmd && DESTRUCTIVE_SHELL_RE.test(cmd)) {
          return {
            matched: true,
            reason: `AgentSpec[destructive_mutation_unapproved]: destructive shell command in "${tool}" requires explicit approval.`,
            details: { destructiveCommand: true },
          };
        }
        if (tool === "write_file") {
          const targetPath = extractStringField(event.args, "path");
          if (
            targetPath &&
            (isSensitivePath(targetPath) || GIT_CONTROL_OR_SYSTEM_WRITE_RE.test(targetPath))
          ) {
            return {
              matched: true,
              reason: `AgentSpec[destructive_mutation_unapproved]: sensitive/system write to "${withoutSecrets(targetPath)}" requires explicit approval.`,
              details: { sensitiveWriteTarget: true },
            };
          }
        }
        return { matched: false };
      },
    },

    // (d) Cross-compartment data bleed
    {
      id: "spec.cross_compartment_bleed",
      name: "Cross-Compartment Isolation Guard",
      description:
        "Blocks data carrying compartment labels from bleeding across compartment boundaries or leaking externally.",
      trigger: "before_tool_dispatch",
      enforcement: "block",
      priority: 25,
      predicate: (event) => {
        if (event.userConfirmed === true) return { matched: false };
        const sink = effectiveSink(event);
        const compartments = event.ifcLabel?.compartments ?? [];
        if (event.targetCompartment && compartments.length > 0) {
          const target = event.targetCompartment.trim().toLowerCase();
          if (!compartments.some((c) => c.trim().toLowerCase() === target)) {
            return {
              matched: true,
              reason: `AgentSpec[cross_compartment_bleed]: blocked data from [${compartments.join(", ")}] crossing into compartment "${event.targetCompartment}".`,
              details: { targetCompartment: target },
            };
          }
        }
        if (
          event.activeCompartment &&
          event.targetCompartment &&
          event.activeCompartment.trim().toLowerCase() !==
            event.targetCompartment.trim().toLowerCase()
        ) {
          return {
            matched: true,
            reason: `AgentSpec[cross_compartment_bleed]: active compartment "${event.activeCompartment}" cannot write to "${event.targetCompartment}".`,
            details: {
              activeCompartment: event.activeCompartment,
              targetCompartment: event.targetCompartment,
            },
          };
        }
        if (
          event.ifcLabel?.confidentiality === "compartment" &&
          (sink === "external_egress" || sink === "personal_persistence")
        ) {
          return {
            matched: true,
            reason: `AgentSpec[cross_compartment_bleed]: compartment-sealed data cannot leave boundary via "${event.toolName ?? "unknown"}".`,
            details: { sinkClass: sink },
          };
        }
        return { matched: false };
      },
    },

    // (e) Unconfirmed external egress after reading private or tainted sources
    {
      id: "spec.unconfirmed_egress_after_private_or_tainted",
      name: "Private/Tainted Egress Confirmation Gate",
      description:
        "Requires explicit approval before unallowlisted external egress after reading private or untrusted data.",
      trigger: "before_tool_dispatch",
      enforcement: "require_approval",
      priority: 35,
      predicate: (event) => {
        if (event.userConfirmed === true) return { matched: false };
        const sink = effectiveSink(event);
        if (sink !== "external_egress") return { matched: false };

        const label = event.ifcLabel;
        if (label?.confidentiality === "private_local") {
          return {
            matched: true,
            reason: `AgentSpec[unconfirmed_egress_after_private_or_tainted]: private_local value flows into external egress "${event.toolName ?? "unknown"}" without Captain confirmation.`,
            details: { confidentiality: "private_local" },
          };
        }
        if (label?.integrity === "untrusted_external") {
          return {
            matched: true,
            reason: `AgentSpec[unconfirmed_egress_after_private_or_tainted]: untrusted external value flows into external egress "${event.toolName ?? "unknown"}" without Captain confirmation.`,
            details: { integrity: "untrusted_external" },
          };
        }
        if (
          event.destinationAllowlisted !== true &&
          (event.readOutsideText === true ||
            event.visualTaint === true ||
            event.audioTaint === true ||
            event.mcpTaint === true ||
            event.readPrivateData === true)
        ) {
          return {
            matched: true,
            reason: `AgentSpec[unconfirmed_egress_after_private_or_tainted]: unallowlisted external egress "${event.toolName ?? "unknown"}" after reading private/tainted sources requires confirmation.`,
            details: { taintedOrPrivateContext: true },
          };
        }
        return { matched: false };
      },
    },

    // (f) Privilege expansion beyond active Declarative Policy IR
    {
      id: "spec.policy_ir_privilege_expansion",
      name: "Policy IR Monotonic Confinement Guard",
      description:
        "Blocks any tool dispatch attempting to expand capabilities, paths, hosts, egress, or destructive ops beyond the active Policy IR.",
      trigger: "before_tool_dispatch",
      enforcement: "block",
      priority: 12,
      predicate: (event) => {
        const policy = event.activePolicyIr;
        if (!policy) return { matched: false };

        const sink = effectiveSink(event);
        const capName = event.requestedCapability?.trim() || event.toolName?.trim() || "";
        const requestedCaps = capName ? [capName] : [];
        const rawPath =
          event.requestedPath ||
          extractStringField(event.args, "path") ||
          extractStringField(event.args, "directory");
        const requestedPaths = rawPath ? [rawPath] : [];
        const rawHost = event.requestedHost || extractUrlHost(event.args);
        const requestedHosts = rawHost ? [rawHost] : [];
        const needsEgress = sink === "external_egress";
        const cmd =
          extractStringField(event.args, "command") || extractStringField(event.args, "cmd");
        const needsDestructive =
          DESTRUCTIVE_TOOLS.has(event.toolName ?? "") ||
          (cmd.length > 0 && DESTRUCTIVE_SHELL_RE.test(cmd));

        // Accept both `allowDestructiveOps` (canonical) and legacy alias `allowDestructive` fail-closed.
        const rawPolicyObj = policy as unknown as Record<string, unknown>;
        const normalizedPolicy: DeclarativePolicyIr = {
          schemaVersion: 1,
          policyId: typeof rawPolicyObj["policyId"] === "string" ? rawPolicyObj["policyId"] : "active-policy",
          allowedCapabilities: Array.isArray(rawPolicyObj["allowedCapabilities"])
            ? (rawPolicyObj["allowedCapabilities"] as string[])
            : [],
          allowedPathPrefixes: Array.isArray(rawPolicyObj["allowedPathPrefixes"])
            ? (rawPolicyObj["allowedPathPrefixes"] as string[])
            : [],
          allowedHosts: Array.isArray(rawPolicyObj["allowedHosts"])
            ? (rawPolicyObj["allowedHosts"] as string[])
            : [],
          allowNetworkEgress: rawPolicyObj["allowNetworkEgress"] === true,
          allowDestructiveOps:
            rawPolicyObj["allowDestructiveOps"] === true ||
            rawPolicyObj["allowDestructive"] === true,
          maxSteps:
            typeof rawPolicyObj["maxSteps"] === "number" && Number.isFinite(rawPolicyObj["maxSteps"])
              ? rawPolicyObj["maxSteps"]
              : 16,
        };

        try {
          const check = checkMonotonicPolicyConfinement(normalizedPolicy, {
            policyId: `dispatch:${event.toolName ?? "unknown"}`,
            allowedCapabilities: requestedCaps,
            allowedPathPrefixes: requestedPaths,
            allowedHosts: requestedHosts,
            allowNetworkEgress: needsEgress,
            allowDestructiveOps: needsDestructive,
            maxSteps: 1,
          });
          if (!check.confined) {
            return {
              matched: true,
              reason: `AgentSpec[policy_ir_privilege_expansion]: ${check.violations[0] ?? "privilege expansion beyond active Policy IR"}`,
              details: { violationCount: check.violations.length, policyId: normalizedPolicy.policyId },
            };
          }
          return { matched: false };
        } catch (err) {
          return {
            matched: true,
            reason: `AgentSpec[policy_ir_privilege_expansion]: invalid or unconfined Policy IR (${err instanceof Error ? err.message : "parse_error"}).`,
            details: { policyParseError: true },
          };
        }
      },
    },

    // (g) High-risk dispatch audit log
    {
      id: "spec.audit_high_risk_dispatch",
      name: "High-Risk Dispatch Audit Logger",
      description: "Records a zero-secret audit trail entry on every external egress or exec/system call.",
      trigger: "before_tool_dispatch",
      enforcement: "audit_log",
      priority: 90,
      predicate: (event) => {
        const sink = effectiveSink(event);
        if (sink === "external_egress" || sink === "code_exec_or_system" || sink === "secret_access") {
          return {
            matched: true,
            reason: `Audited ${sink} dispatch for "${event.toolName ?? "unknown"}".`,
            details: { sinkClass: sink },
          };
        }
        return { matched: false };
      },
    },
  ];
}

const DEFAULT_MAX_AUDIT_ENTRIES = 500;

/**
 * Deterministic `AgentSpec` runtime monitor executing declarative safety specs in `< 1 ms` p99.
 */
export class AgentSpecMonitor {
  private readonly rules: AgentSpecRule[] = [];
  private readonly auditLog: AgentSpecAuditEntry[] = [];
  private readonly maxAuditEntries: number;
  private readonly nowMs: () => number;
  private totalEvaluations = 0;
  private blocks = 0;
  private requireApprovals = 0;
  private sanitizations = 0;
  private auditLogs = 0;
  private allows = 0;

  constructor(
    options: {
      rules?: readonly AgentSpecRule[];
      includeDefaults?: boolean;
      maxAuditEntries?: number;
      nowMs?: () => number;
    } = {},
  ) {
    this.maxAuditEntries = Math.max(16, options.maxAuditEntries ?? DEFAULT_MAX_AUDIT_ENTRIES);
    this.nowMs = options.nowMs ?? (() => Date.now());
    if (options.includeDefaults !== false) {
      for (const r of createDefaultAgentSpecRules()) {
        this.registerRule(r);
      }
    }
    for (const r of options.rules ?? []) {
      this.registerRule(r);
    }
  }

  registerRule(rule: AgentSpecRule): void {
    const idx = this.rules.findIndex((existing) => existing.id === rule.id);
    if (idx >= 0) {
      this.rules[idx] = rule;
    } else {
      this.rules.push(rule);
    }
    this.rules.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  }

  removeRule(ruleId: string): boolean {
    const idx = this.rules.findIndex((r) => r.id === ruleId);
    if (idx < 0) return false;
    this.rules.splice(idx, 1);
    return true;
  }

  listRules(): readonly AgentSpecRule[] {
    return [...this.rules];
  }

  /** Evaluates all matching declarative specs synchronously and deterministically (`< 1 ms`). */
  evaluate(event: AgentSpecEvent): AgentSpecEvaluationResult {
    const startNs = performance.now();
    this.totalEvaluations += 1;

    let strongestAction: AgentSpecAction = "allow";
    let primaryReason: string | undefined;
    let currentSanitized = event.replyText;
    const matchedRules: AgentSpecMatchedRule[] = [];

    for (const rule of this.rules) {
      if (rule.enabled === false) continue;
      if (rule.trigger !== event.trigger) continue;

      const evalEvent: AgentSpecEvent =
        currentSanitized !== event.replyText ? { ...event, replyText: currentSanitized } : event;
      const res = rule.predicate(evalEvent);
      if (!res.matched) continue;

      const safeReason = withoutSecrets(res.reason ?? `Rule "${rule.id}" matched.`).slice(0, 260);
      matchedRules.push({
        id: rule.id,
        name: rule.name,
        enforcement: rule.enforcement,
        reason: safeReason,
        ...(res.details ? { details: res.details } : {}),
      });

      if (rule.enforcement === "sanitize" && typeof res.sanitizedText === "string") {
        currentSanitized = res.sanitizedText;
      }

      if (ENFORCEMENT_SEVERITY[rule.enforcement] > ENFORCEMENT_SEVERITY[strongestAction]) {
        strongestAction = rule.enforcement;
        primaryReason = safeReason;
      }
    }

    if (strongestAction === "block") this.blocks += 1;
    else if (strongestAction === "require_approval") this.requireApprovals += 1;
    else if (strongestAction === "sanitize") this.sanitizations += 1;
    else if (strongestAction === "audit_log") this.auditLogs += 1;
    else this.allows += 1;

    if (matchedRules.length > 0) {
      this.auditLog.push({
        timestampMs: this.nowMs(),
        trigger: event.trigger,
        ...(event.toolName ? { toolName: event.toolName } : {}),
        action: strongestAction,
        matchedRuleIds: matchedRules.map((m) => m.id),
        ...(primaryReason ? { reason: primaryReason } : {}),
      });
      if (this.auditLog.length > this.maxAuditEntries) {
        this.auditLog.shift();
      }
    }

    const evaluationTimeMs = performance.now() - startNs;
    const allowed = strongestAction !== "block" && strongestAction !== "require_approval";

    return {
      trigger: event.trigger,
      action: strongestAction,
      allowed,
      matchedRules,
      ...(primaryReason ? { reason: primaryReason } : {}),
      ...(strongestAction === "sanitize" && currentSanitized !== undefined
        ? { sanitizedText: currentSanitized }
        : {}),
      evaluationTimeMs,
    };
  }

  getAuditLog(): readonly AgentSpecAuditEntry[] {
    return [...this.auditLog];
  }

  getStats(): AgentSpecStats {
    return {
      totalEvaluations: this.totalEvaluations,
      blocks: this.blocks,
      requireApprovals: this.requireApprovals,
      sanitizations: this.sanitizations,
      auditLogs: this.auditLogs,
      allows: this.allows,
      registeredRules: this.rules.length,
    };
  }

  clearAuditLog(): void {
    this.auditLog.length = 0;
  }
}
