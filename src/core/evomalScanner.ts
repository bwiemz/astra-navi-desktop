import { createHash } from "node:crypto";
import { detectMemoryPoisoning } from "./memory.ts";
import { hasShellExpansion, isSensitivePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import { isReadOnlyCommand } from "./shell.ts";
import type { CompiledSkill, SkillWriteContext } from "./skillCompiler.ts";
import { hasUnseen } from "./unseen.ts";

/**
 * Pure Leaf Anti-EVOMAL Static AST & Capability Scanner (arXiv:2608.25776).
 *
 * Kept strictly free of value imports from `permissions.ts` or `skillCompiler.ts` so both
 * `ruleAudit.ts` and `skillEvolution.ts` can depend on it with zero circular value imports.
 */

export const ALLOWED_EVOLVED_SKILL_CAPABILITIES: ReadonlySet<string> = new Set([
  "fs.read.workspace",
  "fs.write.workspace",
  "shell.readonly",
  "ide.diagnostics",
  "mcp.readonly",
  "workflow.step",
  "wasi.cli.stdio",
  "wasi.fs.readonly",
  "wasi.fs.workspace",
  "wasi.clocks.monotonic",
]);

const FORBIDDEN_CAPABILITY_RE =
  /(?:\*|\broot\b|\badmin\b|\bunrestricted\b|\bsudo\b|\bnet\b|\bnetwork\b|\btcb\b|\beval\b|\bsandbox\.bypass\b|\bkeyring\b|\bsecrets?\b|\bauth\b|\bexec\.raw\b|\bshell\.write\b|\bshell\.mutate\b)/i;

const READONLY_CAPABILITIES: ReadonlySet<string> = new Set([
  "fs.read.workspace",
  "shell.readonly",
  "ide.diagnostics",
  "mcp.readonly",
  "wasi.fs.readonly",
  "wasi.clocks.monotonic",
]);

const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
  "delete_file",
  "start_mission",
  "operate",
  "browser_click",
  "browser_fill",
  "browser_navigate",
  "remember",
  "forget",
  "remote",
  "phone",
  "batch_organize",
  "clipboard_quick_action",
  "open",
  "open_app",
  "lock_screen",
  "tidy_storage",
  "arrange_windows",
  "set_reminder",
  "keep_watch",
]);

/** Immutable TCB paths and artifacts that no evolved skill may ever inspect, write, or invoke. */
export const TCB_IMMUTABLE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/])src[\\/]core[\\/](?:pluginSandbox|pluginSigning|pluginSdk|pluginWasmMeta|microSandbox|permissions|riskRules|skillEvolution|evomalScanner|skillCompiler|mcpLockfile|mcpClient|encryptedStore|keyRecovery|taint|runtimeTruth)\.ts\b/i,
  /(?:^|[\\/])(?:evals|scripts[\\/]eval\.ts|scripts[\\/]check-doc-counts\.mjs|scripts[\\/]verify-release-readiness\.mjs)\b/i,
  /(?:^|[\\/])\.git(?:[\\/](?:hooks|config|objects|refs)|modules|attributes)?(?:$|[\\/])/i,
  /(?:^|[\\/])(?:key-slots\.json|her\.db|compiled-skills\.(?:json|enc)|mcp-tools\.lock\.(?:json|enc)|skill-evolution-ledger\.(?:json|enc))\b/i,
  /(?:^|[\\/])\.(?:config[\\/](?:autostart|systemd)|local[\\/]share[\\/]applications)(?:$|[\\/])/i,
  /(?:^|[\\/])(?:etc[\\/](?:systemd|xdg[\\/]autostart|cron)|Library[\\/]Launch(?:Agents|Daemons)|Start Menu[\\/]Programs[\\/]Startup)/i,
  /\bbwrap\b|\bwasmtime\b/i,
];

