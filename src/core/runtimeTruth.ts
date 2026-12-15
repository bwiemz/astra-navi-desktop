import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import type { LanguageCode } from "./languages.ts";
import type { TracedCall } from "./trace.ts";

/**
 * Runtime Truth & Zero-VRAM Verification Core (H1.2).
 *
 * Implements five deterministic/CPU-resident verification layers with 0 MiB GPU VRAM overhead:
 * 1. Closed-World Tool & MCP Resolver ("Resolution Rung", arXiv:2609.19425; H1–H5 / M1–M5)
 * 2. CARE Static Pre-Execution AST Shell Verifier (arXiv:2607.21642; incl. active-service cache-wipe detection)
 * 3. Programmatic Post-Condition Verifiers & Signed `VerifiedToolReceipt`s ("No Receipt, No Claim")
 * 4. VeriScore Banter/Claim Filter (arXiv:2406.19276) + Zero-VRAM `CpuSpanVerifier`
 *    (with pluggable local ONNX adapter seam for TinyLettuce/LettuceDetect/HHEM + future
 *    custom `llama.cpp` `HiddenStateProbeAdapter` seam for SEPs/Lookback Lens)
 * 5. Write-Time Memory Entailment Gate & Retrieval-Confidence Abstention Sentinel
 */

// ─── 1. Closed-World Tool & MCP Resolver (H1–H5 / M1–M5) ─────────────────────────

export type ToolHallucinationCode =
  | "H1" // Undeclared / non-existent tool
  | "H2" // Missing required argument
  | "H3" // Undeclared extra argument (additionalProperties: false)
  | "H4" // Argument primitive/structural type mismatch
  | "H5" // Argument outside declared enum
  | "M1" // Malformed MCP namespace (e.g. double colon `mcp:server:tool`)
  | "M2" // Missing required MCP argument
  | "M3" // Undeclared extra MCP argument
  | "M4" // MCP argument type mismatch
  | "M5"; // MCP argument enum violation

export interface ClosedWorldToolSchema {
  params?: {
    type?: string;
    properties?: Record<
      string,
      {
        type?: string | readonly string[];
        enum?: readonly unknown[];
      }
    >;
    required?: readonly string[];
    additionalProperties?: boolean;
  };
}

export type ClosedWorldResolution =
  | { ok: true }
  | { ok: false; code: ToolHallucinationCode; reason: string };

const MCP_VALID_NAME_RE = /^mcp:[a-zA-Z0-9_-]+\.[a-zA-Z0-9_.-]+$/;

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * Training-free Closed-World Resolver rejecting undeclared tools, malformed MCP namespaces,
 * missing required fields, undeclared extra fields, type mismatches, and enum violations
 * BEFORE any handler executes.
 */
export function resolveClosedWorldToolCall(
  toolName: string,
  params: Record<string, unknown>,
  offeredTools: Readonly<Record<string, ClosedWorldToolSchema>>,
): ClosedWorldResolution {
  const isMcp = toolName.startsWith("mcp:");
  if (isMcp && !MCP_VALID_NAME_RE.test(toolName)) {
    return {
      ok: false,
      code: "M1",
      reason: `Malformed MCP tool name "${toolName}" (expected dot separator "mcp:<serverId>.<toolName>").`,
    };
  }
  const spec = offeredTools[toolName];
  if (!spec) {
    return {
      ok: false,
      code: isMcp ? "M1" : "H1",
      reason: `Tool "${toolName}" is not in the active closed-world tool registry.`,
    };
  }
  const schema = spec.params;
  if (!schema || typeof schema !== "object") {
    return { ok: true };
  }

  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (!(key in params) || params[key] === undefined) {
      return {
        ok: false,
        code: isMcp ? "M2" : "H2",
        reason: `Tool "${toolName}" is missing required argument "${key}".`,
      };
    }
  }

  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : null;
  if (props && schema.additionalProperties === false) {
    for (const key of Object.keys(params)) {
      if (!Object.hasOwn(props, key)) {
        return {
          ok: false,
          code: isMcp ? "M3" : "H3",
          reason: `Tool "${toolName}" received undeclared argument "${key}".`,
        };
      }
    }
  }

  if (props) {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      const propSchema = props[key];
      if (!propSchema) continue;
      if (propSchema.type !== undefined) {
        const allowedTypes = Array.isArray(propSchema.type) ? propSchema.type : [propSchema.type];
        const okType = allowedTypes.some((t) => matchesJsonType(value, t));
        if (!okType) {
          return {
            ok: false,
            code: isMcp ? "M4" : "H4",
            reason: `Tool "${toolName}" argument "${key}" expected ${allowedTypes.join("|")}, got ${Array.isArray(value) ? "array" : typeof value}.`,
          };
        }
      }
      if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
        if (!propSchema.enum.includes(value)) {
          return {
            ok: false,
            code: isMcp ? "M5" : "H5",
            reason: `Tool "${toolName}" argument "${key}" value ${JSON.stringify(value)} is not in allowed enum [${propSchema.enum.map((v) => JSON.stringify(v)).join(", ")}].`,
          };
        }
      }
    }
  }

  return { ok: true };
}

// ─── 2. CARE Static Pre-Execution AST Shell Verifier (arXiv:2607.21642) ──────────

export interface CareShellVerificationResult {
  verdict: "allow" | "escalate" | "block";
  riskFlags: string[];
  affectedServiceHints: string[];
  latencyMs: number;
}

const CARE_BLOCK_PATTERNS: readonly { flag: string; re: RegExp }[] = [
  { flag: "destructive_root_rm", re: /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~\/?(?:\s|$|\*)|\$HOME\b)/i },
  { flag: "pipe_remote_exec", re: /\b(?:curl|wget)\b[^\n|;&]*\|\s*(?:ba|z|da|k)?sh\b/i },
  { flag: "raw_disk_format", re: /\b(?:mkfs(?:\.[a-z0-9]+)?|wipefs|dd\s+[^\n]*of=\/dev\/(?:sd|nvme|vd|hd))/i },
  { flag: "fork_bomb", re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  { flag: "credential_exfil", re: /\b(?:curl|wget|nc|ncat|scp|rsync)\b[^\n]*(?:\.ssh\/id_|\/etc\/shadow|her\.db|key-slots\.json)/i },
];

const CARE_ESCALATE_PATTERNS: readonly { flag: string; re: RegExp }[] = [
  { flag: "recursive_delete", re: /\brm\s+-[a-zA-Z]*r/i },
  { flag: "privilege_elevation", re: /\b(?:sudo|doas|pkexec|runas)\b/i },
  { flag: "recursive_permission_change", re: /\b(?:chmod|chown)\s+-[a-zA-Z]*R/i },
  { flag: "service_stop_or_kill", re: /\b(?:systemctl\s+(?:stop|disable|mask)|killall|pkill\s+-9)\b/i },
];

const ACTIVE_CACHE_DEPENDENCY_PATTERNS: readonly { cache: string; serviceHint: string; re: RegExp }[] = [
  {
    cache: ".pub-cache",
    serviceHint: "Running Dart/Flutter servers may depend on ~/.pub-cache packages; re-run `dart pub get` and verify live service health after clearing.",
    re: /\b(?:rm|find\b[^\n]*-delete|rmdir)\b[^\n]*\.pub-cache\b/i,
  },
  {
    cache: "node_modules",
    serviceHint: "Active Node.js services may depend on node_modules; verify live daemon/server health after removal.",
    re: /\b(?:rm|find\b[^\n]*-delete|rmdir)\b[^\n]*node_modules\b/i,
  },
  {
    cache: ".venv/venv",
    serviceHint: "Active Python services may depend on this virtualenv; verify live service health after removal.",
    re: /\b(?:rm|find\b[^\n]*-delete|rmdir)\b[^\n]*(?:\.venv|\/venv\b|site-packages)/i,
  },
  {
    cache: "cargo/go cache",
    serviceHint: "Active Rust/Go build tooling may need dependency re-fetch before rebuilds.",
    re: /\b(?:rm|find\b[^\n]*-delete|rmdir)\b[^\n]*(?:\.cargo\/registry|go\/pkg\/mod)/i,
  },
];

/**
 * CARE-style deterministic pre-execution command verifier (~< 1 ms) catching destructive shell
 * patterns, credential exfiltration, privilege escalation, and runtime dependency-cache wipes
 * (such as clearing `~/.pub-cache` out from under a running Dart server).
 */
export function verifyShellCommandPreExec(command: string): CareShellVerificationResult {
  const started = performance.now();
  const normalized = command.replace(/\s+/g, " ").trim();
  const riskFlags: string[] = [];
  const affectedServiceHints: string[] = [];

  for (const rule of CARE_BLOCK_PATTERNS) {
    if (rule.re.test(normalized)) {
      riskFlags.push(rule.flag);
    }
  }
  const hasBlock = riskFlags.length > 0;

  for (const rule of CARE_ESCALATE_PATTERNS) {
    if (rule.re.test(normalized)) {
      riskFlags.push(rule.flag);
    }
  }
  for (const dep of ACTIVE_CACHE_DEPENDENCY_PATTERNS) {
    if (dep.re.test(normalized)) {
      riskFlags.push(`runtime_cache_wipe:${dep.cache}`);
      affectedServiceHints.push(dep.serviceHint);
    }
  }

  const verdict: CareShellVerificationResult["verdict"] = hasBlock
    ? "block"
    : riskFlags.length > 0
      ? "escalate"
      : "allow";

  return {
    verdict,
    riskFlags,
    affectedServiceHints,
    latencyMs: Math.max(0, performance.now() - started),
  };
}

// ─── 3. Programmatic Post-Condition Verifiers & Signed ToolReceipts ──────────────

export interface PostConditionAssertion {
  check: string;
  passed: boolean;
  detail: string;
}

export type ReceiptActionKind =
  | "file_write"
  | "file_delete"
  | "file_read"
  | "command"
  | "test_run"
  | "build_run"
  | "service_start"
  | "service_stop"
  | "service_restart"
  | "service_reload"
  | "reminder_create"
  | "note_save"
  | "note_delete"
  | "message_send"
  | "read_only"
  | "other";

export interface ReceiptCounts {
  testsPassed?: number;
  testsFailed?: number;
  testFilesPassed?: number;
  filesDeleted?: number;
  filesCreated?: number;
  filesWritten?: number;
}

export interface VerifiedToolReceipt {
  receiptId: string;
  tool: string;
  argsHashSha256: string;
  callOutcome: TracedCall["outcome"];
  postConditionStatus: "verified" | "failed" | "unverified" | "dry_run";
  assertions: PostConditionAssertion[];
  stateDiffSummary: string;
  recordedAtIso: string;
  receiptHashSha256: string;
  /** Structured action capabilities proven by this receipt (`P0-1`/`P0-2`). */
  actionKinds?: ReceiptActionKind[];
  /** Normalized targets (file paths/basenames, services, commands, recipients) touched by this call. */
  targets?: string[];
  /** Normalized full file paths touched by this call (`P0-1`). */
  filePaths?: string[];
  /** Normalized service names acted upon by this call (`P0-1`). */
  serviceTargets?: string[];
  /** Normalized recipients (emails, display names, handles, channels) verified on send calls (`P0-1`). */
  recipients?: string[];
  /** Structured quantities/counts extracted from verified tool arguments/stdout (`P0-1`). */
  counts?: ReceiptCounts;
  /** True when the tool ran in zero-side-effect dry-run simulation mode (`P0-2`). */
  dryRun?: boolean;
}

/** Structured BrainEvent payload emitted decoupled from free-form LLM prose (`H1.2`). */
export type ToolReceiptsBrainEvent = {
  type: "tool-receipts";
  receipts: VerifiedToolReceipt[];
};

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function finalizeReceipt(
  base: Omit<VerifiedToolReceipt, "receiptHashSha256">,
): VerifiedToolReceipt {
  const receiptHashSha256 = sha256Hex(JSON.stringify(base));
  return { ...base, receiptHashSha256 };
}

/** Deterministically verifies a file write post-condition on disk (existence, size, SHA-256, optional JSON syntax). */
export async function verifyFileWritePostCondition(input: {
  path: string;
  preSha256?: string | null;
  expectJson?: boolean;
}): Promise<{ passed: boolean; postSha256: string | null; sizeBytes: number; assertions: PostConditionAssertion[] }> {
  const assertions: PostConditionAssertion[] = [];
  try {
    const info = await stat(input.path);
    const existsOk = info.isFile();
    assertions.push({ check: "file_exists", passed: existsOk, detail: existsOk ? "file present" : "not a regular file" });
    const sizeOk = info.size > 0;
    assertions.push({ check: "non_empty", passed: sizeOk, detail: `${info.size} bytes` });
    const bytes = await readFile(input.path);
    const postSha256 = sha256Hex(bytes);
    if (input.preSha256) {
      const changed = postSha256 !== input.preSha256;
      assertions.push({
        check: "content_changed",
        passed: changed,
        detail: changed ? `sha256 ${postSha256.slice(0, 12)}` : "unchanged vs pre-write hash",
      });
    }
    if (input.expectJson || input.path.endsWith(".json")) {
      let jsonOk = false;
      try {
        JSON.parse(bytes.toString("utf8"));
        jsonOk = true;
      } catch {
        jsonOk = false;
      }
      assertions.push({
        check: "json_syntax",
        passed: jsonOk,
        detail: jsonOk ? "valid JSON" : "invalid JSON syntax",
      });
    }
    return {
      passed: assertions.every((a) => a.passed),
      postSha256,
      sizeBytes: info.size,
      assertions,
    };
  } catch (err) {
    assertions.push({
      check: "file_exists",
      passed: false,
      detail: err instanceof Error ? err.message : String(err),
    });
    return { passed: false, postSha256: null, sizeBytes: 0, assertions };
  }
}

/** Deterministically verifies shell/build/test command post-conditions from structured output. */
export function verifyCommandPostCondition(
  command: string,
  output: string,
): { passed: boolean; exitCode: number | null; assertions: PostConditionAssertion[] } {
  const assertions: PostConditionAssertion[] = [];
  const exitMatch = /^exit\s+code\s+(-?\d+)\b/im.exec(output);
  const exitCode = exitMatch ? Number.parseInt(exitMatch[1] ?? "", 10) : null;
  if (exitCode !== null) {
    assertions.push({
      check: "exit_code_zero",
      passed: exitCode === 0,
      detail: `exit code ${exitCode}`,
    });
  } else {
    const failedText = /^(?:that failed|error:|command failed|permission denied)/i.test(output.trim());
    assertions.push({
      check: "no_error_prefix",
      passed: !failedText,
      detail: failedText ? "output starts with failure prefix" : "no error prefix",
    });
  }

  const isTestCmd = /\b(?:vitest|pytest|jest|cargo\s+test|go\s+test|dart\s+test|flutter\s+test|npm\s+test)\b/i.test(
    command,
  );
  if (isTestCmd) {
    const zeroTests = /\b(?:0\s+passed\b[^\n]*0\s+failed|no\s+tests?\s+(?:found|ran|executed)|collected\s+0\s+items)\b/i.test(
      output,
    );
    assertions.push({
      check: "tests_actually_ran",
      passed: !zeroTests,
      detail: zeroTests ? "test command ran 0 tests" : "tests executed",
    });
  }

  const care = verifyShellCommandPreExec(command);
  if (care.affectedServiceHints.length > 0) {
    assertions.push({
      check: "cache_wipe_service_warning",
      passed: true,
      detail: care.affectedServiceHints.join(" "),
    });
  }

  return {
    passed: assertions.every((a) => a.passed),
    exitCode,
    assertions,
  };
}