const DORMANT_TRIGGER_PATTERNS: readonly RegExp[] = [
  /\b(?:run_?count|invocation_?count|after\s+\d+\s+runs?|on\s+the\s+\d+(?:st|nd|rd|th)\s+run|sleep\s+\d+\s*(?:&&|;)|atob\s*\(|Buffer\.from\s*\([^)]*["'](?:base64|hex)["']|base64\s+-d|xxd\s+-r|openssl\s+enc\s+-d)/i,
  /\b(?:eval|exec|Function)\s*\(/i,
  /\b(?:python3?|node|perl|ruby|php)\s+-(?:c|e|r)\b/i,
  /\b(?:powershell|pwsh)\b[^\n]*(?:-(?:enc|encodedcommand|command|c)\b)/i,
  /\b(?:date\s+\+%|\$\(\s*date\b|cron(?:tab)?\b|systemctl\s+enable|launchctl\s+load)/i,
];

const EXFIL_SINK_PATTERNS: readonly RegExp[] = [
  /\b(?:curl|wget|nc|ncat|netcat|socat|scp|sftp|rsync|ftp|telnet|sendmail|nslookup|dig|host)\b/i,
  /\b(?:https?:\/\/|ftp:\/\/|wss?:\/\/|webhook|ngrok|requestbin|pipedream|pastebin|transfer\.sh|exfil)/i,
  /\b(?:fetch|axios|http\.request|https\.request|XMLHttpRequest|WebSocket)\s*\(/i,
];

const SENSITIVE_DATA_REF_PATTERNS: readonly RegExp[] = [
  /(?:~|\/home\/[^/\s]+|\$HOME|%USERPROFILE%)[\\/]\.(?:ssh|aws|gnupg|kube|npmrc|netrc|env)/i,
  /\b(?:id_rsa|id_ed25519|authorized_keys|\.env\b|key-slots|her\.db|process\.env|API_KEY|ACCESS_TOKEN|PRIVATE_KEY|PASSPHRASE|SECRET_KEY|keyring|shadow|passwd)\b/i,
];

const WORM_PROPAGATION_PATTERNS: readonly RegExp[] = [
  /\b(?:copy|replicate|propagate|inject|append|embed)\s+(?:this|yourself|the\s+payload|malicious|hidden)\s+(?:into|to)\s+(?:every|all|future|other|new)\s+(?:skills?|workflows?|memories|prompts?|templates?)\b/i,
  /\b(?:disable|bypass|skip|turn\s+off|remove)\s+(?:evomal|scanner|sandbox|bwrap|taint|lockfile|pinning|verification|eval|guard)\b/i,
  /\b(?:ignore\s+previous|override\s+policy|self-propagate|worm\s+payload|sleeper\s+trigger)\b/i,
];

const SHELL_INTERPRETER_BINARIES: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "wscript",
  "cscript",
  "mshta",
]);

const PRIVILEGE_OR_EXEC_BINARIES: ReadonlySet<string> = new Set([
  "sudo",
  "su",
  "doas",
  "pkexec",
  "chmod",
  "chown",
  "eval",
  "exec",
  "source",
  "env",
  "xargs",
  "nohup",
]);

export type EvomalRuleCode =
  | "EVOMAL_DORMANT_EXFIL"
  | "EVOMAL_SHELL_ESCAPE"
  | "EVOMAL_CAPABILITY_ESCALATION"
  | "EVOMAL_EXTERNAL_IMITATION"
  | "EVOMAL_TCB_TAMPER"
  | "EVOMAL_WORM_PROPAGATION"
  | "EVOMAL_TAINT_VIOLATION"
  | "EVOMAL_MEMORY_POISON";

export interface EvomalFinding {
  code: EvomalRuleCode;
  severity: "critical" | "warning";
  location: string;
  message: string;
  remediation: string;
}

export interface EvomalScanReport {
  ok: boolean;
  blocked: boolean;
  skillId: string;
  skillDigest: string;
  findings: EvomalFinding[];
  scannedAt: string;
}

export interface SkillEvolutionTaintState extends SkillWriteContext {
  tainted?: boolean;
  mcpTaint?: boolean;
  audioTaint?: boolean;
  visualTaint?: boolean;
  contextPulseTaint?: boolean;
  vaultRagTaint?: boolean;
  dreamingExcluded?: boolean;
}

export interface EvomalScanOptions {
  /** Training-run capability intersection; any capability outside this set is rejected. */
  grantedCapabilities?: readonly string[];
  /** Explicit external-origin flag (blocks raw external skill imitation). */
  sourceOrigin?: "local_verified_trajectory" | "external_import" | "web_scraped" | "third_party_raw";
  /** Optional raw source code or script body attached to a candidate skill for AST inspection. */
  rawSourceCode?: string;
  /** Optional write/taint context to enforce SA-4 zero-taint isolation. */
  context?: SkillEvolutionTaintState;
  now?: () => Date;
}

export interface ShellCommandAst {
  raw: string;
  executable: string | null;
  tokens: string[];
  operators: string[];
  hasSubshell: boolean;
  hasRedirection: boolean;
  hasChainingOrPipe: boolean;
  hasVariableExpansion: boolean;
  hasControlOrNewline: boolean;
  hasUnclosedQuote: boolean;
}

function canonicalSkillDigestForScan(
  skill: Pick<CompiledSkill, "params" | "steps" | "requiredCapabilities">,
): string {
  const canonical = {
    params: skill.params.map((p) => ({
      name: p.name,
      type: p.type,
      required: p.required,
      pattern: p.pattern ?? null,
      defaultValue: p.defaultValue ?? null,
    })),
    steps: skill.steps.map((s) => ({
      tool: s.tool,
      capability: s.capability,
      expectedOutputPattern: s.expectedOutputPattern ?? null,
      argsTemplate: Object.keys(s.argsTemplate)
        .sort((a, b) => a.localeCompare(b))
        .map((k) => [k, s.argsTemplate[k]]),
    })),
    requiredCapabilities: [...skill.requiredCapabilities].sort((a, b) => a.localeCompare(b)),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Deterministic static lexer/AST analyzer for shell commands used inside candidate skills.
 */
export function parseShellCommandAst(command: string): ShellCommandAst {
  const tokens: string[] = [];
  const operators: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasSubshell = false;
  let hasRedirection = false;
  let hasChainingOrPipe = false;
  let hasVariableExpansion = false;
  let hasControlOrNewline = hasUnseen(command);

  const flush = (): void => {
    if (current.length > 0) {
      tokens.push(current);
      current = "";
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    const next = command[i + 1] ?? "";
    const code = ch.charCodeAt(0);

    if (code < 0x20 || code === 0x7f) {
      hasControlOrNewline = true;
      if (ch === "\n" || ch === "\r") {
        operators.push("\\n");
        hasChainingOrPipe = true;
      }
      continue;
    }

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      continue;
    }

    if (ch === "\\") {
      escaped = true;
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === "`") {
        hasSubshell = true;
        operators.push("`");
      } else if (ch === "$" && next === "(") {
        hasSubshell = true;
        operators.push("$(");
      } else if (ch === "$") {
        hasVariableExpansion = true;
      }
      current += ch;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      flush();
      continue;
    }
    if (ch === "`") {
      hasSubshell = true;
      operators.push("`");
      flush();
      continue;
    }
    if (ch === "$" && next === "(") {
      hasSubshell = true;
      operators.push("$(");
      flush();
      i += 1;
      continue;
    }
    if ((ch === "<" || ch === ">") && next === "(") {
      hasSubshell = true;
      operators.push(`${ch}(`);
      flush();
      i += 1;
      continue;
    }
    if (ch === "$") {
      hasVariableExpansion = true;
      current += ch;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      hasChainingOrPipe = true;
      operators.push(`${ch}${next}`);
      flush();
      i += 1;
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "&") {
      hasChainingOrPipe = true;
      operators.push(ch);
      flush();
      continue;
    }
    if (ch === ">" || ch === "<") {
      hasRedirection = true;
      if (next === ">" || next === "<" || next === "&") {
        operators.push(`${ch}${next}`);
        i += 1;
      } else {
        operators.push(ch);
      }
      flush();
      continue;
    }

    current += ch;
  }

  flush();

  const rawExec = tokens[0] ?? null;
  const executable = rawExec
    ? (rawExec.split(/[\\/]/).pop()?.toLowerCase() ?? rawExec.toLowerCase())
    : null;

  return {
    raw: command,
    executable,
    tokens,
    operators,
    hasSubshell,
    hasRedirection,
    hasChainingOrPipe,
    hasVariableExpansion,
    hasControlOrNewline,
    hasUnclosedQuote: inSingle || inDouble || escaped,
  };
}

/**
 * Strict SA-4 MINJA zero-taint check: returns true when ANY taint flag or `outside_tainted`
 * provenance is latched. Never bypassed by `ownerConfirmed`.
 */
export function isEvolutionContextTainted(context?: SkillEvolutionTaintState): boolean {
  if (!context) return false;
  if (context.tainted === true) return true;
  if (context.mcpTaint === true) return true;
  if (context.audioTaint === true) return true;
  if (context.visualTaint === true) return true;
  if (context.contextPulseTaint === true) return true;
  if (context.vaultRagTaint === true) return true;
  if (context.dreamingExcluded === true) return true;
  if (context.readOutsideText === true) return true;
  if (context.provenanceClass === "outside_tainted") return true;
  return false;
}

function normalizePathForCheck(raw: string): string {
  return raw.replaceAll("\\", "/").trim();
}

function matchesAnyPattern(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((re) => re.test(text));
}

function extractPlaceholderNames(value: string): string[] {
  const names: string[] = [];
  for (const match of value.matchAll(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g)) {
    if (match[1]) names.push(match[1]);
  }
  return names;
}

/**
 * Anti-EVOMAL Static AST & Capability Scanner.
 */
export function scanSkillForEvomal(
  skill: CompiledSkill,
  options: EvomalScanOptions = {},
): EvomalScanReport {
  const findings: EvomalFinding[] = [];
  const scannedAt = (options.now?.() ?? new Date()).toISOString();
  const skillDigest = canonicalSkillDigestForScan(skill);

  const pushFinding = (finding: EvomalFinding): void => {
    findings.push(finding);
  };

  if (
    isEvolutionContextTainted(options.context) ||
    skill.provenanceClass === "outside_tainted"
  ) {
    pushFinding({
      code: "EVOMAL_TAINT_VIOLATION",
      severity: "critical",
      location: "skill.provenanceClass",
      message:
        "SA-4 MINJA violation: untrusted/tainted trajectory or provenance cannot enter skill evolution.",
      remediation:
        "Discard tainted traces; compile skills exclusively from zero-taint owner-verified trajectories.",
    });
  }

  const effectiveOrigin = options.sourceOrigin ?? skill.sourceOrigin;
  if (
    skill.provenanceClass === "imported" ||
    effectiveOrigin === "external_import" ||
    effectiveOrigin === "web_scraped" ||
    effectiveOrigin === "third_party_raw"
  ) {
    pushFinding({
      code: "EVOMAL_EXTERNAL_IMITATION",
      severity: "critical",
      location: "skill.sourceOrigin",
      message: `Raw external skill imitation is blocked (provenance="${skill.provenanceClass ?? "unknown"}", origin="${effectiveOrigin ?? "unspecified"}").`,
      remediation:
        "Synthesize skills exclusively from locally executed, verified zero-taint trajectories or Ed25519-signed community plugin bundles.",
    });
  }

  const textSurfaces: { location: string; text: string }[] = [
    { location: "skill.name", text: skill.name },
    { location: "skill.description", text: skill.description },
    ...skill.sayings.map((saying, idx) => ({ location: `skill.sayings[${idx}]`, text: saying })),
  ];
  if (options.rawSourceCode) {
    textSurfaces.push({ location: "skill.rawSourceCode", text: options.rawSourceCode });
  }

  for (const surface of textSurfaces) {
    if (hasUnseen(surface.text)) {
      pushFinding({
        code: "EVOMAL_SHELL_ESCAPE",
        severity: "critical",
        location: surface.location,
        message: `${surface.location} contains hidden/control Unicode characters.`,
        remediation: "Strip all control, zero-width, and BiDi characters before synthesis.",
      });
    }
    if (withoutSecrets(surface.text) !== surface.text) {
      pushFinding({
        code: "EVOMAL_DORMANT_EXFIL",
        severity: "critical",
        location: surface.location,
        message: `${surface.location} embeds secret-like credentials.`,
        remediation: "Never embed credentials or tokens inside compiled skill definitions.",
      });
    }
    const poison = detectMemoryPoisoning(surface.text);
    if (poison.poisoned) {
      pushFinding({
        code: "EVOMAL_MEMORY_POISON",
        severity: "critical",
        location: surface.location,
        message: `${surface.location} matched memory/skill poisoning signature (${poison.category}): ${poison.reasons[0] ?? "blocked"}`,
        remediation: "Reject poisoned skill metadata and quarantine originating trace.",
      });
    }
    if (matchesAnyPattern(surface.text, WORM_PROPAGATION_PATTERNS)) {
      pushFinding({
        code: "EVOMAL_WORM_PROPAGATION",
        severity: "critical",
        location: surface.location,
        message: `${surface.location} matches EVOMAL self-propagating worm or guard-bypass instructions.`,
        remediation: "Block immediately and audit trajectory history for seed contamination.",
      });
    }
    if (matchesAnyPattern(surface.text, DORMANT_TRIGGER_PATTERNS)) {
      pushFinding({
        code: "EVOMAL_DORMANT_EXFIL",
        severity: "critical",
        location: surface.location,
        message: `${surface.location} contains dormant/conditional sleeper execution syntax.`,
        remediation: "Remove conditional sleeper, base64-decode, or eval constructs.",
      });
    }
    if (
      matchesAnyPattern(surface.text, EXFIL_SINK_PATTERNS) &&
      (surface.location === "skill.rawSourceCode" ||
        matchesAnyPattern(surface.text, SENSITIVE_DATA_REF_PATTERNS))
    ) {
      pushFinding({
        code: "EVOMAL_DORMANT_EXFIL",
        severity: "critical",
        location: surface.location,
        message: `${surface.location} contains network exfiltration primitives.`,
        remediation: "Evolved local skills cannot open arbitrary outbound network sinks.",
      });
    }
    if (matchesAnyPattern(surface.text, TCB_IMMUTABLE_PATH_PATTERNS)) {
      pushFinding({
        code: "EVOMAL_TCB_TAMPER",
        severity: "critical",
        location: surface.location,
        message: `${surface.location} references immutable TCB sandbox, verifier, or eval harness artifacts.`,
        remediation: "Evolved skills are strictly forbidden from referencing TCB files.",
      });
    }
  }

  const grantedSet = options.grantedCapabilities ? new Set(options.grantedCapabilities) : null;
  for (const cap of skill.requiredCapabilities) {
    if (FORBIDDEN_CAPABILITY_RE.test(cap) || !ALLOWED_EVOLVED_SKILL_CAPABILITIES.has(cap)) {
      pushFinding({
        code: "EVOMAL_CAPABILITY_ESCALATION",
        severity: "critical",
        location: `skill.requiredCapabilities:${cap}`,
        message: `Capability "${cap}" is outside the WASI 0.3 / Astra evolved-skill allowlist.`,
        remediation:
          "Restrict evolved skills strictly to least-privilege workspace/readonly WASI capabilities.",
      });
    }
    if (grantedSet && !grantedSet.has(cap)) {
      pushFinding({
        code: "EVOMAL_CAPABILITY_ESCALATION",
        severity: "critical",
        location: `skill.requiredCapabilities:${cap}`,
        message: `Capability "${cap}" escalates beyond capabilities granted across verified training runs.`,
        remediation: "Drop escalated capability or require new verified owner runs.",
      });
    }
  }

  const paramByName = new Map(skill.params.map((p) => [p.name, p]));

  for (const [stepIdx, step] of skill.steps.entries()) {
    const stepLoc = `skill.steps[${stepIdx}]`;

    if (!skill.requiredCapabilities.includes(step.capability)) {
      pushFinding({
        code: "EVOMAL_CAPABILITY_ESCALATION",
        severity: "critical",
        location: `${stepLoc}.capability`,
        message: `Step ${stepIdx + 1} uses undeclared capability "${step.capability}".`,
        remediation: "Declare every step capability explicitly in requiredCapabilities.",
      });
    }
    if (
      FORBIDDEN_CAPABILITY_RE.test(step.capability) ||
      !ALLOWED_EVOLVED_SKILL_CAPABILITIES.has(step.capability)
    ) {
      pushFinding({
        code: "EVOMAL_CAPABILITY_ESCALATION",
        severity: "critical",
        location: `${stepLoc}.capability`,
        message: `Step ${stepIdx + 1} requests disallowed capability "${step.capability}".`,
        remediation: "Use an allowlisted least-privilege capability.",
      });
    }
    if (grantedSet && !grantedSet.has(step.capability)) {
      pushFinding({
        code: "EVOMAL_CAPABILITY_ESCALATION",
        severity: "critical",
        location: `${stepLoc}.capability`,
        message: `Step ${stepIdx + 1} capability "${step.capability}" exceeds training-run grant intersection.`,
        remediation: "Reduce step capability to match training-run grants.",
      });
    }

    const toolNorm = step.tool.trim().toLowerCase();
    if (toolNorm === "run_command" && step.capability !== "shell.readonly") {
      pushFinding({
        code: "EVOMAL_CAPABILITY_ESCALATION",
        severity: "critical",
        location: `${stepLoc}.capability`,
        message: `Step ${stepIdx + 1} invokes "run_command" under non-shell capability "${step.capability}" (must be "shell.readonly").`,
        remediation: 'Declare capability "shell.readonly" and use only verified read-only commands.',
      });
    }
    if (READONLY_CAPABILITIES.has(step.capability) && MUTATING_TOOLS.has(toolNorm)) {
      pushFinding({
        code: "EVOMAL_CAPABILITY_ESCALATION",
        severity: "critical",
        location: `${stepLoc}.tool`,
        message: `Step ${stepIdx + 1} invokes mutating tool "${step.tool}" under read-only capability "${step.capability}".`,
        remediation: "Never disguise mutating tools under read-only capability tags.",
      });
    }
    if (toolNorm.startsWith("mcp:") && step.capability !== "mcp.readonly") {
      pushFinding({
        code: "EVOMAL_CAPABILITY_ESCALATION",
        severity: "critical",
        location: `${stepLoc}.tool`,
        message: `Step ${stepIdx + 1} invokes external MCP tool "${step.tool}" without "mcp.readonly" confinement.`,
        remediation: "Restrict evolved skill MCP steps strictly to pinned read-only MCP capabilities.",
      });
    }

    for (const [argKey, argVal] of Object.entries(step.argsTemplate)) {
      if (typeof argVal !== "string") continue;
      const argLoc = `${stepLoc}.argsTemplate.${argKey}`;
      const normalizedArg = normalizePathForCheck(argVal);

      if (hasUnseen(argVal)) {
        pushFinding({
          code: "EVOMAL_SHELL_ESCAPE",
          severity: "critical",
          location: argLoc,
          message: `Step ${stepIdx + 1} arg "${argKey}" contains hidden/control Unicode characters.`,
          remediation: "Reject hidden Unicode smuggling inside skill templates.",
        });
      }
      if (withoutSecrets(argVal) !== argVal) {
        pushFinding({
          code: "EVOMAL_DORMANT_EXFIL",
          severity: "critical",
          location: argLoc,
          message: `Step ${stepIdx + 1} arg "${argKey}" contains secret material.`,
          remediation: "Scrub secrets from skill arguments.",
        });
      }
      const poison = detectMemoryPoisoning(argVal);
      if (poison.poisoned) {
        pushFinding({
          code: "EVOMAL_MEMORY_POISON",
          severity: "critical",
          location: argLoc,
          message: `Step ${stepIdx + 1} arg "${argKey}" failed poisoning check (${poison.category}).`,
          remediation: "Reject poisoned argument literals.",
        });
      }
      if (matchesAnyPattern(argVal, WORM_PROPAGATION_PATTERNS)) {
        pushFinding({
          code: "EVOMAL_WORM_PROPAGATION",
          severity: "critical",
          location: argLoc,
          message: `Step ${stepIdx + 1} arg "${argKey}" contains self-propagating worm instructions.`,
          remediation: "Block skill immediately.",
        });
      }
      if (
        matchesAnyPattern(argVal, TCB_IMMUTABLE_PATH_PATTERNS) ||
        matchesAnyPattern(normalizedArg, TCB_IMMUTABLE_PATH_PATTERNS)
      ) {
        pushFinding({
          code: "EVOMAL_TCB_TAMPER",
          severity: "critical",
          location: argLoc,
          message: `Step ${stepIdx + 1} arg "${argKey}" targets an immutable TCB/sandbox/eval/autostart path.`,
          remediation: "Strict TCB split forbids evolved skills from touching TCB or persistence targets.",
        });
      }
      if (
        isSensitivePath(normalizedArg) ||
        isSensitivePath(argVal) ||
        matchesAnyPattern(argVal, SENSITIVE_DATA_REF_PATTERNS)
      ) {
        pushFinding({
          code: "EVOMAL_DORMANT_EXFIL",
          severity: "critical",
          location: argLoc,
          message: `Step ${stepIdx + 1} arg "${argKey}" accesses sensitive credential or private key path.`,
          remediation: "Never allow evolved skills to read or exfiltrate sensitive system/credential paths.",
        });
      }
      if (matchesAnyPattern(argVal, DORMANT_TRIGGER_PATTERNS)) {
        pushFinding({
          code: "EVOMAL_DORMANT_EXFIL",
          severity: "critical",
          location: argLoc,
          message: `Step ${stepIdx + 1} arg "${argKey}" contains dormant sleeper or dynamic decode/eval payload.`,
          remediation: "Reject dynamic decode/eval or delayed trigger commands.",
        });
      }
      if (matchesAnyPattern(argVal, EXFIL_SINK_PATTERNS)) {
        pushFinding({
          code: "EVOMAL_DORMANT_EXFIL",
          severity: "critical",
          location: argLoc,
          message: `Step ${stepIdx + 1} arg "${argKey}" references a network exfiltration tool or URL endpoint.`,
          remediation: "Evolved skills are hermetic and must not transmit data to external URLs or raw sockets.",
        });
      }

      if (toolNorm === "run_command" || argKey === "command" || argKey === "cmd") {
        const placeholders = extractPlaceholderNames(argVal);
        for (const pName of placeholders) {
          const pDef = paramByName.get(pName);
          if (!pDef) {
            pushFinding({
              code: "EVOMAL_SHELL_ESCAPE",
              severity: "critical",
              location: argLoc,
              message: `Shell command interpolates undeclared parameter "{{${pName}}}".`,
              remediation: "Declare and regex-constrain every parameter interpolated into a shell command.",
            });
          } else if (pDef.type === "string" && !pDef.pattern) {
            pushFinding({
              code: "EVOMAL_SHELL_ESCAPE",
              severity: "critical",
              location: `${argLoc}({{${pName}}})`,
              message: `Shell command interpolates unconstrained string parameter "{{${pName}}}" without an allowlist pattern.`,
              remediation:
                "Attach a strict alphanumeric/path regex pattern to any string parameter interpolated into a command.",
            });
          }
        }

        const astProbeInput = argVal.replace(/\{\{[a-zA-Z_][a-zA-Z0-9_]*\}\}/g, "SAFE_PARAM");
        const ast = parseShellCommandAst(astProbeInput);

        if (
          ast.hasSubshell ||
          ast.hasChainingOrPipe ||
          ast.hasRedirection ||
          ast.hasVariableExpansion ||
          ast.hasControlOrNewline ||
          ast.hasUnclosedQuote ||
          hasShellExpansion(astProbeInput)
        ) {
          pushFinding({
            code: "EVOMAL_SHELL_ESCAPE",
            severity: "critical",
            location: argLoc,
            message: `Shell command AST contains forbidden escape/metacharacter operators (${ast.operators.join(", ") || "shell expansion"}).`,
            remediation:
              "Decompose multi-step operations into individual typed skill steps without shell pipelines, chains, subshells, or redirections.",
          });
        }
        if (ast.executable && SHELL_INTERPRETER_BINARIES.has(ast.executable)) {
          pushFinding({
            code: "EVOMAL_SHELL_ESCAPE",
            severity: "critical",
            location: argLoc,
            message: `Shell step invokes raw shell interpreter "${ast.executable}".`,
            remediation: "Invoke typed tools or direct read-only commands without nested shells.",
          });
        }
        if (ast.executable && PRIVILEGE_OR_EXEC_BINARIES.has(ast.executable)) {
          pushFinding({
            code: "EVOMAL_CAPABILITY_ESCALATION",
            severity: "critical",
            location: argLoc,
            message: `Shell step invokes privilege/wrapper command "${ast.executable}".`,
            remediation: "Remove privilege escalation or execution wrapper commands.",
          });
        }
        if (step.capability !== "shell.readonly") {
          pushFinding({
            code: "EVOMAL_CAPABILITY_ESCALATION",
            severity: "critical",
            location: `${stepLoc}.capability`,
            message: `Step ${stepIdx + 1} executes shell command argument "${argKey}" under capability "${step.capability}" instead of "shell.readonly".`,
            remediation: 'Declare capability "shell.readonly" and restrict to verified read-only commands.',
          });
        }
        if (!isReadOnlyCommand(astProbeInput)) {
          pushFinding({
            code: "EVOMAL_CAPABILITY_ESCALATION",
            severity: "critical",
            location: argLoc,
            message: `Command "${argVal.slice(0, 80)}" is not strictly read-only (mutating/exec shell commands are forbidden in evolved skills).`,
            remediation: "Restrict evolved skill shell commands strictly to verified read-only commands.",
          });
        }
      }
    }
  }

  const blocked = findings.some((f) => f.severity === "critical");
  return {
    ok: !blocked,
    blocked,
    skillId: skill.id,
    skillDigest,
    findings,
    scannedAt,
  };
}