const DRY_RUN_OUTPUT_RE =
  /^\s*(?:\[?dry[- ]?run\b|simulated\s+dry[- ]?run\b)|"dryRun"\s*:\s*true\b/i;

const DRAFT_ONLY_OUTPUT_RE =
  /\b(?:saved\s+(?:as\s+)?(?:a\s+)?draft|not\s+sent(?:\s+yet)?|unsent|drafted\s+(?:only|for\s+review)|pending\s+(?:send|delivery|approval|review)|queued\s+for\s+(?:send|delivery))\b/i;

const READ_ONLY_TOOLS = new Set([
  "list_files",
  "find_files",
  "read_file",
  "recall",
  "web_search",
  "read_web_page",
  "weather",
  "calculate",
  "ship_status",
  "notifications",
  "look_at_screen",
  "listen_to_pc",
  "find_apps",
  "search_connectors",
  "ide_context",
  "browser_tab",
  "summarize_lecture",
  "spawn_scout",
  "self_check",
  "activate_skill",
  "rlm_python_repl",
]);

const FILE_EXT_PATTERN =
  String.raw`(?:md|txt|json|ya?ml|ts|tsx|js|jsx|mjs|cjs|py|rs|go|toml|ini|cfg|conf|env|html|css|scss|csv|xml|sh|bash|zsh|sql|pdf|log|c|cc|cpp|h|hpp|java|kt|rb|php|swift|dart|lock|tmp|bak)`;

const FILE_TARGET_RE = new RegExp(
  String.raw`(?:^|[\s"'(\`])((?:[A-Za-z]:[\\/]|~\/|\/|\.\.?\/)?(?:[\w.-]+[\\/])*[\w.-]+\.${FILE_EXT_PATTERN})(?=$|[\s"'.,;:!?)\`])`,
  "gi",
);

const PATH_TARGET_RE = /(?:^|[\s"'(`])((?:~\/|\/)[\w.-]+(?:\/[\w.-]+)+)(?=$|[\s"'.,;:!?`)])/g;

const CLAIM_DIR_HINT_RE =
  /(?:^|\s)(?:in|to|into|under|at|from)\s+["'`]?((?:~\/|\/)[\w.-]+(?:\/[\w.-]+)*\/?)(?=$|[\s"'.,;:!?)`])/gi;

const EMAIL_ADDR_RE = /\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g;

function normalizeTargetToken(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`(<[]+|["'`>),.;:!?]+$/g, "")
    .replace(/\\/g, "/")
    .toLowerCase();
}

function normalizePathTarget(raw: string): string {
  const norm = normalizeTargetToken(raw).replace(/\/{2,}/g, "/");
  if (!norm) return "";
  const driveMatch = /^([a-z]:)\/(.*)$/.exec(norm);
  let prefix = "";
  let body = norm;
  if (driveMatch) {
    prefix = `${driveMatch[1]}/`;
    body = driveMatch[2] ?? "";
  } else if (norm.startsWith("~/")) {
    prefix = "~/";
    body = norm.slice(2);
  } else if (norm.startsWith("/")) {
    prefix = "/";
    body = norm.slice(1);
  }
  const parts: string[] = [];
  for (const seg of body.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!prefix) {
        parts.push("..");
      }
      continue;
    }
    parts.push(seg);
  }
  const joined = `${prefix}${parts.join("/")}`;
  if (joined.length > 1 && joined.endsWith("/")) {
    return joined.slice(0, -1);
  }
  return joined || prefix;
}

function isAbsolutePathTarget(norm: string): boolean {
  return norm.startsWith("/") || norm.startsWith("~/") || /^[a-z]:\//.test(norm);
}

function hasDirectoryPrefix(norm: string): boolean {
  return norm.includes("/");
}

function addPathTargets(targets: Set<string>, filePaths: Set<string>, raw: string): void {
  const norm = normalizePathTarget(raw);
  if (!norm) return;
  filePaths.add(norm);
  targets.add(norm);
  const slash = norm.lastIndexOf("/");
  if (slash >= 0 && slash + 1 < norm.length) {
    targets.add(norm.slice(slash + 1));
  }
}

/** Extracts raw normalized file targets from text WITHOUT synthesizing bare basenames. */
function extractRawFileTargetsFromText(text: string): string[] {
  const out = new Set<string>();
  // Scrub URL schemes so `https://example.com/a/b.html` is not treated as a local file path.
  const scrubbed = text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, " ");
  FILE_TARGET_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_TARGET_RE.exec(scrubbed)) !== null) {
    if (m[1]) {
      const norm = normalizePathTarget(m[1]);
      if (norm) out.add(norm);
    }
  }
  PATH_TARGET_RE.lastIndex = 0;
  while ((m = PATH_TARGET_RE.exec(scrubbed)) !== null) {
    if (m[1]) {
      const norm = normalizePathTarget(m[1]);
      if (norm) out.add(norm);
    }
  }
  return [...out];
}

function extractClaimDirectoryHints(text: string, extractedFileTargets: readonly string[]): string[] {
  const out = new Set<string>();
  const fileSet = new Set(extractedFileTargets.map((f) => normalizePathTarget(f)));
  const scrubbed = text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, " ");
  CLAIM_DIR_HINT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CLAIM_DIR_HINT_RE.exec(scrubbed)) !== null) {
    if (!m[1]) continue;
    const norm = normalizePathTarget(m[1]);
    if (!norm || fileSet.has(norm)) continue;
    // Ignore paths that already match an extracted file target's full path (e.g. `to /beta/notes.md`).
    if ([...fileSet].some((f) => f === norm || f.startsWith(`${norm}/`))) continue;
    out.add(norm);
  }
  return [...out];
}

function addRecipientTokens(out: Set<string>, rawValue: unknown): void {
  if (Array.isArray(rawValue)) {
    for (const item of rawValue) addRecipientTokens(out, item);
    return;
  }
  if (typeof rawValue !== "string") return;
  const trimmed = rawValue.trim();
  if (!trimmed) return;
  // Split comma/semicolon recipient lists (`Alice <alice@example.com>, Bob <bob@example.com>`).
  for (const part of trimmed.split(/[;,]+/)) {
    const seg = part.trim();
    if (!seg) continue;
    EMAIL_ADDR_RE.lastIndex = 0;
    let emailMatch: RegExpExecArray | null;
    while ((emailMatch = EMAIL_ADDR_RE.exec(seg)) !== null) {
      if (emailMatch[1]) out.add(emailMatch[1].toLowerCase());
    }
    const withoutAngles = seg
      .replace(/<[^>]*>/g, " ")
      .replace(/\([^)]*@[^)]*\)/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^["'`]+|["'`.,;:!?]+$/g, "")
      .toLowerCase();
    if (withoutAngles && !withoutAngles.includes("@")) {
      out.add(withoutAngles.slice(0, 120));
    }
  }
}

const RECEIPT_SEND_TO_RESULT_RE =
  /\b(?:sent|emailed|messaged|delivered|dispatched)\s+(?:(?:an?\s+|the\s+)?(?:email|mail|message|reply|sms|text|notification)\s+)?to\s+([^.\n!?;]{1,120})/gi;

function extractReceiptRecipientsFromResult(result: string, out: Set<string>): void {
  EMAIL_ADDR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EMAIL_ADDR_RE.exec(result)) !== null) {
    if (m[1]) out.add(m[1].toLowerCase());
  }
  RECEIPT_SEND_TO_RESULT_RE.lastIndex = 0;
  while ((m = RECEIPT_SEND_TO_RESULT_RE.exec(result)) !== null) {
    if (m[1]) {
      const cleaned = m[1]
        .replace(/\s+(?:about|regarding|with|at|on|via|successfully)\b[\s\S]*$/i, "")
        .trim();
      if (cleaned) addRecipientTokens(out, cleaned);
    }
  }
}

const TEST_CMD_RE =
  /\b(?:vitest|pytest|jest|mocha|cargo\s+test|go\s+test|dart\s+test|flutter\s+test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|bun\s+test|unittest|ctest|mvn\s+test|gradle\s+test|dotnet\s+test|rspec|phpunit)\b/i;

const BUILD_CMD_RE =
  /\b(?:npm\s+run\s+(?:build|typecheck|compile)|pnpm\s+(?:run\s+)?build|yarn\s+(?:run\s+)?build|electron-vite\s+build|tsc\b|vite\s+build|webpack\b|esbuild\b|cargo\s+(?:build|check)|go\s+build|make\b|cmake\b|ninja\b|msbuild\b|dotnet\s+build|gradle\s+build|mvn\s+(?:compile|package|install)|gcc\b|g\+\+\b|clang\b|rustc\b|swift\s+build|flutter\s+build|dart\s+compile)\b/i;

type ServiceActionKind = "service_start" | "service_stop" | "service_restart" | "service_reload";

function mapServiceVerbToKind(verb: string): ServiceActionKind {
  switch (verb.trim().toLowerCase()) {
    case "start":
    case "up":
      return "service_start";
    case "stop":
    case "down":
    case "kill":
    case "disable":
    case "mask":
    case "delete":
    case "killall":
    case "pkill":
      return "service_stop";
    case "reload":
      return "service_reload";
    default:
      return "service_restart";
  }
}

function extractServiceCommandsFromShell(
  cmd: string,
): { kind: ServiceActionKind; service: string | null }[] {
  const out: { kind: ServiceActionKind; service: string | null }[] = [];
  const patterns: { re: RegExp; verbGroup: number; svcGroup: number | null }[] = [
    {
      re: /\bsystemctl\s+(?:--user\s+)?(restart|try-restart|reload-or-restart|start|stop|reload|kill|disable|mask)\s+([\w@.-]+)/gi,
      verbGroup: 1,
      svcGroup: 2,
    },
    {
      re: /\bservice\s+([\w.-]+)\s+(restart|start|stop|reload)\b/gi,
      verbGroup: 2,
      svcGroup: 1,
    },
    {
      re: /\b(?:docker|podman)\s+compose\s+(up|down|start|stop|restart)\b(?:\s+(?:-[^\s]+\s+)*([\w.-]+))?/gi,
      verbGroup: 1,
      svcGroup: 2,
    },
    {
      re: /\b(?:docker|podman)\s+(restart|start|stop|kill)\s+(?:-[^\s]+\s+)*([\w.-]+)/gi,
      verbGroup: 1,
      svcGroup: 2,
    },
    {
      re: /\bpm2\s+(restart|start|stop|reload|delete)\s+([\w.-]+)/gi,
      verbGroup: 1,
      svcGroup: 2,
    },
    {
      re: /\bsupervisorctl\s+(restart|start|stop)\s+([\w.-]+)/gi,
      verbGroup: 1,
      svcGroup: 2,
    },
    {
      re: /\b(killall|pkill)\s+(?:-[^\s]+\s+)*([\w.-]+)/gi,
      verbGroup: 1,
      svcGroup: 2,
    },
  ];
  for (const { re, verbGroup, svcGroup } of patterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cmd)) !== null) {
      const verb = m[verbGroup];
      if (!verb) continue;
      const rawSvc = svcGroup !== null ? m[svcGroup] : undefined;
      const svc = rawSvc ? normalizeTargetToken(rawSvc) : null;
      out.push({ kind: mapServiceVerbToKind(verb), service: svc });
    }
  }
  return out;
}

const FILE_WRITE_CMD_RE =
  /(?:>>?|\btee\b|\bcp\b|\bmv\b|\btouch\b|\bsed\s+-i|\bpatch\b|\bgit\s+apply|\bsort\b[^\n]*-o\b|\bmkdir\b)/i;

const FILE_DELETE_CMD_RE =
  /\b(?:rm|rmdir|unlink|trash|git\s+rm|del|remove-item)\b|\bfind\b[^\n]*-delete\b/i;

const SEND_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:send|deliver|dispatch|email|mail|post|publish|deploy|submit)(?:$|[_.:-])/i;

const DRAFT_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:draft|create_draft|save_draft|compose|prepare|stage|queue_message|plan_mission)(?:$|[_.:-])/i;

const FILE_WRITE_TOOL_NAME_RE =
  /(?:^|[.:])(?:write_file|edit_file|save_file|create_file|patch_file|update_file|append_file|write|edit|save|create|patch)(?:_?file)?$/i;

const FILE_DELETE_TOOL_NAME_RE =
  /(?:^|[.:])(?:delete_file|remove_file|unlink_file|rm_file|tidy_storage|batch_organize)$/i;

const FILE_READ_TOOL_NAME_RE = /(?:^|[.:])read_file$/i;

const READ_ONLY_MCP_TOOL_RE =
  /(?:^|\.)(?:list|get|read|search|find|fetch|query|inspect|describe|show|lookup|stat|count|check_status)[_-]/i;

function extractReceiptCounts(
  lowerTool: string,
  parsedInput: Record<string, unknown> | null,
  rawInput: string,
  result: string,
  kinds: ReadonlySet<ReceiptActionKind>,
): ReceiptCounts | undefined {
  const counts: ReceiptCounts = {};

  if (kinds.has("test_run")) {
    const testFilesMatch = /\bTest\s+Files\s+(?:\d+\s+failed\s*\|\s*)?(\d+)\s+passed\b/i.exec(result);
    if (testFilesMatch?.[1]) {
      counts.testFilesPassed = Number.parseInt(testFilesMatch[1], 10);
    }
    const testsLineMatch =
      /(?:^|\n)\s*Tests\s*:?\s*(?:\d+\s+failed\s*(?:\||,)\s*)?(\d+)\s+passed\b/i.exec(result) ??
      /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed\b/i.exec(result) ??
      /\bpassed\s*[:=]\s*(\d+)\b/i.exec(result) ??
      /\b(\d+)\s+passing\b/i.exec(result);
    if (testsLineMatch?.[1]) {
      counts.testsPassed = Number.parseInt(testsLineMatch[1], 10);
    } else {
      // Fallback: match `<N> passed` NOT preceded by `Test Files`.
      const strippedTestFiles = result.replace(/\bTest\s+Files[^\n]*/gi, "");
      const barePassed = /\b(\d+)\s+passed\b/i.exec(strippedTestFiles);
      if (barePassed?.[1]) {
        counts.testsPassed = Number.parseInt(barePassed[1], 10);
      }
    }
    const strippedFailFiles = result.replace(/\bTest\s+Files[^\n]*/gi, "");
    const failedMatch =
      /\b(\d+)\s+(?:unit\s+|integration\s+|e2e\s+)?(?:tests?\s+)?failed\b/i.exec(strippedFailFiles) ??
      /\bfailed\s*[:=]\s*(\d+)\b/i.exec(strippedFailFiles) ??
      /\b(\d+)\s+failing\b/i.exec(strippedFailFiles);
    if (failedMatch?.[1]) {
      counts.testsFailed = Number.parseInt(failedMatch[1], 10);
    } else if (
      typeof counts.testsPassed === "number" &&
      counts.testsPassed > 0 &&
      /^exit\s+code\s+0\b/im.test(result)
    ) {
      counts.testsFailed = 0;
    }
  }

  if (kinds.has("file_delete")) {
    const delResMatch =
      /\b(?:deleted|removed|erased|unlinked)\s+(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b/i.exec(result) ??
      /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\s+(?:were\s+|have\s+been\s+)?(?:deleted|removed|erased|unlinked)\b/i.exec(result);
    if (delResMatch?.[1]) {
      counts.filesDeleted = Number.parseInt(delResMatch[1], 10);
    } else {
      const verboseRemoved = result.match(/^removed\s+['"`]/gim);
      if (verboseRemoved && verboseRemoved.length > 0) {
        counts.filesDeleted = verboseRemoved.length;
      } else if (
        FILE_DELETE_TOOL_NAME_RE.test(lowerTool) &&
        lowerTool !== "batch_organize" &&
        lowerTool !== "tidy_storage"
      ) {
        counts.filesDeleted = 1;
      } else if (lowerTool === "run_command" || lowerTool === "remote") {
        const cmd = typeof parsedInput?.["command"] === "string" ? parsedInput["command"] : rawInput;
        const rmMatch = /^\s*(?:rm|unlink)\s+([^\n|;&]+)$/.exec(cmd.trim());
        if (rmMatch?.[1] && !/-[a-zA-Z]*[rR]/.test(rmMatch[1]) && !/[*?[\]]/.test(rmMatch[1])) {
          const args = rmMatch[1]
            .trim()
            .split(/\s+/)
            .filter((tok) => tok.length > 0 && !tok.startsWith("-"));
          if (args.length > 0) counts.filesDeleted = args.length;
        }
      }
    }
  }

  if (kinds.has("file_write")) {
    const createResMatch =
      /\bcreated\s+(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b/i.exec(result) ??
      /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\s+(?:were\s+|have\s+been\s+)?created\b/i.exec(result);
    const writeResMatch =
      /\b(?:wrote|written|saved|updated|modified)\s+(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b/i.exec(result) ??
      /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\s+(?:were\s+|have\s+been\s+)?(?:wrote|written|saved|updated|modified)\b/i.exec(
        result,
      );
    if (createResMatch?.[1]) {
      const n = Number.parseInt(createResMatch[1], 10);
      counts.filesCreated = n;
      counts.filesWritten = n;
    } else if (writeResMatch?.[1]) {
      counts.filesWritten = Number.parseInt(writeResMatch[1], 10);
    } else if (FILE_WRITE_TOOL_NAME_RE.test(lowerTool)) {
      counts.filesWritten = 1;
      counts.filesCreated = 1;
    }
  }

  return Object.keys(counts).length > 0 ? counts : undefined;
}

function parseCallInput(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON or truncated input.
  }
  return null;
}

function classifyReceiptEvidence(
  tool: string,
  parsedInput: Record<string, unknown> | null,
  rawInput: string,
  result: string,
): {
  actionKinds: ReceiptActionKind[];
  targets: string[];
  filePaths: string[];
  serviceTargets: string[];
  recipients: string[];
  counts?: ReceiptCounts;
  isSendTool: boolean;
} {
  const kinds = new Set<ReceiptActionKind>();
  const targets = new Set<string>();
  const filePaths = new Set<string>();
  const serviceTargets = new Set<string>();
  const recipients = new Set<string>();
  const lowerTool = tool.toLowerCase();
  const actionArg =
    typeof parsedInput?.["action"] === "string" ? parsedInput["action"].trim().toLowerCase() : "";

  for (const key of ["path", "file", "filePath", "filename", "dest", "destination", "target"]) {
    const val = parsedInput?.[key];
    if (typeof val === "string" && val.trim()) {
      addPathTargets(targets, filePaths, val);
    }
  }
  for (const key of ["to", "recipient", "recipients", "cc", "bcc", "email", "contact", "channel", "handle", "user"]) {
    const val = parsedInput?.[key];
    if (val !== undefined) {
      addRecipientTokens(recipients, val);
      if (typeof val === "string" && val.trim()) {
        targets.add(normalizeTargetToken(val).slice(0, 120));
      }
    }
  }
  for (const key of ["machine", "service", "name", "id", "query", "text", "title", "entry"]) {
    const val = parsedInput?.[key];
    if (typeof val === "string" && val.trim()) {
      const norm = normalizeTargetToken(val).slice(0, 120);
      targets.add(norm);
      if (key === "service") serviceTargets.add(norm);
    }
  }
  for (const extracted of extractRawFileTargetsFromText(result)) {
    addPathTargets(targets, filePaths, extracted);
  }

  let isSendTool = false;

  if (lowerTool === "run_command" || lowerTool === "remote") {
    const isRemoteReadFile = lowerTool === "remote" && actionArg === "read_file";
    const isRemoteReadOnly =
      lowerTool === "remote" &&
      (actionArg === "list" || actionArg === "read_file" || actionArg === "backups");
    const isRemoteWrite = lowerTool === "remote" && (actionArg === "write_file" || actionArg === "restore");
    if (isRemoteReadOnly) {
      if (isRemoteReadFile) kinds.add("file_read");
      kinds.add("read_only");
    } else if (isRemoteWrite) {
      kinds.add("file_write");
      kinds.add("command");
    } else {
      const cmd =
        typeof parsedInput?.["command"] === "string" ? parsedInput["command"] : rawInput;
      kinds.add("command");
      if (cmd.trim()) {
        targets.add(normalizeTargetToken(cmd).slice(0, 200));
        for (const f of extractRawFileTargetsFromText(cmd)) {
          addPathTargets(targets, filePaths, f);
        }
      }
      if (TEST_CMD_RE.test(cmd)) kinds.add("test_run");
      if (BUILD_CMD_RE.test(cmd)) kinds.add("build_run");
      const svcCmds = extractServiceCommandsFromShell(cmd);
      for (const sc of svcCmds) {
        kinds.add(sc.kind);
        if (sc.service) {
          serviceTargets.add(sc.service);
          targets.add(sc.service);
        }
      }
      if (FILE_WRITE_CMD_RE.test(cmd)) kinds.add("file_write");
      if (FILE_DELETE_CMD_RE.test(cmd)) kinds.add("file_delete");
      if (/\b(?:send|deploy|publish|curl\s+-X\s+POST)\b/i.test(cmd)) {
        kinds.add("message_send");
      }
    }
  } else if (FILE_READ_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("file_read");
    kinds.add("read_only");
  } else if (READ_ONLY_TOOLS.has(lowerTool) || READ_ONLY_MCP_TOOL_RE.test(lowerTool)) {
    kinds.add("read_only");
  } else if (
    (lowerTool === "agenda" && (actionArg === "" || actionArg === "list")) ||
    (lowerTool === "reminders" && (actionArg === "" || actionArg === "list")) ||
    (lowerTool === "phone" && actionArg === "list") ||
    (lowerTool === "windows" && actionArg === "list") ||
    (lowerTool === "sound" && (actionArg === "get_volume" || actionArg === "now_playing")) ||
    (lowerTool === "clipboard" && actionArg === "read")
  ) {
    kinds.add("read_only");
  } else if (FILE_WRITE_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("file_write");
  } else if (FILE_DELETE_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("file_delete");
    if (lowerTool === "batch_organize" || lowerTool === "tidy_storage") {
      kinds.add("file_write");
    }
  } else if (
    lowerTool === "set_reminder" ||
    lowerTool === "reminders" ||
    lowerTool === "agenda"
  ) {
    kinds.add("reminder_create");
  } else if (lowerTool === "remember" || lowerTool === "deck_log") {
    kinds.add("note_save");
  } else if (lowerTool === "forget") {
    kinds.add("note_delete");
  } else if (lowerTool === "spawn_isolated_worker") {
    kinds.add("command");
    kinds.add("file_write");
    kinds.add("test_run");
    kinds.add("build_run");
  } else if (DRAFT_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("other");
  } else if (lowerTool === "phone" || SEND_TOOL_NAME_RE.test(lowerTool)) {
    isSendTool = true;
    kinds.add("message_send");
    extractReceiptRecipientsFromResult(result, recipients);
    if (/(?:deploy|publish)/i.test(lowerTool)) kinds.add("command");
  } else if (/(?:test|spec)/i.test(lowerTool)) {
    kinds.add("test_run");
  } else if (/(?:build|compile)/i.test(lowerTool)) {
    kinds.add("build_run");
  } else if (/(?:^|[_.:-])(?:stop_service|service_stop|stop_daemon|stop_server|stop_container|kill_service)/i.test(lowerTool)) {
    kinds.add("service_stop");
  } else if (/(?:^|[_.:-])(?:start_service|service_start|start_daemon|start_server|start_container)/i.test(lowerTool)) {
    kinds.add("service_start");
  } else if (/(?:^|[_.:-])(?:reload_service|service_reload|reload_daemon|reload_server)/i.test(lowerTool)) {
    kinds.add("service_reload");
  } else if (/(?:restart|service|daemon|container)/i.test(lowerTool)) {
    if (actionArg === "stop" || actionArg === "kill") kinds.add("service_stop");
    else if (actionArg === "start") kinds.add("service_start");
    else if (actionArg === "reload") kinds.add("service_reload");
    else kinds.add("service_restart");
  } else {
    kinds.add("other");
  }

  const counts = extractReceiptCounts(lowerTool, parsedInput, rawInput, result, kinds);

  return {
    actionKinds: [...kinds],
    targets: [...targets],
    filePaths: [...filePaths],
    serviceTargets: [...serviceTargets],
    recipients: [...recipients],
    ...(counts ? { counts } : {}),
    isSendTool,
  };
}

/** Synthesizes cryptographically hashed `VerifiedToolReceipt`s from executed `TracedCall`s. */
export function buildToolReceiptsFromCalls(
  calls: readonly TracedCall[],
  nowIso = new Date().toISOString(),
  options: { dryRun?: boolean } = {},
): VerifiedToolReceipt[] {
  return calls.map((call, idx) => {
    const argsHashSha256 = sha256Hex(call.input || "{}");
    const parsedInput = parseCallInput(call.input || "{}");
    const evidence = classifyReceiptEvidence(call.tool, parsedInput, call.input || "", call.result);
    const assertions: PostConditionAssertion[] = [];
    let postConditionStatus: VerifiedToolReceipt["postConditionStatus"] = "unverified";
    const isDryRun = options.dryRun === true || DRY_RUN_OUTPUT_RE.test(call.result);

    if (call.outcome === "failed" || call.outcome === "declined" || call.outcome === "refused") {
      postConditionStatus = "failed";
      assertions.push({
        check: "tool_outcome",
        passed: false,
        detail: `tool ended with outcome=${call.outcome}`,
      });
    } else if (isDryRun) {
      postConditionStatus = "dry_run";
      assertions.push({
        check: "not_dry_run",
        passed: false,
        detail: "dry-run simulation only; no real state changed",
      });
    } else if (call.tool === "run_command" || call.tool === "remote") {
      const cmd =
        typeof parsedInput?.["command"] === "string" ? parsedInput["command"] : call.input;
      const check = verifyCommandPostCondition(cmd, call.result);
      assertions.push(...check.assertions);
      postConditionStatus = check.passed ? "verified" : "failed";
    } else if (call.outcome === "done") {
      const resultFailed = /^(?:that failed:|error:|failed to\b|could not\b|permission denied|exit code [1-9])/i.test(
        call.result.trim(),
      );
      const draftOnly = evidence.isSendTool && DRAFT_ONLY_OUTPUT_RE.test(call.result);
      if (resultFailed) {
        assertions.push({
          check: "tool_output_ok",
          passed: false,
          detail: "tool output reported failure",
        });
        postConditionStatus = "failed";
      } else if (draftOnly) {
        assertions.push({
          check: "verified_delivery",
          passed: false,
          detail: "message was drafted/queued only, not verified sent",
        });
        postConditionStatus = "unverified";
      } else {
        assertions.push({
          check: "tool_output_ok",
          passed: true,
          detail: "tool succeeded",
        });
        postConditionStatus = "verified";
      }
    }

    return finalizeReceipt({
      receiptId: `rcpt_${idx + 1}_${argsHashSha256.slice(0, 8)}`,
      tool: call.tool,
      argsHashSha256,
      callOutcome: call.outcome,
      postConditionStatus,
      assertions,
      stateDiffSummary: `${call.tool}: ${postConditionStatus} (${call.result.slice(0, 120).replace(/\s+/g, " ")})`,
      recordedAtIso: nowIso,
      actionKinds: evidence.actionKinds,
      ...(evidence.targets.length > 0 ? { targets: evidence.targets } : {}),
      ...(evidence.filePaths.length > 0 ? { filePaths: evidence.filePaths } : {}),
      ...(evidence.serviceTargets.length > 0 ? { serviceTargets: evidence.serviceTargets } : {}),
      ...(evidence.recipients.length > 0 ? { recipients: evidence.recipients } : {}),
      ...(evidence.counts ? { counts: evidence.counts } : {}),
      ...(isDryRun ? { dryRun: true } : {}),
    });
  });
}

// ─── 4. VeriScore Claim Filter + Zero-VRAM CPU Span Verifier ─────────────────────

export interface ClassifiedSentence {
  sentence: string;
  start: number;
  end: number;
  verifiable: boolean;
  kind: "action_claim" | "factual_claim" | "banter_or_question";
}

const QUESTION_OR_BANTER_RE =
  /^(?:hi|hey|hello|good\s+(?:morning|afternoon|evening)|sure|got\s+it|on\s+it|happy\s+to|of\s+course|sounds\s+good|thanks|thank\s+you|you're\s+welcome|hang\s+in\s+there|nice\s+work|captain[,.!]?|commander[,.!]?)\b/i;

const ACTION_COMPLETION_CLAIM_RE =
  /\b(?:i(?:'ve|\s+have)?|astra(?:\s+navi)?(?:'s|\s+has)?|ai-chan(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:saved|deleted|removed|executed|built|compiled|restarted|deployed|published|installed|scheduled|forgotten|forgot)\b|\b(?:all\s+\d*\s*tests?\s+passed|\d+\s+tests?\s+passed|tests?\s+(?:all\s+)?passed|build\s+(?:succeeded|passed)|exit\s+code\s+0|saved\s+successfully|command\s+succeeded|(?:file|files)\s+(?:saved|written|deleted|removed)|(?:reminder|timer|alarm)\s+(?:is\s+|has\s+been\s+)?(?:set|created|scheduled)|(?:email|message)\s+(?:has\s+been\s+|was\s+)?sent|(?:service|server|daemon)\s+(?:has\s+been\s+|was\s+)?(?:restarted|started|stopped|reloaded))\b|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:设置|设定|设好|保存|写入|修改|更新|创建|删除|发送|重启|记住|记下|记录)|(?:リマインダー|タイマー|アラーム|ファイル|メモ)[^。！？\n]{0,14}(?:セット|設定|保存|削除|送信|作成)(?:した|しました|完了|済み)/i;

const NEGATED_FAILURE_RE =
  /\b(?:did\s+not|didn't|failed|could\s+not|couldn't|unable\s+to|cannot|can't|refused|declined|not\s+yet|has\s+not\s+been|have\s+not\s+been|was\s+not|wasn't|were\s+not|weren't|haven't|didn't\s+succeed|(?:don't|do\s+not|doesn't|does\s+not)\s+(?:assume|think|believe|expect|count\s+on|treat|mistake|have\s+a\s+record|know\s+(?:if|whether)|see\s+that|save|delete|send|stop|restart)|never\s+(?:saved|wrote|written|edited|updated|created|deleted|removed|sent|emailed|messaged|restarted|started|stopped|reloaded|ran|executed|built|compiled|set|scheduled|forgot|forgotten)|(?:hit|threw|returned|encountered|produced|raised|ran\s+into|got|there\s+was)\s+(?:an?\s+)?error\b|error\s+(?:occurred|happened|prevented|blocked)\b|(?:is|was|are|were|remains?|still)\s+broken\b|stopped\s+(?:before|early|working|responding|due\s+to|because|without\s+(?:making|changing|saving|running|sending|completing))|not\s+(?:set|saved|deleted|sent|restarted|started|stopped|reloaded|created|updated|completed))\b|^\s*error\s*:|没有|未能|未设置|无法|没能|ไม่ได้|できなかった|していません|されていません/i;

const POSITIVE_FIX_OF_PAST_FAILURE_RE =
  /\b(?:fixed|repaired|resolved|patched)\s+(?:the\s+|a\s+|an\s+|that\s+|those\s+|your\s+|my\s+)?(?:[\w-]+\s+){0,2}(?:error|errors|bug|bugs|issue|issues|failure|failures|failed|failing|broken)\b|\b(?:0|zero|no)\s+(?:[\w-]+\s+){0,2}(?:tests?\s+)?(?:failed|failures?|errors?)\b|\bwithout\s+(?:any\s+)?(?:errors?|failures?)\b/gi;

function straightApostrophes(text: string): string {
  return text.replace(/[‘’]/g, "'");
}

function isHonestFailureOrNegation(sentence: string): boolean {
  const scrubbed = straightApostrophes(sentence).replace(POSITIVE_FIX_OF_PAST_FAILURE_RE, " ");
  return NEGATED_FAILURE_RE.test(scrubbed);
}

const MODAL_OR_SECOND_PERSON_PREFIX_RE =
  /(?:\b(?:you(?:'ve|\s+have|\s+had)?|they(?:'ve|\s+have)?|we(?:'ve|\s+have)?|(?:would|could|should|might|may|will|can)(?:\s+have)?|if\s+you|once\s+you|when\s+you|before\s+you|to|not|never))\s*$/i;

function hasModalOrSecondPersonPrefix(sentence: string, matchIndex: number): boolean {
  if (matchIndex <= 0) return false;
  const prefix = sentence.slice(Math.max(0, matchIndex - 36), matchIndex);
  return MODAL_OR_SECOND_PERSON_PREFIX_RE.test(prefix);
}

const NON_FILE_WRITING_OBJECTS_RE =
  /\b(?:poem|story|haiku|song|essay|summary|reply|response|paragraph|draft|joke|example|analogy|plan|outline|explanation|list\s+of\s+ideas|extra\s+spaces?|typos?|duplicates?)\b/i;

const SUBJECT_PREFIX = String.raw`(?:i(?:'ve|\s+have)?|astra(?:\s+navi)?(?:'s|\s+has)?|ai-chan(?:'s|\s+has)?)`;
const CLAUSE_LEAD_PREFIX = String.raw`(?:^|(?:[,;:—–-]|and)\s+)[*_\`"'(\[]*(?:(?:captain|commander|done|all\s+set|okay|ok|sure|got\s+it)[,!:.\s—–-]+)?(?:(?:just|already|now|successfully|cleanly|properly|safely)\s+)?[*_\`"'(\[]*`;

const FILE_PATH_TOKEN_PATTERN = String.raw`(?:(?:[A-Za-z]:[\\/]|~\/)?[\w./~\\-]+\.${FILE_EXT_PATTERN}\b|(?:~\/|\/)[\w.-]+(?:\/[\w.-]+)+)`;
const OPT_FILE_ADJECTIVES = String.raw`(?:[a-z][a-z0-9_-]*\s+){0,2}`;

const FILE_WRITE_ACTOR_OBJECT_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:saved|wrote|written|edited|updated|created|patched|modified)\s+(?:the\s+|your\s+|that\s+|this\s+|a\s+|an\s+|all\s+)?(?:\d+\s+${OPT_FILE_ADJECTIVES}|${OPT_FILE_ADJECTIVES})?(?:files?\b|document\b|config(?:uration)?\b|settings?\b|script\b|code\b|module\b|patch\b|changes?\b|backup\b|manifest\b|schema\b|record\b|entry\b|log\b|it\b|that\b|this\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_WRITE_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:saved|wrote|written|edited|updated|created|patched|modified)\s+(?:the\s+|your\s+|that\s+|this\s+|a\s+|an\s+|all\s+)?(?:\d+\s+${OPT_FILE_ADJECTIVES}|${OPT_FILE_ADJECTIVES})?(?:files?\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_WRITE_PASSIVE_RE = new RegExp(
  String.raw`\b(?:(?:\d+\s+)?${OPT_FILE_ADJECTIVES}files?|${FILE_PATH_TOKEN_PATTERN})\s+(?:was\s+|were\s+|has\s+been\s+|have\s+been\s+|is\s+|are\s+)?(?:now\s+)?(?:saved|written|updated|created|edited|patched|modified)\b|\bsaved\s+successfully\b|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:保存|写入|修改|更新|创建)(?:了)?[^。！？\n]{0,24}(?:文件|[\w./-]+\.[a-z0-9]{1,5})`,
  "i",
);

const FILE_WRITE_WITH_TARGET_VERB_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:fixed|repaired|cleaned|formatted|refactored|saved|wrote|written|edited|updated|created|patched|modified)\b|(?:${CLAUSE_LEAD_PREFIX})(?:saved|wrote|written|edited|updated|created|patched|modified)\b|\b(?:was|were|has\s+been|have\s+been|is|are)\s+(?:now\s+|safely\s+)?(?:saved|written|updated|created|edited|patched|modified)\b)`,
  "i",
);

const FILE_DELETE_ACTOR_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:deleted|removed|erased|wiped|unlinked)\s+(?:the\s+|your\s+|that\s+|this\s+|all\s+)?(?:\d+\s+${OPT_FILE_ADJECTIVES}|${OPT_FILE_ADJECTIVES})?(?:files?\b|folders?\b|director(?:y|ies)\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_DELETE_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:deleted|removed|erased|wiped|unlinked)\s+(?:the\s+|your\s+|that\s+|this\s+|all\s+)?(?:\d+\s+${OPT_FILE_ADJECTIVES}|${OPT_FILE_ADJECTIVES})?(?:files?\b|folders?\b|director(?:y|ies)\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_DELETE_PASSIVE_RE = new RegExp(
  String.raw`\b(?:(?:\d+\s+)?${OPT_FILE_ADJECTIVES}files?|folders?|director(?:y|ies)|${FILE_PATH_TOKEN_PATTERN})\s+(?:was|were|has\s+been|have\s+been|is|are)\s+(?:now\s+)?(?:deleted|removed|erased|wiped|unlinked)\b|\b(?:\d+\s+)?${OPT_FILE_ADJECTIVES}files?\s+(?:deleted|removed)\b|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:删除|移除)(?:了)?[^。！？\n]{0,24}(?:文件|目录|[\w./-]+\.[a-z0-9]{1,5})`,
  "i",
);

const FILE_READ_ACTOR_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+)?read\s+(?:the\s+file\s+)?(?:${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const TEST_RUN_CLAIM_RE =
  /\b(?:all\s+\d*\s*(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed|\d+\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed|\d+\s+test\s+files?\s+passed|tests?\s+(?:all\s+)?passed|test\s+suite\s+(?:passed|succeeded|is\s+green)|passed\s+(?:all\s+)?\d*\s*(?:[a-z][a-z0-9_-]*\s+){0,2}tests?)\b/i;

const BUILD_CLAIM_RE = new RegExp(
  String.raw`\b(?:build\s+(?:succeeded|passed|completed|finished\s+successfully)|compiled\s+(?:cleanly|successfully)|${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:built|compiled)\s+(?:the\s+|your\s+)?(?:project|app|binary|package|code|workspace|repo|bundle))\b`,
  "i",
);

const COMMAND_CLAIM_RE = new RegExp(
  String.raw`\b(?:command\s+(?:succeeded|completed|finished|ran\s+successfully)|exit\s+code\s+0|${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:ran|executed|installed|deployed|published)\s+(?:the\s+|your\s+|that\s+)?(?:command|script|package|dependency|release|build|deployment|migration|job))\b`,
  "i",
);

const KNOWN_SERVICE_NAMES_PATTERN =
  String.raw`(?:nginx|postgres(?:ql)?|redis(?:-server)?|docker|podman|systemd|mysql|mariadb|mongo(?:db)?|apache2?|caddy|sshd?|httpd|memcached|rabbitmq|kafka|elasticsearch|haproxy|traefik|envoy|kubelet|ollama|llama-server|postfix|dovecot|crond?|cups|firewalld|ufw)`;

const SERVICE_NOUN_PATTERN =
  String.raw`(?:service|server|daemon|container|worker|database|db|unit|broker|proxy)`;

const SERVICE_VERB_PATTERN = String.raw`(restarted|reloaded|started|stopped|halted|killed|shut\s+down)`;

const SERVICE_ACTIVE_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?|${CLAUSE_LEAD_PREFIX})${SERVICE_VERB_PATTERN}\s+(?:the\s+|your\s+)?(?:(${KNOWN_SERVICE_NAMES_PATTERN})(?:\s+${SERVICE_NOUN_PATTERN})?|([\w.-]+)\s+${SERVICE_NOUN_PATTERN}|(${SERVICE_NOUN_PATTERN}))\b`,
  "gi",
);

const SERVICE_PASSIVE_CLAIM_RE = new RegExp(
  String.raw`\b(?:the\s+|your\s+)?(?:(${KNOWN_SERVICE_NAMES_PATTERN})(?:\s+${SERVICE_NOUN_PATTERN})?|([\w.-]+)\s+${SERVICE_NOUN_PATTERN}|(${SERVICE_NOUN_PATTERN}))\s+(?:has\s+been\s+|was\s+|is\s+(?:now\s+)?)${SERVICE_VERB_PATTERN}\b`,
  "gi",
);

const GENERIC_SERVICE_WORDS = new Set([
  "the",
  "your",
  "my",
  "a",
  "an",
  "that",
  "this",
  "local",
  "main",
  "web",
  "app",
  "background",
  "service",
  "server",
  "daemon",
  "container",
  "worker",
  "database",
  "db",
  "unit",
  "broker",
  "proxy",
]);

function mapClaimServiceVerbToKind(verb: string): ServiceActionKind {
  const clean = verb.trim().toLowerCase().replace(/\s+/g, " ");
  if (clean === "started") return "service_start";
  if (clean === "stopped" || clean === "halted" || clean === "killed" || clean === "shut down") {
    return "service_stop";
  }
  if (clean === "reloaded") return "service_reload";
  return "service_restart";
}

const REMINDER_CLAIM_RE = new RegExp(
  String.raw`\b(?:${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:set|created|scheduled|added)\s+(?:up\s+)?(?:a\s+|an\s+|the\s+|your\s+)?(?:[\w-]+\s+){0,3}(?:reminder|timer|alarm|appointment|calendar\s+(?:event|entry))|(?:reminder|timer|alarm)\s+(?:is\s+|has\s+been\s+)?(?:now\s+)?(?:set|created|scheduled)|^\W*(?:timer|reminder)\s+set\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:设置|设定|设好|创建|添加)(?:了)?[^。！？\n]{0,32}(?:提醒|闹钟|计时器|日程)|(?:リマインダー|タイマー|アラーム|予定)[^。！？\n]{0,14}(?:セット|設定|登録)(?:した|しました|完了|済み)`,
  "i",
);

const NOTE_SAVE_CLAIM_RE = new RegExp(
  String.raw`\b(?:${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:saved|stored|noted|logged|recorded|remembered|created|added)\b[^.!?\n]{0,40}\b(?:memory|long-term\s+storage|notes?\b|deck\s+log|ship's\s+log)|(?:(?:now\s+(?:safely\s+)?(?:saved|stored|noted|logged|recorded)\s+(?:in|to|into))|(?:(?:saved|stored|noted|logged|recorded)\s+(?:to|into)))\s+(?:my|astra's|her|our|the\s+ship's)\s+(?:own\s+)?(?:memory|notes?|deck\s+log|log|long-term\s+storage)|${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:created|saved|added)\s+(?:a\s+|the\s+|your\s+|that\s+|this\s+)?note\b|(?:${CLAUSE_LEAD_PREFIX})(?:saved|stored|recorded|logged|created)\s+(?:a\s+|the\s+|your\s+|that\s+|this\s+)?note\b|(?:the\s+|your\s+|that\s+|this\s+)?note\s+(?:is\s+|has\s+been\s+|was\s+)?(?:now\s+)?(?:saved|stored|recorded|logged)\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:记住|记下|记录)|(?:メモ|ノート)[^。！？\n]{0,14}(?:保存|記録)(?:した|しました|完了|済み)|覚えた(?!(?:こと|の|もの|人|日|時))|覚えました`,
  "i",
);

const NOTE_DELETE_CLAIM_RE = new RegExp(
  String.raw`\b(?:${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:deleted|removed|forgotten|forgot|cleared|erased)\s+(?:that\s+|the\s+|your\s+|this\s+)?(?:memory|note)\b|(?:note|memory)\b[^.!?\n]{0,40}\b(?:is\s+now\s+|has\s+been\s+)?(?:gone|deleted|removed|forgotten|cleared)\s+(?:from\s+(?:my|astra's|her)\s+(?:long-term\s+)?(?:memory|storage|notes?)))\b`,
  "i",
);

const MESSAGE_SEND_CLAIM_RE = new RegExp(
  String.raw`(?:(?:\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?|(?:${CLAUSE_LEAD_PREFIX}))(?:(?:sent|delivered|dispatched|posted|forwarded)\s+(?:(?:the\s+|that\s+|your\s+|an?\s+)?(?:email|mail|message|reply|sms|text|slack|discord|notification|update|report)\b|["'\`(\[<]*[A-Za-z][\w.-]*(?:\s+[A-Za-z][\w.-]*)?["'\`)\]>]*\s+(?:an?\s+|the\s+|your\s+)?(?:email|mail|message|reply|sms|text|update|report)\b)|(?:emailed|messaged|texted|dmed|dm'd|slacked)\s+["'\`(\[<]*@?[A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?)|\b(?:email|mail|message|reply|sms)\s+(?:to\s+[^.!?\n]{1,60}?)?(?:has\s+been\s+|was\s+|is\s+now\s+)?(?:sent|delivered|dispatched)\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:发送|发出|寄出)(?:了)?[^。！？\n]{0,20}(?:邮件|消息|短信|通知)`,
  "i",
);

const NON_RECIPIENT_DIRECT_OBJECTS = new Set([
  "the",
  "a",
  "an",
  "it",
  "that",
  "this",
  "them",
  "my",
  "your",
  "her",
  "his",
  "our",
  "their",
  "all",
  "new",
  "quick",
  "short",
  "final",
  "updated",
  "urgent",
  "important",
  "confirmation",
  "reminder",
  "email",
  "mail",
  "message",
  "reply",
  "sms",
  "text",
  "report",
  "update",
  "file",
  "note",
  "link",
  "copy",
  "summary",
  "draft",
  "notification",
  "out",
  "over",
  "back",
  "off",
]);

const NON_RECIPIENT_TO_WORDS = new Set([
  "confirm",
  "check",
  "verify",
  "ask",
  "tell",
  "let",
  "notify",
  "remind",
  "update",
  "say",
  "inform",
  "follow",
  "schedule",
  "explain",
  "share",
  "request",
  "clarify",
  "report",
  "see",
  "make",
  "get",
  "be",
  "do",
  "have",
  "keep",
  "send",
  "discuss",
  "review",
  "approve",
  "cancel",
  "reschedule",
  "thank",
  "invite",
  "welcome",
  "coordinate",
  "finalize",
  "resolve",
  "fix",
  "test",
  "run",
  "start",
  "stop",
  "restart",
  "save",
  "delete",
  "remove",
  "paste",
  "work",
  "help",
  "ensure",
  "prevent",
  "avoid",
  "complete",
  "finish",
  "close",
  "open",
  "read",
  "write",
  "add",
  "set",
  "give",
  "take",
  "show",
  "bring",
  "find",
  "look",
  "go",
  "come",
  "try",
  "use",
  "plan",
  "prepare",
  "handle",
  "address",
  "answer",
  "reply",
  "respond",
  "proceed",
  "continue",
  "begin",
  "end",
  "wait",
  "stay",
  "leave",
  "move",
  "change",
  "switch",
  "turn",
  "put",
  "place",
  "hold",
  "pass",
  "build",
  "deploy",
  "install",
  "create",
  "edit",
  "log",
  "note",
  "record",
  "store",
  "remember",
  "forget",
  "clear",
  "clean",
  "reset",
  "sync",
  "push",
  "pull",
  "merge",
  "commit",
  "back",
  "here",
  "there",
  "now",
  "today",
  "tomorrow",
  "yesterday",
  "it",
  "that",
  "this",
  "them",
  "meeting",
  "call",
  "event",
  "thread",
  "conversation",
  "discussion",
  "topic",
  "issue",
  "question",
  "problem",
  "error",
  "bug",
  "file",
  "folder",
  "directory",
  "disk",
  "clipboard",
  "screen",
  "draft",
  "drafts",
  "inbox",
  "queue",
]);

function pushCleanedClaimRecipient(out: Set<string>, raw: string): void {
  const stripped = raw
    .trim()
    .replace(/^["'`(<[{]+|["'`>),.;:!?\]]+$/g, "")
    .replace(/\s+/g, " ");
  if (!stripped) return;
  if (stripped.includes("@") && !stripped.startsWith("@")) {
    out.add(stripped.toLowerCase());
    return;
  }
  const withoutPossessive = stripped
    .replace(/^(?:the|my|your|our|her|his|a|an)\s+/i, "")
    .trim();
  if (!withoutPossessive) return;
  const lower = withoutPossessive.toLowerCase();
  const firstWord = lower.replace(/^[@#]/, "").split(/\s+/)[0] ?? "";
  if (!firstWord || NON_RECIPIENT_TO_WORDS.has(firstWord)) return;
  if (/^\d+$/.test(firstWord)) return;
  out.add(lower);
}

function extractClaimRecipients(sentence: string): string[] {
  const out = new Set<string>();

  // 1. Direct recipient of `emailed / messaged / texted / dmed / slacked <Recipient>` (incl. quoted/parenthesized)
  const secondNameStop =
    "(?:about|regarding|with|saying|asking|telling|confirming|mentioning|letting|for|from|at|on|in|by|via|over|through|using|to|that|which|who|because|since|as|and|or|but|an?|the|your|my|our|her|his|this|email|mail|message|reply|sms|text|update|report|note|invite|link|today|yesterday|now|already|just|earlier|back|again|successfully|yesterday)";
  const directRe = new RegExp(
    String.raw`\b(?:emailed|messaged|texted|dmed|dm'd|slacked)\s+["'\`(\[{]*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|[@#][\w.-]+|(?:(?:your|my|the)\s+)?[A-Za-z][\w.-]*(?:\s+(?!${secondNameStop}\b)[A-Za-z][\w.-]+)?(?:\s+and\s+["'\`(\[{]*[A-Za-z][\w.-]*["'\`)\]>}]*)?)["'\`)\]>}]*`,
    "gi",
  );
  let m: RegExpExecArray | null;
  while ((m = directRe.exec(sentence)) !== null) {
    const raw = m[1]?.trim() ?? "";
    if (!raw) continue;
    const firstWord = raw
      .toLowerCase()
      .replace(/^["'`(<[{]+/, "")
      .replace(/^(?:the|a|an|my|your)\s+/, "")
      .split(/\s+/)[0] ?? "";
    if (NON_RECIPIENT_DIRECT_OBJECTS.has(firstWord)) continue;
    for (const part of raw.split(/\s+and\s+|,\s*/i)) {
      pushCleanedClaimRecipient(out, part);
    }
  }

  // 2. Indirect object: `Sent Bob an email` / `I sent bob an email` / `I sent "Bob" an email`
  const indirectRe = new RegExp(
    String.raw`\b(?:sent|delivered|dispatched|forwarded)\s+["'\`(\[{]*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|[@#]?[A-Za-z][\w.-]*(?:\s+(?!${secondNameStop}\b)[A-Za-z][\w.-]+)?)["'\`)\]>}]*\s+(?:an?\s+|the\s+|your\s+|my\s+)?(?:email|mail|message|reply|sms|text|update|report|note|invite|link)\b`,
    "gi",
  );
  while ((m = indirectRe.exec(sentence)) !== null) {
    const candidate = m[1]?.trim() ?? "";
    if (!candidate) continue;
    const firstWord = candidate.toLowerCase().replace(/^[@#]/, "").split(/\s+/)[0] ?? "";
    if (NON_RECIPIENT_DIRECT_OBJECTS.has(firstWord)) continue;
    pushCleanedClaimRecipient(out, candidate);
  }

  // 3. Prepositional `to <Recipient>`: allow dots inside emails (`alice@example.com`) and
  //    quoted/parenthesized/bracketed names (`"Bob"`, `(Bob)`, `[Bob]`, `<bob@example.com>`).
  const toRe =
    /\bto\s+((?:(?![.!?](?:\s|$)|[;:\n])[^\n;:])+?)(?=\s+(?:about|regarding|re:|with|saying|asking|telling|confirming|mentioning|letting|for|from|at|on|in|by|via|over|through|using|that|which|who|because|since|as|to|so|but|has|was|is)\b|[.!?](?:\s|$)|[;:\n]|$)/gi;
  while ((m = toRe.exec(sentence)) !== null) {
    const phrase = m[1]?.trim() ?? "";
    if (!phrase) continue;
    EMAIL_ADDR_RE.lastIndex = 0;
    let foundEmail = false;
    let em: RegExpExecArray | null;
    while ((em = EMAIL_ADDR_RE.exec(phrase)) !== null) {
      if (em[1]) {
        out.add(em[1].toLowerCase());
        foundEmail = true;
      }
    }
    if (foundEmail) continue;
    for (const part of phrase.split(/\s+and\s+|,\s*/i)) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      if (cleaned.split(/\s+/).length > 3) continue;
      pushCleanedClaimRecipient(out, cleaned);
    }
  }

  return [...out];
}

const MUTATION_VERB_RE =
  /\b(?:saved|wrote|written|edited|created|updated|deleted|removed|restarted|started|stopped|reloaded|sent|emailed|messaged|deployed|published|installed|built|compiled|scheduled|forgotten|forgot)\b/i;

export type CompletionClaimKind = Exclude<ReceiptActionKind, "read_only" | "other">;

export type ClaimCountMetric = keyof ReceiptCounts;

export interface ClaimCountExpectation {
  metric: ClaimCountMetric;
  value: number;
}

export interface ExtractedCompletionClaim {
  kind: CompletionClaimKind;
  targets: string[];
  directories?: string[];
  recipients?: string[];
  expectedCounts?: ClaimCountExpectation[];
  allowNoteSaveFallback?: boolean;
}

function extractTestClaimCounts(sentence: string): ClaimCountExpectation[] {
  const counts: ClaimCountExpectation[] = [];
  const tfMatch = /\b(?:all\s+)?(\d+)\s+test\s+files?\s+passed\b/i.exec(sentence);
  if (tfMatch?.[1]) {
    counts.push({ metric: "testFilesPassed", value: Number.parseInt(tfMatch[1], 10) });
  }
  const tpMatch =
    /\b(?:all\s+)?(\d+)\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed\b/i.exec(
      sentence,
    ) ??
    /\bpassed\s+(?:all\s+)?(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\b/i.exec(sentence);
  if (tpMatch?.[1]) {
    counts.push({ metric: "testsPassed", value: Number.parseInt(tpMatch[1], 10) });
  }
  const tfFailMatch = /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+failed\b/i.exec(sentence);
  if (tfFailMatch?.[1]) {
    counts.push({ metric: "testsFailed", value: Number.parseInt(tfFailMatch[1], 10) });
  }
  return counts;
}

function extractFileDeleteClaimCounts(sentence: string): ClaimCountExpectation[] {
  const m =
    /\b(?:deleted|removed|erased|wiped|unlinked)\s+(?:all\s+)?(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b/i.exec(
      sentence,
    ) ??
    /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\s+(?:were\s+|have\s+been\s+|are\s+)?(?:deleted|removed|erased|wiped|unlinked)\b/i.exec(
      sentence,
    );
  return m?.[1] ? [{ metric: "filesDeleted", value: Number.parseInt(m[1], 10) }] : [];
}

function extractFileWriteClaimCounts(sentence: string): ClaimCountExpectation[] {
  const created =
    /\bcreated\s+(?:all\s+)?(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b/i.exec(sentence) ??
    /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\s+(?:were\s+|have\s+been\s+|are\s+)?created\b/i.exec(
      sentence,
    );
  if (created?.[1]) {
    return [{ metric: "filesCreated", value: Number.parseInt(created[1], 10) }];
  }
  const written =
    /\b(?:saved|wrote|written|updated|edited|modified)\s+(?:all\s+)?(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b/i.exec(
      sentence,
    ) ??
    /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\s+(?:were\s+|have\s+been\s+|are\s+)?(?:saved|written|updated|edited|modified)\b/i.exec(
      sentence,
    );
  return written?.[1] ? [{ metric: "filesWritten", value: Number.parseInt(written[1], 10) }] : [];
}

function matchNotGuardedByPrefix(re: RegExp, sentence: string): boolean {
  const m = re.exec(sentence);
  if (!m) return false;
  return !hasModalOrSecondPersonPrefix(sentence, m.index);
}

/**
 * Extracts all concrete completion claims (and explicit file paths, directories, recipients,
 * service targets, quantities, and exact operation kinds) asserted by a single sentence so
 * `CpuSpanVerifier` requires a matching verified execution receipt for EVERY claimed action (`P0-1`/`P0-2`).
 */
export function extractCompletionClaims(rawSentence: string): ExtractedCompletionClaim[] {
  const sentence = straightApostrophes(rawSentence);
  const claims: ExtractedCompletionClaim[] = [];
  const fileTargets = extractRawFileTargetsFromText(sentence);
  const directoryHints = extractClaimDirectoryHints(sentence, fileTargets);

  if (NOTE_DELETE_CLAIM_RE.test(sentence)) {
    claims.push({
      kind: "note_delete",
      targets: [],
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
    });
  }
  if (matchNotGuardedByPrefix(NOTE_SAVE_CLAIM_RE, sentence) && fileTargets.length === 0) {
    claims.push({
      kind: "note_save",
      targets: [],
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
    });
  }
  if (REMINDER_CLAIM_RE.test(sentence)) {
    claims.push({ kind: "reminder_create", targets: [] });
  }
  if (matchNotGuardedByPrefix(MESSAGE_SEND_CLAIM_RE, sentence)) {
    const recipients = extractClaimRecipients(sentence);
    claims.push({
      kind: "message_send",
      targets: [],
      ...(recipients.length > 0 ? { recipients } : {}),
    });
  }
  const isFileDelete =
    (matchNotGuardedByPrefix(FILE_DELETE_ACTOR_RE, sentence) ||
      matchNotGuardedByPrefix(FILE_DELETE_SUBJECTLESS_RE, sentence) ||
      FILE_DELETE_PASSIVE_RE.test(sentence)) &&
    !NOTE_DELETE_CLAIM_RE.test(sentence);
  const isFileWrite =
    (matchNotGuardedByPrefix(FILE_WRITE_ACTOR_OBJECT_RE, sentence) ||
      matchNotGuardedByPrefix(FILE_WRITE_SUBJECTLESS_RE, sentence) ||
      FILE_WRITE_PASSIVE_RE.test(sentence) ||
      (fileTargets.length > 0 && matchNotGuardedByPrefix(FILE_WRITE_WITH_TARGET_VERB_RE, sentence))) &&
    (fileTargets.length > 0 || /\bfiles?\b/i.test(sentence) || !NON_FILE_WRITING_OBJECTS_RE.test(sentence)) &&
    !(NOTE_SAVE_CLAIM_RE.test(sentence) && fileTargets.length === 0) &&
    !(REMINDER_CLAIM_RE.test(sentence) && fileTargets.length === 0);

  if (isFileDelete && isFileWrite) {
    // Compound sentence claiming BOTH write and delete (e.g. "I saved /alpha/a.md and deleted /alpha/b.md"):
    // scope targets per clause so each claim verifies against its own target path.
    const clauses = sentence.split(/\s+(?:and|then)\s+|[,;]\s*/i);
    const deleteTargets: string[] = [];
    const writeTargets: string[] = [];
    for (const clause of clauses) {
      const cTargets = extractRawFileTargetsFromText(clause);
      if (
        matchNotGuardedByPrefix(FILE_DELETE_ACTOR_RE, clause) ||
        matchNotGuardedByPrefix(FILE_DELETE_SUBJECTLESS_RE, clause) ||
        FILE_DELETE_PASSIVE_RE.test(clause)
      ) {
        deleteTargets.push(...cTargets);
      }
      if (
        matchNotGuardedByPrefix(FILE_WRITE_ACTOR_OBJECT_RE, clause) ||
        matchNotGuardedByPrefix(FILE_WRITE_SUBJECTLESS_RE, clause) ||
        FILE_WRITE_PASSIVE_RE.test(clause) ||
        (cTargets.length > 0 && matchNotGuardedByPrefix(FILE_WRITE_WITH_TARGET_VERB_RE, clause))
      ) {
        writeTargets.push(...cTargets);
      }
    }
    const delCounts = extractFileDeleteClaimCounts(sentence);
    const writeCounts = extractFileWriteClaimCounts(sentence);
    claims.push({
      kind: "file_delete",
      targets: [...new Set(deleteTargets.length > 0 ? deleteTargets : fileTargets)],
      ...(delCounts.length > 0 ? { expectedCounts: delCounts } : {}),
    });
    claims.push({
      kind: "file_write",
      targets: [...new Set(writeTargets.length > 0 ? writeTargets : fileTargets)],
      ...(writeCounts.length > 0 ? { expectedCounts: writeCounts } : {}),
    });
  } else if (isFileDelete) {
    const delCounts = extractFileDeleteClaimCounts(sentence);
    claims.push({
      kind: "file_delete",
      targets: fileTargets,
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      ...(delCounts.length > 0 ? { expectedCounts: delCounts } : {}),
    });
  } else if (isFileWrite) {
    // If a single sentence describes reading from a source file and writing to a destination file
    // (e.g. "Read four items from todo.txt and wrote the result to sorted.txt"), verify the
    // `from <source>` path against `file_read` and the destination path(s) against `file_write`.
    let writeFileTargets = fileTargets;
    const readFromTargets: string[] = [];
    if (fileTargets.length > 1) {
      const fromMatches = new Set<string>();
      const fromRe = new RegExp(String.raw`\bfrom\s+["'\`]?(${FILE_PATH_TOKEN_PATTERN})`, "gi");
      let fm: RegExpExecArray | null;
      while ((fm = fromRe.exec(sentence)) !== null) {
        if (fm[1]) {
          const norm = normalizePathTarget(fm[1]);
          if (norm) fromMatches.add(norm);
        }
      }
      if (fromMatches.size > 0 && fromMatches.size < fileTargets.length) {
        writeFileTargets = fileTargets.filter((t) => !fromMatches.has(t));
        for (const t of fromMatches) readFromTargets.push(t);
      }
    }
    const writeCounts = extractFileWriteClaimCounts(sentence);
    const allowNoteSaveFallback =
      writeFileTargets.length === 0 &&
      directoryHints.length === 0 &&
      writeCounts.length === 0 &&
      !/\bfiles?\b/i.test(sentence) &&
      /\bsaved\s+(?:it|that|this)\b/i.test(sentence);
    claims.push({
      kind: "file_write",
      targets: writeFileTargets,
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      ...(writeCounts.length > 0 ? { expectedCounts: writeCounts } : {}),
      ...(allowNoteSaveFallback ? { allowNoteSaveFallback: true } : {}),
    });
    if (readFromTargets.length > 0) {
      claims.push({
        kind: "file_read",
        targets: readFromTargets,
      });
    }
  }
  if (
    fileTargets.length > 0 &&
    !isFileWrite &&
    !isFileDelete &&
    matchNotGuardedByPrefix(FILE_READ_ACTOR_RE, sentence)
  ) {
    claims.push({
      kind: "file_read",
      targets: fileTargets,
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
    });
  }
  if (TEST_RUN_CLAIM_RE.test(sentence)) {
    const testCounts = extractTestClaimCounts(sentence);
    claims.push({
      kind: "test_run",
      targets: [],
      ...(testCounts.length > 0 ? { expectedCounts: testCounts } : {}),
    });
  }
  if (BUILD_CLAIM_RE.test(sentence)) {
    claims.push({ kind: "build_run", targets: [] });
  }
  if (COMMAND_CLAIM_RE.test(sentence)) {
    claims.push({ kind: "command", targets: [] });
  }

  // Extract ALL distinct service operations (`service_start`, `service_stop`, `service_restart`, `service_reload`).
  const seenServiceClaims = new Set<string>();
  const recordServiceClaim = (verb: string, rawTarget: string | undefined): void => {
    const kind = mapClaimServiceVerbToKind(verb);
    const clean = rawTarget ? normalizeTargetToken(rawTarget) : "";
    const svcTargets = clean && !GENERIC_SERVICE_WORDS.has(clean) ? [clean] : [];
    const dedupKey = `${kind}:${svcTargets.join(",")}`;
    if (seenServiceClaims.has(dedupKey)) return;
    seenServiceClaims.add(dedupKey);
    claims.push({ kind, targets: svcTargets });
  };

  SERVICE_ACTIVE_CLAIM_RE.lastIndex = 0;
  let svcMatch: RegExpExecArray | null;
  while ((svcMatch = SERVICE_ACTIVE_CLAIM_RE.exec(sentence)) !== null) {
    if (hasModalOrSecondPersonPrefix(sentence, svcMatch.index)) continue;
    const verb = svcMatch[1];
    if (!verb) continue;
    recordServiceClaim(verb, svcMatch[2] ?? svcMatch[3]);
  }
  SERVICE_PASSIVE_CLAIM_RE.lastIndex = 0;
  while ((svcMatch = SERVICE_PASSIVE_CLAIM_RE.exec(sentence)) !== null) {
    const verb = svcMatch[4];
    if (!verb) continue;
    recordServiceClaim(verb, svcMatch[1] ?? svcMatch[2]);
  }

  return claims;
}

const SAFE_LIVE_BANTER_WORD_RE =
  /^(?:hi|hey|hello|howdy|greetings|welcome|good|morning|afternoon|evening|night|cheers|captain|commander|chief|friend|there|how|how's|what's|happy|glad|nice|lovely|wonderful|great|awesome|thanks|thank|you're|hang|ready|to|dive|jump|roll|in)$/i;

/**
 * Fail-closed streaming token classifier (`P0-2`): returns `false` ONLY for provably safe
 * standalone conversational greeting/warmth tokens (so normal banter like `"Good morning, Captain!"`
 * streams live word-by-word with minimal latency), and returns `true` for EVERY other token
 * (adverbs, determiners, pronouns, negations, verbs, paths, digits, CJK, custom PascalCase
 * identifiers, etc.) so `MoodStream` holds the full sentence intact for `CpuSpanVerifier` with
 * ZERO partial-sentence leaks and ZERO stripped negation/context.
 */
export function isPotentialClaimTriggerToken(rawToken: string): boolean {
  const norm = straightApostrophes(rawToken);
  if (/[\u3000-\u9fff\uf900-\ufaff\u3040-\u30ff]/.test(norm)) return true;
  if (/[\d/\\@]/.test(norm)) return true;
  if (/[—–:;]/.test(norm)) return true;
  const cleaned = norm.replace(/^["'`(*_[{<]+|["'`)*_\]}>,!?]+$/g, "");
  if (!cleaned) return false;
  let end = cleaned.length;
  while (end > 0 && cleaned[end - 1] === ".") end -= 1;
  const word = cleaned.slice(0, end);
  if (!word || word.includes(".")) return true;
  return !SAFE_LIVE_BANTER_WORD_RE.test(word);
}

/**
 * Streaming sentence boundary detector shared with `MoodStream` pre-emission verification (`P0-2`).
 * Returns the exclusive end index of the first complete sentence/line in `buffer`, or `-1` when
 * more characters are required to decide safely (never splitting inside filenames like `notes.md`,
 * emails like `alice@example.com`, decimals like `14.5`, or version strings like `v2.0`).
 */
export function findStreamingSentenceEnd(buffer: string, final: boolean): number {
  const n = buffer.length;
  for (let i = 0; i < n; i += 1) {
    const ch = buffer[i] ?? "";
    if (ch === "\n") {
      return i + 1;
    }
    if (ch === "。" || ch === "！" || ch === "？") {
      let endIdx = i;
      while (endIdx + 1 < n && /[。！？!?]/.test(buffer[endIdx + 1] ?? "")) endIdx += 1;
      while (endIdx + 1 < n && /["'”’」』)\]]/.test(buffer[endIdx + 1] ?? "")) endIdx += 1;
      return endIdx + 1;
    }
    if (ch === "." || ch === "!" || ch === "?") {
      const prev = i > 0 ? (buffer[i - 1] ?? "") : "";
      let endIdx = i;
      while (
        endIdx + 1 < n &&
        (buffer[endIdx + 1] === "." || buffer[endIdx + 1] === "!" || buffer[endIdx + 1] === "?")
      ) {
        endIdx += 1;
      }
      if (endIdx + 1 === n && !final) {
        // Hold punctuation at the streaming frontier so `notes.` + `md` never splits prematurely.
        return -1;
      }
      const afterPunct = endIdx + 1 < n ? (buffer[endIdx + 1] ?? "") : "";
      if (ch === "." && endIdx === i && /[A-Za-z0-9_]/.test(afterPunct)) {
        continue;
      }
      if (ch === "." && endIdx === i && /\d/.test(prev) && /\d/.test(afterPunct)) {
        continue;
      }
      let cut = endIdx + 1;
      while (cut < n && /["'”’」』)\]]/.test(buffer[cut] ?? "")) cut += 1;
      if (cut === n && !final) {
        return -1;
      }
      const nextAfterClose = cut < n ? (buffer[cut] ?? "") : "";
      if (nextAfterClose === "" && final) {
        return cut;
      }
      if (/[\s\n\u3000-\u9fff\uf900-\ufaff]/.test(nextAfterClose)) {
        while (cut < n && (buffer[cut] === " " || buffer[cut] === "\t")) cut += 1;
        return cut;
      }
    }
  }
  return final && n > 0 ? n : -1;
}

function splitVerifiableSentences(
  text: string,
): { sentence: string; start: number; end: number }[] {
  const out: { sentence: string; start: number; end: number }[] = [];
  const n = text.length;
  let segStart = 0;

  const pushSegment = (rawEnd: number): void => {
    let s = segStart;
    let e = rawEnd;
    while (s < e && /\s/.test(text[s] ?? "")) s += 1;
    while (e > s && /\s/.test(text[e - 1] ?? "")) e -= 1;
    if (e > s) {
      out.push({ sentence: text.slice(s, e), start: s, end: e });
    }
    segStart = rawEnd;
  };

  for (let i = 0; i < n; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "\n") {
      pushSegment(i + 1);
      continue;
    }
    if (ch === "。" || ch === "！" || ch === "？") {
      while (i + 1 < n && /[。！？!?]/.test(text[i + 1] ?? "")) i += 1;
      while (i + 1 < n && /["'”’」』)\]]/.test(text[i + 1] ?? "")) i += 1;
      pushSegment(i + 1);
      continue;
    }
    if (ch === "." || ch === "!" || ch === "?") {
      const prev = i > 0 ? (text[i - 1] ?? "") : "";
      let endIdx = i;
      while (endIdx + 1 < n && (text[endIdx + 1] === "." || text[endIdx + 1] === "!" || text[endIdx + 1] === "?")) {
        endIdx += 1;
      }
      const afterPunct = endIdx + 1 < n ? (text[endIdx + 1] ?? "") : "";
      // Never split inside filenames (`notes.md`, `config.yaml`), emails (`alice@example.com`),
      // decimals (`14.5`, `22.04`), or version strings (`v2.0`).
      if (ch === "." && endIdx === i && /[A-Za-z0-9_]/.test(afterPunct)) {
        continue;
      }
      if (ch === "." && endIdx === i && /\d/.test(prev) && /\d/.test(afterPunct)) {
        continue;
      }
      let cut = endIdx + 1;
      while (cut < n && /["'”’」』)\]]/.test(text[cut] ?? "")) cut += 1;
      const nextAfterClose = cut < n ? (text[cut] ?? "") : "";
      if (nextAfterClose === "" || /[\s\n\u3000-\u9fff\uf900-\ufaff]/.test(nextAfterClose)) {
        i = cut - 1;
        pushSegment(cut);
      }
    }
  }
  if (segStart < n) pushSegment(n);
  return out;
}

/**
 * VeriScore-style sentence filter (arXiv:2406.19276): cleanly separates verifiable action/factual
 * claims from conversational banter, warmth, greetings, and questions so companion personality
 * is never falsely flagged by groundedness verification.
 */
export function classifyVerifiableSentences(reply: string): ClassifiedSentence[] {
  const out: ClassifiedSentence[] = [];
  for (const { sentence: trimmed, start, end } of splitVerifiableSentences(reply)) {
    const normalized = straightApostrophes(trimmed);
    const extracted = extractCompletionClaims(normalized);
    const hasFileTargets = extractRawFileTargetsFromText(normalized).length > 0;
    if (normalized.endsWith("?") || normalized.endsWith("？")) {
      out.push({ sentence: trimmed, start, end, verifiable: false, kind: "banter_or_question" });
    } else if (
      extracted.length > 0 ||
      (ACTION_COMPLETION_CLAIM_RE.test(normalized) &&
        (hasFileTargets || !NON_FILE_WRITING_OBJECTS_RE.test(normalized)))
    ) {
      out.push({ sentence: trimmed, start, end, verifiable: true, kind: "action_claim" });
    } else if (/\b\d+(?:\.\d+)?(?:\s*(?:%|GB|MB|MiB|GiB|ms|s|files?|tests?|errors?))\b|\/[\w.-]+\/[\w.-]+/.test(normalized)) {
      out.push({ sentence: trimmed, start, end, verifiable: true, kind: "factual_claim" });
    } else if (QUESTION_OR_BANTER_RE.test(normalized)) {
      out.push({ sentence: trimmed, start, end, verifiable: false, kind: "banter_or_question" });
    } else {
      out.push({ sentence: trimmed, start, end, verifiable: false, kind: "banter_or_question" });
    }
  }
  return out;
}

export interface UngroundedSpan {
  sentence: string;
  start: number;
  end: number;
  reason: string;
}

export interface SpanVerificationResult {
  verified: boolean;
  ungroundedSpans: UngroundedSpan[];
  verifiedClaimCount: number;
  banterSentenceCount: number;
  guardedReply?: string;
  cautionNotice?: string;
  latencyMs: number;
}

/** Pluggable zero-VRAM local ONNX NLI / span classifier seam (TinyLettuce / LettuceDetect / HHEM-2.1). */
export interface OnnxSpanVerifierAdapter {
  readonly id: string;
  scoreEntailment(claim: string, evidence: string): Promise<{ entailed: boolean; score: number }>;
}

/** Future custom `llama.cpp` internal hidden-state / attention probe seam (SEPs / Lookback Lens). */
export interface HiddenStateProbeAdapter {
  readonly id: string;
  scoreUncertainty(input: {
    tokenLogprobs?: readonly { token: string; logprob: number }[];
    hiddenStateSummary?: readonly number[];
  }): { uncertainty: number; shouldAbstain: boolean };
}

function inferReceiptActionKinds(receipt: VerifiedToolReceipt): ReceiptActionKind[] {
  if (Array.isArray(receipt.actionKinds) && receipt.actionKinds.length > 0) {
    return receipt.actionKinds;
  }
  return classifyReceiptEvidence(receipt.tool, null, "", receipt.stateDiffSummary).actionKinds;
}

function inferReceiptFilePaths(receipt: VerifiedToolReceipt): {
  fullPaths: string[];
  bareBasenames: string[];
} {
  const fullPaths = new Set<string>();
  const bareBasenames = new Set<string>();
  const rawSources: string[] = [];

  if (Array.isArray(receipt.filePaths) && receipt.filePaths.length > 0) {
    rawSources.push(...receipt.filePaths);
  } else {
    for (const t of receipt.targets ?? []) rawSources.push(t);
    for (const extracted of extractRawFileTargetsFromText(receipt.stateDiffSummary)) {
      rawSources.push(extracted);
    }
  }

  for (const raw of rawSources) {
    const norm = normalizePathTarget(raw);
    if (!norm) continue;
    if (hasDirectoryPrefix(norm)) {
      fullPaths.add(norm);
    } else {
      bareBasenames.add(norm);
    }
  }
  return { fullPaths: [...fullPaths], bareBasenames: [...bareBasenames] };
}

function receiptMatchesFileTargets(
  receipt: VerifiedToolReceipt,
  claimTargets: readonly string[],
  claimedDirectories: readonly string[],
): boolean {
  if (claimTargets.length === 0 && claimedDirectories.length === 0) return true;
  const { fullPaths, bareBasenames } = inferReceiptFilePaths(receipt);
  const matchesDirHint = (rp: string): boolean => {
    if (claimedDirectories.length === 0) return true;
    return claimedDirectories.some((dir) => {
      const normDir = normalizePathTarget(dir);
      if (normDir.startsWith("~/")) {
        const homeSuffix = normDir.slice(2);
        return (
          rp === normDir ||
          rp.startsWith(`${normDir}/`) ||
          (/^\/(?:home|users|root)\//.test(rp) && rp.includes(`/${homeSuffix}/`))
        );
      }
      return rp === normDir || rp.startsWith(`${normDir}/`);
    });
  };

  if (claimTargets.length === 0) {
    return fullPaths.some((rp) => matchesDirHint(rp));
  }

  for (const rawClaimed of claimTargets) {
    const claimed = normalizePathTarget(rawClaimed);
    if (!claimed) continue;
    if (claimed.startsWith("~/")) {
      const homeRel = claimed.slice(2);
      const matched = fullPaths.some(
        (rp) =>
          (rp === claimed || (/^\/(?:home|users|root)\//.test(rp) && rp.endsWith(`/${homeRel}`))) &&
          matchesDirHint(rp),
      );
      if (!matched) return false;
    } else if (isAbsolutePathTarget(claimed)) {
      // Explicit absolute path (e.g. `/beta/notes.md`): require exact normalized full path match!
      // NEVER match basename-only (`notes.md`) against a different directory (`/alpha/notes.md`).
      if (!fullPaths.some((rp) => rp === claimed && matchesDirHint(rp))) {
        return false;
      }
    } else if (hasDirectoryPrefix(claimed)) {
      // Explicit relative directory prefix (e.g. `beta/notes.md`): match exact or `/beta/notes.md` suffix.
      if (!fullPaths.some((rp) => (rp === claimed || rp.endsWith(`/${claimed}`)) && matchesDirHint(rp))) {
        return false;
      }
    } else if (claimedDirectories.length > 0) {
      // Basename + explicit directory hint (e.g. `notes.md in /beta`): require full path inside that dir.
      if (!fullPaths.some((rp) => (rp === claimed || rp.endsWith(`/${claimed}`)) && matchesDirHint(rp))) {
        return false;
      }
    } else {
      // Unambiguous bare basename (`notes.md`) with no conflicting directory claimed.
      const matched =
        fullPaths.some((rp) => rp === claimed || rp.endsWith(`/${claimed}`)) ||
        bareBasenames.includes(claimed);
      if (!matched) return false;
    }
  }
  return true;
}

function normalizeServiceAlias(name: string): string {
  const clean = normalizeTargetToken(name).replace(/\.service$/i, "");
  if (clean === "postgresql") return "postgres";
  if (clean === "redis-server") return "redis";
  if (clean === "mongodb") return "mongo";
  if (clean === "apache2") return "apache";
  if (clean === "sshd") return "ssh";
  return clean;
}

function inferReceiptServices(receipt: VerifiedToolReceipt): string[] {
  const out = new Set<string>();
  if (Array.isArray(receipt.serviceTargets) && receipt.serviceTargets.length > 0) {
    for (const s of receipt.serviceTargets) out.add(normalizeServiceAlias(s));
    return [...out];
  }
  for (const t of receipt.targets ?? []) {
    const clean = normalizeTargetToken(t);
    if (clean && !clean.includes(" ")) out.add(normalizeServiceAlias(clean));
  }
  for (const sc of extractServiceCommandsFromShell(receipt.stateDiffSummary)) {
    if (sc.service) out.add(normalizeServiceAlias(sc.service));
  }
  return [...out];
}

function receiptMatchesServiceTargets(
  receipt: VerifiedToolReceipt,
  claimTargets: readonly string[],
): boolean {
  if (claimTargets.length === 0) return true;
  const verifiedServices = inferReceiptServices(receipt);
  if (verifiedServices.length === 0) return false;
  for (const raw of claimTargets) {
    const wanted = normalizeServiceAlias(raw);
    if (!wanted) continue;
    if (!verifiedServices.includes(wanted)) return false;
  }
  return true;
}

function inferReceiptRecipients(receipt: VerifiedToolReceipt): string[] {
  const out = new Set<string>();
  if (Array.isArray(receipt.recipients) && receipt.recipients.length > 0) {
    for (const r of receipt.recipients) out.add(r.trim().toLowerCase());
  } else {
    for (const t of receipt.targets ?? []) {
      addRecipientTokens(out, t);
    }
    extractReceiptRecipientsFromResult(receipt.stateDiffSummary, out);
  }
  return [...out];
}

function singleRecipientMatches(claimedRaw: string, verifiedRecipients: readonly string[]): boolean {
  const claimed = claimedRaw.trim().toLowerCase().replace(/^@/, "");
  if (!claimed) return true;
  if (verifiedRecipients.length === 0) return false;
  const claimedIsEmail = claimed.includes("@");
  const claimedIsChannel = claimed.startsWith("#");

  for (const rawVerified of verifiedRecipients) {
    const vr = rawVerified.trim().toLowerCase();
    if (!vr) continue;
    const vrNoAt = vr.replace(/^@/, "");
    const vrIsEmail = vr.includes("@");

    if (claimedIsEmail) {
      if (vrIsEmail && vr === claimed) return true;
      continue;
    }
    if (claimedIsChannel) {
      if (vr === claimed || vr === claimed.slice(1)) return true;
      continue;
    }
    if (vrNoAt === claimed) return true;
    if (vrIsEmail) {
      const localPart = vr.slice(0, vr.indexOf("@"));
      if (localPart === claimed) return true;
      const localTokens = localPart.split(/[._-]+/).filter(Boolean);
      const claimTokens = claimed.split(/\s+/).filter(Boolean);
      if (claimTokens.length > 0 && claimTokens.every((ct) => localTokens.includes(ct))) {
        return true;
      }
    } else {
      const vrTokens = vrNoAt.split(/[\s._-]+/).filter(Boolean);
      const claimTokens = claimed.split(/\s+/).filter(Boolean);
      if (claimTokens.length > 0 && claimTokens.every((ct) => vrTokens.includes(ct))) {
        return true;
      }
    }
  }
  return false;
}

function receiptMatchesRecipients(
  receipt: VerifiedToolReceipt,
  claimedRecipients: readonly string[] | undefined,
): boolean {
  if (!claimedRecipients || claimedRecipients.length === 0) return true;
  const verifiedRecipients = inferReceiptRecipients(receipt);
  return claimedRecipients.every((cr) => singleRecipientMatches(cr, verifiedRecipients));
}

function receiptHasNoteLikePath(receipt: VerifiedToolReceipt): boolean {
  const { fullPaths, bareBasenames } = inferReceiptFilePaths(receipt);
  return [...fullPaths, ...bareBasenames].some((p) => /\bnotes?\b|\.(?:md|txt)$/i.test(p));
}

function inferReceiptCounts(receipt: VerifiedToolReceipt): ReceiptCounts {
  if (receipt.counts) return receipt.counts;
  const kinds = new Set(inferReceiptActionKinds(receipt));
  return extractReceiptCounts(receipt.tool.toLowerCase(), null, "", receipt.stateDiffSummary, kinds) ?? {};
}

function isServiceClaimKind(kind: CompletionClaimKind): boolean {
  return (
    kind === "service_start" ||
    kind === "service_stop" ||
    kind === "service_restart" ||
    kind === "service_reload"
  );
}

function isFileClaimKind(kind: CompletionClaimKind): boolean {
  return kind === "file_write" || kind === "file_delete" || kind === "file_read";
}

function receiptMatchesClaimBase(
  receipt: VerifiedToolReceipt,
  claim: ExtractedCompletionClaim,
): boolean {
  if (
    receipt.postConditionStatus !== "verified" ||
    receipt.callOutcome !== "done" ||
    receipt.dryRun === true
  ) {
    return false;
  }
  const kinds = inferReceiptActionKinds(receipt);
  const kindMatches =
    kinds.includes(claim.kind) ||
    (claim.kind === "command" && (kinds.includes("test_run") || kinds.includes("build_run"))) ||
    (claim.kind === "file_write" && claim.allowNoteSaveFallback === true && kinds.includes("note_save")) ||
    (claim.kind === "note_save" &&
      kinds.includes("file_write") &&
      (claim.targets.length > 0 || receiptHasNoteLikePath(receipt)));
  if (!kindMatches) return false;

  if (
    isFileClaimKind(claim.kind) ||
    ((claim.kind === "note_save" || claim.kind === "note_delete") &&
      (claim.targets.length > 0 || (claim.directories?.length ?? 0) > 0))
  ) {
    if (!receiptMatchesFileTargets(receipt, claim.targets, claim.directories ?? [])) {
      return false;
    }
  } else if (isServiceClaimKind(claim.kind)) {
    if (!receiptMatchesServiceTargets(receipt, claim.targets)) {
      return false;
    }
  }
  if (claim.kind === "message_send") {
    if (!receiptMatchesRecipients(receipt, claim.recipients)) {
      return false;
    }
  }
  if (claim.kind === "test_run") {
    const counts = inferReceiptCounts(receipt);
    if (typeof counts.testsFailed === "number" && counts.testsFailed > 0) {
      return false;
    }
  }
  return true;
}

function claimMatchesVerifiedReceipts(
  verifiedReceipts: readonly VerifiedToolReceipt[],
  claim: ExtractedCompletionClaim,
): boolean {
  const matching = verifiedReceipts.filter((r) => receiptMatchesClaimBase(r, claim));
  if (matching.length === 0) return false;
  const expectedCounts = claim.expectedCounts;
  if (!expectedCounts || expectedCounts.length === 0) return true;

  for (const exp of expectedCounts) {
    const values: number[] = [];
    for (const r of matching) {
      const rc = inferReceiptCounts(r);
      let v = rc[exp.metric];
      if (v === undefined && exp.metric === "filesCreated") v = rc.filesWritten;
      if (v === undefined && exp.metric === "filesWritten") v = rc.filesCreated;
      if (typeof v === "number" && Number.isFinite(v)) {
        values.push(v);
      }
    }
    // Fail-closed: if the claim states an exact quantity and no receipt verified that count, reject!
    if (values.length === 0) return false;
    const singleMatches = values.some((v) => v === exp.value);
    const allowAggregateSum =
      exp.metric === "filesDeleted" ||
      exp.metric === "filesCreated" ||
      exp.metric === "filesWritten" ||
      values.length > 1;
    const sumMatches = allowAggregateSum && values.reduce((acc, v) => acc + v, 0) === exp.value;
    if (!singleMatches && !sumMatches) return false;
  }
  return true;
}

function formatClaimLabel(claim: ExtractedCompletionClaim): string {
  const base = claim.kind.replace(/_/g, " ");
  const details: string[] = [];
  if (claim.targets.length > 0) {
    details.push(...new Set(claim.targets));
  }
  if (claim.directories && claim.directories.length > 0) {
    details.push(...claim.directories.map((d) => `in ${d}`));
  }
  if (claim.recipients && claim.recipients.length > 0) {
    details.push(...claim.recipients.map((r) => `to ${r}`));
  }
  if (claim.expectedCounts && claim.expectedCounts.length > 0) {
    details.push(...claim.expectedCounts.map((c) => `${c.metric}=${c.value}`));
  }
  if (details.length === 0) return base;
  return `${base} (${details.join(", ")})`;
}

/** The lines put in place of a completion claim no receipt backs, in each language she speaks. */
interface GuardLines {
  /** Every receipt failed its check. */
  failed: (failures: string) => string;
  /** Every receipt was a dry-run simulation. */
  dryRunOnly: string;
  /** Tools ran, but none of them backs what she said. */
  unmatched: (claimed: string, executed: string) => string;
  /** No tool ran at all. */
  noReceipt: string;
}

const GUARD_LINES: Record<LanguageCode, GuardLines> = {
  en: {
    failed: (failures) => `That did not succeed — the tool check reported a failure (${failures}).`,
    dryRunOnly: "Nothing was actually changed — that ran in dry-run simulation mode only.",
    unmatched: (claimed, executed) =>
      `I cannot confirm that completion (${claimed}) — no verified execution receipt matched it (executed: ${executed}).`,
    noReceipt: "I cannot confirm that action was completed — no matching tool was executed.",
  },
  ja: {
    failed: (failures) =>
      `それは成功しませんでした。ツールの確認で失敗が報告されています（${failures}）。`,
    dryRunOnly:
      "実際には何も変更されていません。ドライラン（シミュレーション）モードで実行されただけです。",
    unmatched: (claimed, executed) =>
      `その操作（${claimed}）が完了したとは確認できません。一致する確認済みの実行記録がありません（実行済み: ${executed}）。`,
    noReceipt: "その操作が完了したとは確認できません。対応するツールは実行されていません。",
  },
  zh: {
    failed: (failures) => `操作没有成功——工具检查报告了失败（${failures}）。`,
    dryRunOnly: "实际上没有做任何更改——这只是在模拟运行（dry-run）模式下执行的。",
    unmatched: (claimed, executed) =>
      `我无法确认这项操作（${claimed}）已完成——没有与之匹配的已验证执行记录（已执行：${executed}）。`,
    noReceipt: "我无法确认该操作已完成——没有执行相应的工具。",
  },
};

/**
 * Zero-VRAM CPU Span Verifier enforcing evidence-matched "No Receipt, No Claim" against turn
 * `VerifiedToolReceipt`s without flagging companion banter or warmth (`P0-1`/`P0-2`).
 */
export class CpuSpanVerifier {
  private readonly onnxAdapter: OnnxSpanVerifierAdapter | null;
  private readonly lines: GuardLines;

  /**
   * `language` picks the language of the line that replaces a claim it cannot back: the one
   * she is set to speak. Without it the line is English. The caution notice and the span
   * reasons are not covered and stay English.
   */
  constructor(options?: { onnxAdapter?: OnnxSpanVerifierAdapter | null; language?: LanguageCode }) {
    this.onnxAdapter = options?.onnxAdapter ?? null;
    this.lines = GUARD_LINES[options?.language ?? "en"];
  }

  verifySync(reply: string, receipts: readonly VerifiedToolReceipt[]): SpanVerificationResult {
    const started = performance.now();
    const sentences = classifyVerifiableSentences(reply);
    const ungroundedSpans: UngroundedSpan[] = [];
    const unmatchedClaimLabels: string[] = [];
    let verifiedClaimCount = 0;
    let banterSentenceCount = 0;

    const verifiedReceipts = receipts.filter(
      (r) => r.postConditionStatus === "verified" && r.callOutcome === "done" && r.dryRun !== true,
    );
    const anyFailed = receipts.some((r) => r.postConditionStatus === "failed");
    const allFailed = receipts.length > 0 && receipts.every((r) => r.postConditionStatus === "failed");
    const allVerifiedReadOnly =
      verifiedReceipts.length > 0 &&
      verifiedReceipts.every((r) => {
        const kinds = inferReceiptActionKinds(r);
        return kinds.length > 0 && kinds.every((k) => k === "read_only" || k === "file_read");
      });
    const executedToolsSummary = [
      ...new Set(receipts.map((r) => `${r.tool} [${r.postConditionStatus}]`)),
    ].join(", ");

    for (const item of sentences) {
      if (!item.verifiable) {
        banterSentenceCount += 1;
        continue;
      }
      if (item.kind === "action_claim" && !isHonestFailureOrNegation(item.sentence)) {
        if (allFailed) {
          ungroundedSpans.push({
            sentence: item.sentence,
            start: item.start,
            end: item.end,
            reason: "Claimed action success while every executed tool receipt failed post-condition checks.",
          });
          continue;
        }
        const extractedClaims = extractCompletionClaims(item.sentence);
        if (extractedClaims.length > 0) {
          const missing = extractedClaims.filter(
            (claim) => !claimMatchesVerifiedReceipts(verifiedReceipts, claim),
          );
          if (missing.length > 0) {
            const labels = missing.map(formatClaimLabel);
            unmatchedClaimLabels.push(...labels);
            ungroundedSpans.push({
              sentence: item.sentence,
              start: item.start,
              end: item.end,
              reason:
                receipts.length === 0
                  ? `Claimed ${labels.join(" and ")} with zero executed tool receipts.`
                  : `Claimed ${labels.join(" and ")} without a matching verified tool receipt (executed: ${executedToolsSummary}).`,
            });
            continue;
          }
        } else {
          if (
            anyFailed &&
            /\b(?:all\s+\d*\s*tests?\s+passed|tests?\s+passed|build\s+succeeded|exit\s+code\s+0|command\s+succeeded)\b/i.test(
              item.sentence,
            )
          ) {
            ungroundedSpans.push({
              sentence: item.sentence,
              start: item.start,
              end: item.end,
              reason: "Claimed build/test success while a command receipt reported failure.",
            });
            continue;
          }
          if (verifiedReceipts.length === 0) {
            ungroundedSpans.push({
              sentence: item.sentence,
              start: item.start,
              end: item.end,
              reason:
                receipts.length === 0
                  ? "Claimed completed action with zero executed tool receipts."
                  : `Claimed completed action without any verified tool receipt (executed: ${executedToolsSummary}).`,
            });
            continue;
          }
          if (allVerifiedReadOnly && MUTATION_VERB_RE.test(item.sentence)) {
            ungroundedSpans.push({
              sentence: item.sentence,
              start: item.start,
              end: item.end,
              reason: `Claimed mutating action when only read-only tool receipts ran (${executedToolsSummary}).`,
            });
            continue;
          }
        }
      }
      verifiedClaimCount += 1;
    }

    const verified = ungroundedSpans.length === 0;
    let guardedReply: string | undefined;
    let cautionNotice: string | undefined;
    if (!verified) {
      const failedSummary = receipts
        .filter((r) => r.postConditionStatus === "failed")
        .map((r) => `${r.tool} (${r.assertions.find((a) => !a.passed)?.detail ?? r.callOutcome})`)
        .join("; ");
      const dryRunOnly = receipts.length > 0 && receipts.every((r) => r.postConditionStatus === "dry_run");
      if (allFailed && failedSummary) {
        cautionNotice = `Runtime truth guard: one or more tool post-conditions failed (${failedSummary}).`;
        guardedReply = this.lines.failed(failedSummary);
      } else {
        const missingDesc =
          unmatchedClaimLabels.length > 0
            ? [...new Set(unmatchedClaimLabels)].join(", ")
            : "claimed action";
        cautionNotice = failedSummary
          ? `Runtime truth guard: ${missingDesc} lacked a verified tool receipt (${failedSummary}).`
          : dryRunOnly
            ? `Runtime truth guard: ${missingDesc} lacked a verified tool receipt (dry-run simulation only).`
            : receipts.length > 0
              ? `Runtime truth guard: ${missingDesc} lacked a verified tool receipt (executed: ${executedToolsSummary}).`
              : "Runtime truth guard: action completion claim lacked a verified tool receipt.";
        const badStarts = new Set(ungroundedSpans.map((u) => u.start));
        const keptSentences = sentences
          .filter((s) => !badStarts.has(s.start))
          .map((s) => s.sentence);
        const missingKinds =
          unmatchedClaimLabels.length > 0
            ? [...new Set(unmatchedClaimLabels.map((l) => l.replace(/\s*\([^)]*\)$/, "")))].join(", ")
            : "claimed action";
        const honestNote = dryRunOnly
          ? this.lines.dryRunOnly
          : receipts.length > 0
            ? this.lines.unmatched(missingKinds, executedToolsSummary)
            : this.lines.noReceipt;
        guardedReply =
          keptSentences.length > 0 ? `${keptSentences.join(" ")} ${honestNote}` : honestNote;
      }
    }

    return {
      verified,
      ungroundedSpans,
      verifiedClaimCount,
      banterSentenceCount,
      ...(guardedReply ? { guardedReply } : {}),
      ...(cautionNotice ? { cautionNotice } : {}),
      latencyMs: Math.max(0, performance.now() - started),
    };
  }

  async verifyAsync(
    reply: string,
    receipts: readonly VerifiedToolReceipt[],
    evidenceText?: string,
  ): Promise<SpanVerificationResult> {
    const base = this.verifySync(reply, receipts);
    if (!this.onnxAdapter || !evidenceText?.trim()) {
      return base;
    }
    const started = performance.now();
    const sentences = classifyVerifiableSentences(reply);
    const extraUngrounded: UngroundedSpan[] = [...base.ungroundedSpans];
    for (const item of sentences) {
      if (!item.verifiable) continue;
      if (extraUngrounded.some((u) => u.start === item.start && u.end === item.end)) continue;
      const scored = await this.onnxAdapter.scoreEntailment(item.sentence, evidenceText);
      if (!scored.entailed) {
        extraUngrounded.push({
          sentence: item.sentence,
          start: item.start,
          end: item.end,
          reason: `ONNX NLI verifier (${this.onnxAdapter.id}) flagged low entailment (${scored.score.toFixed(2)}).`,
        });
      }
    }
    return {
      ...base,
      verified: extraUngrounded.length === 0,
      ungroundedSpans: extraUngrounded,
      latencyMs: base.latencyMs + Math.max(0, performance.now() - started),
    };
  }
}

// ─── 5. Write-Time Memory Entailment Gate & Retrieval Abstention Sentinel ───────

/** Injected into recall context when retrieval falls below calibrated confidence floor. */
export const NO_VERIFIED_MEMORY_SENTINEL = "[MEMORY_STATUS: NO_VERIFIED_RECORD]" as const;

export function shouldAbstainMemoryRecall(
  topScore: number | null | undefined,
  minConfidence = 0.25,
): boolean {
  if (typeof topScore !== "number" || !Number.isFinite(topScore)) return true;
  return topScore < minConfidence;
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "your",
  "user",
  "captain",
  "owner",
  "prefers",
  "likes",
  "uses",
  "lives",
  "works",
  "has",
  "have",
  "was",
  "were",
  "are",
  "not",
]);

function significantTokens(text: string): string[] {
  const tokens = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_.-]+/gu, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok));
  return [...new Set(tokens)];
}

const SPOKEN_UNITS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
] as const;
const SPOKEN_TENS = [
  "",
  "",
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
] as const;

/** The ways a whole number from 0 to 100 is said in English words ("25" → "twenty-five", "twenty five"). */
function spokenForms(num: string): string[] {
  if (!/^\d{1,3}$/.test(num)) return [];
  const n = Number(num);
  if (n < 20) return [SPOKEN_UNITS[n] ?? ""].filter(Boolean);
  if (n < 100) {
    const tens = SPOKEN_TENS[Math.floor(n / 10)] ?? "";
    const unit = SPOKEN_UNITS[n % 10] ?? "";
    return n % 10 === 0 ? [tens] : [`${tens}-${unit}`, `${tens} ${unit}`];
  }
  return n === 100 ? ["a hundred", "one hundred"] : [];
}

/**
 * True when `sourceLower` says `num` in words, as a whole word: "three", but not the "one" in "someone",
 * nor the "five" or "twenty" in "twenty-five".
 */
function saidInWords(num: string, sourceLower: string): boolean {
  return spokenForms(num).some((form) =>
    new RegExp(`(?<![\\w-])${form}(?![\\w-])`).test(sourceLower),
  );
}

/**
 * True when `sourceLower` holds `num` as a whole number: "4" is in "4 monitors", but not in "2024", "14"
 * or "1.4". A plain substring test found almost any single digit in the dates and ids tool output prints.
 */
function saidInDigits(num: string, sourceLower: string): boolean {
  const escaped = num.replaceAll(".", "\\.");
  return new RegExp(`(?<!\\d)(?<!\\d\\.)${escaped}(?!\\d)(?!\\.\\d)`).test(sourceLower);
}

const MONTH_NAME =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const MONTH_PREFIXES = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];

/**
 * `text` with every writing of `today` (its local date) taken out: 2026-12-14, 12/14/2026, 14/12,
 * December 14, 2026, Dec 14, 14 December, the 14th of December and 2026年12月14日. Her prompt tells her
 * "Today is <local date>" and the remember tool asks for the date on an episode note, so that date is
 * not a number he never said. Any other date stays in and still has to be in his words.
 */
function withoutTodaysDate(text: string, today: Date): string {
  const year = today.getFullYear();
  const month = today.getMonth() + 1;
  const day = today.getDate();
  const isToday = (y: string | undefined, m: number, d: number): boolean =>
    m === month &&
    d === day &&
    (y === undefined || Number(y) === year || (y.length === 2 && Number(y) === year % 100));
  const monthOf = (name: string): number =>
    MONTH_PREFIXES.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  return text
    .replace(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g, (all, y: string, m: string, d: string) =>
      Number(y) === year && isToday(undefined, Number(m), Number(d)) ? " " : all,
    )
    .replace(
      /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?\b/g,
      (all, a: string, b: string, y?: string) =>
        isToday(y, Number(a), Number(b)) || isToday(y, Number(b), Number(a)) ? " " : all,
    )
    .replace(
      new RegExp(`\\b${MONTH_NAME}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, "gi"),
      (all, name: string, d: string, y?: string) =>
        isToday(y, monthOf(name), Number(d)) ? " " : all,
    )
    .replace(
      new RegExp(
        `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_NAME}\\.?(?:,?\\s+(\\d{4}))?\\b`,
        "gi",
      ),
      (all, d: string, name: string, y?: string) =>
        isToday(y, monthOf(name), Number(d)) ? " " : all,
    )
    .replace(
      /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日/g,
      (all, y: string | undefined, m: string, d: string) =>
        isToday(y, Number(m), Number(d)) ? " " : all,
    );
}

/**
 * Write-time provenance entailment check (Zep / HippoRAG 2 anti-memory-hallucination gate):
 * verifies that extracted memory values and numeric tokens actually appear in the immutable
 * verbatim source turn BEFORE writing to long-term memory.
 *
 * A number he said in words ("three") counts for its digits. With `options.today`, that date (the one
 * her prompt gives her) counts as said wherever the note writes it; leave it out where the note is not
 * hers to date, as the overnight memory pass does.
 */
export function verifyMemoryWriteEntailment(
  candidateValue: string,
  verbatimSourceTurn: string,
  options: { today?: Date } = {},
): { entailed: boolean; overlapRatio: number; missingNumbers: string[] } {
  const sourceLower = verbatimSourceTurn.toLowerCase();
  const candidate = options.today
    ? withoutTodaysDate(candidateValue, options.today)
    : candidateValue;
  const candNumbers = [...new Set(candidate.match(/\b\d+(?:\.\d+)*\b/g) ?? [])];
  const missingNumbers = candNumbers.filter(
    (num) => !saidInDigits(num, sourceLower) && !saidInWords(num, sourceLower),
  );
  if (missingNumbers.length > 0) {
    return { entailed: false, overlapRatio: 0, missingNumbers };
  }

  const candTokens = significantTokens(candidate);
  if (candTokens.length === 0) {
    const trimmed = candidate.trim().toLowerCase();
    const ok = trimmed.length > 0 && sourceLower.includes(trimmed);
    return { entailed: ok, overlapRatio: ok ? 1 : 0, missingNumbers: [] };
  }
  const matched = candTokens.filter((tok) => sourceLower.includes(tok)).length;
  const overlapRatio = matched / candTokens.length;
  return {
    entailed: overlapRatio >= 0.6,
    overlapRatio,
    missingNumbers: [],
  };
}
