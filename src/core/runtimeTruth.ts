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
  /(?:^|\s)(?:in|to|into|under|at|from)\s+["'`]?((?:[A-Za-z]:[\\/]|~\/|\/)[\w.-]+(?:[\\/][\w.-]+)*[\\/]?|[\w.-]+\/(?:[\w.-]+\/)*)(?=$|[\s"'.,;:!?)`])/gi;

const FILE_EXT_END_RE = new RegExp(String.raw`\.${FILE_EXT_PATTERN}$`, "i");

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

const SHELL_SVC_TOKEN_RE = /^[\w@.-]+$/;

function parseShellServiceArgs(rawArgs: string): string[] {
  const services: string[] = [];
  for (const tok of rawArgs.trim().split(/\s+/)) {
    if (!tok) continue;
    if (tok.startsWith("-")) continue;
    if (!SHELL_SVC_TOKEN_RE.test(tok)) break;
    const norm = normalizeTargetToken(tok);
    if (norm) services.push(norm);
  }
  return services;
}

function extractServiceCommandsFromShell(
  cmd: string,
): { kind: ServiceActionKind; service: string | null }[] {
  const out: { kind: ServiceActionKind; service: string | null }[] = [];
  const multiArgPatterns: { re: RegExp; verbGroup: number; argsGroup: number; allowEmpty?: boolean }[] = [
    {
      re: /\bsystemctl\s+(?:--user\s+)?(restart|try-restart|reload-or-restart|start|stop|reload|kill|disable|mask)\s+([^\n;|&><]+)/gi,
      verbGroup: 1,
      argsGroup: 2,
    },
    {
      re: /\b(?:docker|podman)\s+compose\s+(up|down|start|stop|restart)\b([^\n;|&><]*)/gi,
      verbGroup: 1,
      argsGroup: 2,
      allowEmpty: true,
    },
    {
      re: /\b(?:docker|podman)\s+(restart|start|stop|kill)\s+([^\n;|&><]+)/gi,
      verbGroup: 1,
      argsGroup: 2,
    },
    {
      re: /\bpm2\s+(restart|start|stop|reload|delete)\s+([^\n;|&><]+)/gi,
      verbGroup: 1,
      argsGroup: 2,
    },
    {
      re: /\bsupervisorctl\s+(restart|start|stop)\s+([^\n;|&><]+)/gi,
      verbGroup: 1,
      argsGroup: 2,
    },
  ];
  for (const { re, verbGroup, argsGroup, allowEmpty } of multiArgPatterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cmd)) !== null) {
      const verb = m[verbGroup];
      if (!verb) continue;
      const kind = mapServiceVerbToKind(verb);
      const services = parseShellServiceArgs(m[argsGroup] ?? "");
      if (services.length > 0) {
        for (const svc of services) {
          out.push({ kind, service: svc });
        }
      } else if (allowEmpty) {
        out.push({ kind, service: null });
      }
    }
  }
  const singleArgPatterns: { re: RegExp; verbGroup: number; svcGroup: number }[] = [
    {
      re: /\bservice\s+([\w.-]+)\s+(restart|start|stop|reload)\b/gi,
      verbGroup: 2,
      svcGroup: 1,
    },
    {
      re: /\b(killall|pkill)\s+(?:-[^\s]+\s+)*([\w.-]+)/gi,
      verbGroup: 1,
      svcGroup: 2,
    },
  ];
  for (const { re, verbGroup, svcGroup } of singleArgPatterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cmd)) !== null) {
      const verb = m[verbGroup];
      if (!verb) continue;
      const rawSvc = m[svcGroup];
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
      /\b(\d+)\s+failing\b/i.exec(strippedFailFiles) ??
      /\b(\d+)\s+(?:test\s+)?failures?\b/i.exec(strippedFailFiles);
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
    if (lowerTool === "phone") {
      recipients.add("phone");
    }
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

const KNOWN_SERVICE_NAMES_PATTERN =
  String.raw`(?:nginx|postgres(?:ql)?|redis(?:-server)?|docker|podman|systemd|mysql|mariadb|mongo(?:db)?|apache2?|caddy|sshd?|httpd|memcached|rabbitmq|kafka|elasticsearch|haproxy|traefik|envoy|kubelet|ollama|llama-server|postfix|dovecot|crond?|cups|firewalld|ufw|valkey|nats|consul|vault|prometheus|grafana|clickhouse|minio|celery|gunicorn|uvicorn|php-fpm|varnish)`;

const SERVICE_NOUN_PATTERN =
  String.raw`(?:services?|servers?|daemons?|containers?|workers?|databases?|dbs?|units?|brokers?|prox(?:y|ies))`;

const SERVICE_VERB_PATTERN = String.raw`(restarted|reloaded|started|stopped|halted|killed|shut\s+down)`;

const PASSIVE_AUX_REQUIRED =
  String.raw`(?:'s(?:\s+been)?\s+|'ve\s+been\s+|'re\s+|\s+(?:is|are|was|were|has\s+been|have\s+been)\s+)(?:(?:now|already|just|all|safely|cleanly|properly|successfully)\s+)?`;

const PASSIVE_AUX_OPTIONAL =
  String.raw`(?:${PASSIVE_AUX_REQUIRED}|\s+(?:(?:now|already|just|all|safely|cleanly|properly|successfully)\s+)?)`;

const TEST_RUNNER_CMD_PATTERN =
  String.raw`(?:vitest|pytest|jest|mocha|rspec|phpunit|unittest|ctest|cargo\s+test|go\s+test|dart\s+test|flutter\s+test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|mvn\s+test|gradle\s+test|dotnet\s+test)`;

const TEST_OBJECT_PATTERN =
  String.raw`(?:(?:all\s+)?(?:the\s+|your\s+|that\s+|this\s+|our\s+)?(?:\d+\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?\b|test\s+suite\b|specs?\b|spec\s+suite\b)|${TEST_RUNNER_CMD_PATTERN}\b)`;

const ACTION_COMPLETION_CLAIM_RE = new RegExp(
  String.raw`\b(?:i(?:'ve|\s+have)?|astra(?:\s+navi)?(?:'s|\s+has)?|ai-chan(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:saved|deleted|removed|executed|built|compiled|restarted|deployed|published|installed|scheduled|forgotten|forgot)\b|\b(?:i(?:'ve|\s+have)?|astra(?:\s+navi)?(?:'s|\s+has)?|ai-chan(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?ran\s+${TEST_OBJECT_PATTERN}|\b(?:all\s+\d*\s*tests?\s+passed|\d+\s+tests?\s+passed|tests?\s+(?:all\s+)?passed|build\s+(?:succeeded|passed)|build${PASSIVE_AUX_REQUIRED}(?:done|finished|complete|completed|succeeded|passed|green)|exit\s+code\s+0|saved\s+successfully|command\s+succeeded|(?:file|files)${PASSIVE_AUX_OPTIONAL}(?:saved|written|deleted|removed)|(?:note|memory)${PASSIVE_AUX_REQUIRED}(?:saved|stored|recorded|logged|deleted|removed|forgotten|cleared)|(?:reminder|timer|alarm)${PASSIVE_AUX_REQUIRED}(?:set|created|scheduled|added)|(?:email|mail|message|reply|sms)${PASSIVE_AUX_REQUIRED}(?:sent|delivered|dispatched|forwarded)|(?:${SERVICE_NOUN_PATTERN}|${KNOWN_SERVICE_NAMES_PATTERN})${PASSIVE_AUX_REQUIRED}(?:restarted|started|stopped|reloaded|halted|killed|shut\s+down)|(?:it|that|this|all|everything)${PASSIVE_AUX_REQUIRED}(?:saved|written|updated|created|edited|patched|modified|deleted|removed|erased|wiped|sent|delivered|dispatched|forwarded|restarted|reloaded))\b|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:设置|设定|设好|保存|写入|修改|更新|创建|删除|发送|重启|记住|记下|记录)|(?:リマインダー|タイマー|アラーム|ファイル|メモ)[^。！？\n]{0,14}(?:セット|設定|保存|削除|送信|作成)(?:した|しました|完了|済み)`,
  "i",
);

const NEGATED_FAILURE_RE =
  /\b(?:did\s+not|didn't|failed|could\s+not|couldn't|unable\s+to|cannot|can't|refused|declined|not\s+yet|has\s+not\s+been|have\s+not\s+been|hasn't\s+been|was\s+not|wasn't|were\s+not|weren't|haven't|didn't\s+succeed|(?:isn't|aren't|hasn't)\s+(?:yet\s+)?(?:set|saved|written|updated|created|edited|deleted|removed|sent|delivered|restarted|started|stopped|reloaded|done|finished|complete|completed|built|compiled|run|executed|fixed|resolved|working|running)|(?:don't|do\s+not|doesn't|does\s+not)\s+(?:assume|think|believe|expect|count\s+on|treat|mistake|have\s+a\s+record|know\s+(?:if|whether)|see\s+that|save|delete|send|stop|restart|run|execute)|never\s+(?:saved|wrote|written|edited|updated|created|deleted|removed|sent|emailed|messaged|restarted|started|stopped|reloaded|ran|executed|built|compiled|set|scheduled|forgot|forgotten)|(?:hit|threw|returned|encountered|produced|raised|ran\s+into|got|there\s+was)\s+(?:an?\s+)?error\b|error\s+(?:occurred|happened|prevented|blocked)\b|(?:is|was|are|were|remains?|still)\s+broken\b|stopped\s+(?:before|early|working|responding|due\s+to|because|without\s+(?:making|changing|saving|running|sending|completing))|not\s+(?:set|saved|written|deleted|sent|restarted|started|stopped|reloaded|created|updated|completed|done|finished|run|executed))\b|^\s*error\s*:|没有|未能|未设置|无法|没能|ไม่ได้|できなかった|していません|されていません/i;

const POSITIVE_FIX_OF_PAST_FAILURE_RE =
  /\b(?:fixed|repaired|resolved|patched)\s+(?:the\s+|a\s+|an\s+|that\s+|those\s+|your\s+|my\s+)?(?:[\w-]+\s+){0,2}(?:error|errors|bug|bugs|issue|issues|failure|failures|failed|failing|broken)\b|\b(?:0|zero|no)\s+(?:[\w-]+\s+){0,2}(?:tests?\s+)?(?:failed|failures?|errors?)\b|\bwithout\s+(?:any\s+)?(?:errors?|failures?)\b/gi;

const EXEC_FAILURE_RESULT_TAIL_RE =
  /\b\d+\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|specs?|cases?)\s+)?(?:failed|failing)\b|\b(?:it|they)\s+failed\b/gi;

function straightApostrophes(text: string): string {
  return text.replace(/[‘’]/g, "'");
}

function isHonestFailureOrNegation(sentence: string, allowTrailingExecFailure = false): boolean {
  let scrubbed = straightApostrophes(sentence).replace(POSITIVE_FIX_OF_PAST_FAILURE_RE, " ");
  if (allowTrailingExecFailure) {
    scrubbed = scrubbed.replace(EXEC_FAILURE_RESULT_TAIL_RE, " ");
  }
  return NEGATED_FAILURE_RE.test(scrubbed);
}

const MODAL_OR_SECOND_PERSON_PREFIX_RE =
  /(?:\b(?:you(?:'ve|\s+have|\s+had)?|they(?:'ve|\s+have)?|we(?:'ve|\s+have)?|(?:would|could|should|might|may|will|can)(?:\s+have)?|if\s+you|once\s+you|when\s+you|before\s+you|to|not|never))\s*$/i;

const CONDITIONAL_OR_NEGATED_PASSIVE_PREFIX_RE =
  /(?:\b(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|in\s+case|not|never|no|nothing(?:\s+about(?:\s+\w+)?)?))\s+(?:(?:the|your|my|our|that|this|a|an)\s+)?$/i;

function hasModalOrSecondPersonPrefix(sentence: string, matchIndex: number): boolean {
  if (matchIndex <= 0) return false;
  const prefix = sentence.slice(Math.max(0, matchIndex - 36), matchIndex);
  return MODAL_OR_SECOND_PERSON_PREFIX_RE.test(prefix);
}

function hasConditionalOrNegatedPassivePrefix(sentence: string, matchIndex: number): boolean {
  if (matchIndex <= 0) return false;
  const prefix = sentence.slice(Math.max(0, matchIndex - 48), matchIndex);
  return CONDITIONAL_OR_NEGATED_PASSIVE_PREFIX_RE.test(prefix);
}

function matchNotGuardedByPassivePrefix(re: RegExp, sentence: string): boolean {
  const m = re.exec(sentence);
  if (!m) return false;
  return (
    !hasModalOrSecondPersonPrefix(sentence, m.index) &&
    !hasConditionalOrNegatedPassivePrefix(sentence, m.index)
  );
}

const NON_FILE_WRITING_OBJECTS_RE =
  /\b(?:poem|story|haiku|song|essay|summary|reply|response|paragraph|draft|joke|example|analogy|plan|outline|explanation|list\s+of\s+ideas|extra\s+spaces?|typos?|duplicates?)\b/i;

const SUBJECT_PREFIX = String.raw`(?:i(?:'ve|\s+have)?|astra(?:\s+navi)?(?:'s|\s+has)?|ai-chan(?:'s|\s+has)?)`;
const CLAUSE_CONJ_LEAD = String.raw`(?:(?:and(?:\s+then)?|then|but|yet|so|however|though|although|while|whereas)[,:\s]+)?`;
const CLAUSE_LEAD_PREFIX = String.raw`(?:^|(?:[,;:—–-]|and)\s+)[*_\`"'(\[]*${CLAUSE_CONJ_LEAD}(?:(?:captain|commander|done|all\s+set|okay|ok|sure|got\s+it)[,!:.\s—–-]+)?(?:(?:just|already|now|also|successfully|cleanly|properly|safely)\s+)?[*_\`"'(\[]*`;

const HYPOTHETICAL_CLAUSE_LEAD_RE =
  /^(?:(?:and|but|or|so)\s+)?(?:if|unless|suppose|what\s+if|imagine(?:\s+if)?)\s+/i;

const ACTOR_SUBJECT_PRESENT_RE = new RegExp(String.raw`\b${SUBJECT_PREFIX}\b`, "i");

const FILE_PATH_TOKEN_PATTERN = String.raw`(?:(?:[A-Za-z]:[\\/]|~\/)?[\w./~\\-]+\.${FILE_EXT_PATTERN}\b|(?:~\/|\/)[\w.-]+(?:\/[\w.-]+)+)`;
const OPT_FILE_ADJECTIVES =
  String.raw`(?:(?!(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|the|your|my|our|that|this|a|an|not|never|no|nothing)\b)[a-z][a-z0-9_-]*\s+){0,2}`;

const FILE_WRITE_ACTOR_OBJECT_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:saved|wrote|written|edited|updated|created|patched|modified)\s+(?:the\s+|your\s+|that\s+|this\s+|a\s+|an\s+|all\s+)?(?:\d+\s+${OPT_FILE_ADJECTIVES}|${OPT_FILE_ADJECTIVES})?(?:files?\b|document\b|config(?:uration)?\b|settings?\b|script\b|code\b|module\b|patch\b|changes?\b|backup\b|manifest\b|schema\b|record\b|entry\b|log\b|it\b|that\b|this\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_WRITE_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:saved|wrote|written|edited|updated|created|patched|modified)\s+(?:the\s+|your\s+|that\s+|this\s+|a\s+|an\s+|all\s+)?(?:\d+\s+${OPT_FILE_ADJECTIVES}|${OPT_FILE_ADJECTIVES})?(?:files?\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_WRITE_INHERITED_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:saved|wrote|written|edited|updated|created|patched|modified)\s+(?:the\s+|your\s+|that\s+|this\s+|a\s+|an\s+|all\s+)?(?:\d+\s+${OPT_FILE_ADJECTIVES}|${OPT_FILE_ADJECTIVES})?(?:files?\b|document\b|config(?:uration)?\b|settings?\b|script\b|code\b|module\b|patch\b|changes?\b|backup\b|manifest\b|schema\b|record\b|entry\b|log\b|it\b|that\b|this\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_WRITE_PASSIVE_RE = new RegExp(
  String.raw`\b(?:(?:\d+\s+)?${OPT_FILE_ADJECTIVES}(?:files?|documents?|config(?:uration)?|settings?|scripts?|backups?)|${FILE_PATH_TOKEN_PATTERN})${PASSIVE_AUX_OPTIONAL}(?:saved|written|updated|created|edited|patched|modified)\b|\b(?:it|that|this|all|everything)${PASSIVE_AUX_REQUIRED}(?:saved|written|updated|created|edited|patched|modified)\b|\bsaved\s+successfully\b|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:保存|写入|修改|更新|创建)(?:了)?[^。！？\n]{0,24}(?:文件|[\w./-]+\.[a-z0-9]{1,5})`,
  "i",
);

const FILE_WRITE_WITH_TARGET_VERB_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:fixed|repaired|cleaned|formatted|refactored|saved|wrote|written|edited|updated|created|patched|modified)\b|(?:${CLAUSE_LEAD_PREFIX})(?:saved|wrote|written|edited|updated|created|patched|modified)\b|${PASSIVE_AUX_REQUIRED}(?:saved|written|updated|created|edited|patched|modified)\b)`,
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
  String.raw`\b(?:(?:\d+\s+)?${OPT_FILE_ADJECTIVES}files?|folders?|director(?:y|ies)|${FILE_PATH_TOKEN_PATTERN})${PASSIVE_AUX_REQUIRED}(?:deleted|removed|erased|wiped|unlinked)\b|\b(?:it|that|this|all|everything)${PASSIVE_AUX_REQUIRED}(?:deleted|removed|erased|wiped|unlinked)\b|\b(?:\d+\s+)?${OPT_FILE_ADJECTIVES}files?\s+(?:deleted|removed)\b|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:删除|移除)(?:了)?[^。！？\n]{0,24}(?:文件|目录|[\w./-]+\.[a-z0-9]{1,5})`,
  "i",
);

const FILE_READ_ACTOR_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+)?read\s+(?:the\s+file\s+)?(?:${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_READ_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})read\s+(?:the\s+file\s+)?(?:${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const TEST_RUN_CLAIM_RE =
  /\b(?:all\s+\d*\s*(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed|\d+\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed|\d+\s+test\s+files?\s+passed|tests?\s+(?:all\s+)?passed|test\s+suite\s+(?:passed|succeeded|is\s+green)|passed\s+(?:all\s+)?\d*\s*(?:[a-z][a-z0-9_-]*\s+){0,2}tests?)\b/i;

const TEST_EXEC_ACTOR_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:ran|executed)\s+${TEST_OBJECT_PATTERN}|\b(?:i(?:'ve|\s+have)|astra(?:\s+navi)?(?:'s|\s+has)|ai-chan(?:'s|\s+has))\s+(?:just\s+|already\s+|now\s+)?run\s+${TEST_OBJECT_PATTERN}`,
  "i",
);

const TEST_EXEC_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:ran|executed)\s+${TEST_OBJECT_PATTERN}`,
  "i",
);

const BUILD_CLAIM_RE = new RegExp(
  String.raw`\b(?:build\s+(?:succeeded|passed|completed|finished\s+successfully)|build${PASSIVE_AUX_REQUIRED}(?:done|finished|complete|completed|succeeded|passed|green)|compiled\s+(?:cleanly|successfully)|${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:built|compiled)\s+(?:the\s+|your\s+)?(?:project|app|binary|package|code|workspace|repo|bundle))\b`,
  "i",
);

const BUILD_EXEC_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?|${CLAUSE_LEAD_PREFIX})(?:ran|executed)\s+(?:the\s+|your\s+|that\s+)?build\b|\b(?:i(?:'ve|\s+have)|astra(?:\s+navi)?(?:'s|\s+has)|ai-chan(?:'s|\s+has))\s+(?:just\s+|already\s+|now\s+)?run\s+(?:the\s+|your\s+|that\s+)?build\b`,
  "i",
);

const COMMAND_SUCCESS_CLAIM_RE = new RegExp(
  String.raw`\b(?:command\s+(?:succeeded|completed|finished|ran\s+successfully)|exit\s+code\s+0|${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:installed|deployed|published)\s+(?:the\s+|your\s+|that\s+)?(?:command|script|package|dependency|release|build|deployment|migration|job))\b`,
  "i",
);

const COMMAND_EXEC_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?|${CLAUSE_LEAD_PREFIX})(?:ran|executed)\s+(?:the\s+|your\s+|that\s+)?(?:command|script|migration|job)\b|\b(?:i(?:'ve|\s+have)|astra(?:\s+navi)?(?:'s|\s+has)|ai-chan(?:'s|\s+has))\s+(?:just\s+|already\s+|now\s+)?run\s+(?:the\s+|your\s+|that\s+)?(?:command|script|migration|job)\b`,
  "i",
);

const SERVICE_ACTIVE_HEAD_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?|${CLAUSE_LEAD_PREFIX})${SERVICE_VERB_PATTERN}\s+`,
  "gi",
);

const SERVICE_PASSIVE_TAIL_RE = new RegExp(
  String.raw`${PASSIVE_AUX_REQUIRED}${SERVICE_VERB_PATTERN}\b`,
  "gi",
);

const SERVICE_LIST_SPLIT_RE = /\s*,\s*and\s+|\s+and\s+|\s*,\s*/i;
const SERVICE_LIST_STOP_RE =
  /\s+(?:for|on|in|at|with|via|after|before|because|since|so|but|yet|while|then|to|from|cleanly|safely|successfully|properly|now|already|today|yesterday|again|back)\b|[.!?](?:\s|$)|[;:\n]/i;
const KNOWN_SERVICE_EXACT_RE = new RegExp(
  String.raw`^(${KNOWN_SERVICE_NAMES_PATTERN}(?:\.service)?)(?:\s+${SERVICE_NOUN_PATTERN})?$`,
  "i",
);
const NAMED_SERVICE_NOUN_RE = new RegExp(
  String.raw`^([\w.-]+)\s+${SERVICE_NOUN_PATTERN}$`,
  "i",
);
const BARE_SERVICE_NOUN_RE = new RegExp(String.raw`^${SERVICE_NOUN_PATTERN}$`, "i");
const ENDS_WITH_SERVICE_NOUN_RE = new RegExp(String.raw`\b${SERVICE_NOUN_PATTERN}$`, "i");
const SINGLE_SERVICE_IDENT_RE = /^[A-Za-z][A-Za-z0-9._-]{1,40}$/;

const GENERIC_SERVICE_WORDS = new Set([
  "the",
  "your",
  "my",
  "our",
  "a",
  "an",
  "that",
  "this",
  "both",
  "all",
  "local",
  "main",
  "web",
  "app",
  "background",
  "service",
  "services",
  "server",
  "servers",
  "daemon",
  "daemons",
  "container",
  "containers",
  "worker",
  "workers",
  "database",
  "databases",
  "db",
  "dbs",
  "unit",
  "units",
  "broker",
  "brokers",
  "proxy",
  "proxies",
  "and",
  "or",
  "then",
  "just",
  "already",
  "now",
  "also",
]);

function extractServiceTargetsFromList(rawPhrase: string): { matched: boolean; targets: string[] } {
  const cleanedPhrase = rawPhrase
    .trim()
    .replace(/^(?:(?:and(?:\s+then)?|then|but|yet|so|however|though|although|while|whereas)[,:\s]+)+/i, "")
    .trim();
  if (!cleanedPhrase) return { matched: false, targets: [] };

  const rawParts = cleanedPhrase
    .split(SERVICE_LIST_SPLIT_RE)
    .map((p) =>
      p
        .trim()
        .replace(/^["'`(<[{]+|["'`>),.;:!?\]]+$/g, "")
        .replace(/^(?:(?:both|all)\s+)?(?:(?:the|your|my|our|that|this)\s+)?/i, "")
        .trim(),
    )
    .filter(Boolean);
  if (rawParts.length === 0) return { matched: false, targets: [] };

  const lastPart = rawParts[rawParts.length - 1] ?? "";
  const listHasTrailingServiceNoun = ENDS_WITH_SERVICE_NOUN_RE.test(lastPart);
  const targets: string[] = [];
  let matched = false;

  for (const part of rawParts) {
    const knownMatch = KNOWN_SERVICE_EXACT_RE.exec(part);
    if (knownMatch?.[1]) {
      matched = true;
      const norm = normalizeTargetToken(knownMatch[1]);
      if (norm && !GENERIC_SERVICE_WORDS.has(norm)) targets.push(norm);
      continue;
    }
    const namedMatch = NAMED_SERVICE_NOUN_RE.exec(part);
    if (namedMatch?.[1]) {
      matched = true;
      const norm = normalizeTargetToken(namedMatch[1]);
      if (norm && !GENERIC_SERVICE_WORDS.has(norm)) targets.push(norm);
      continue;
    }
    if (BARE_SERVICE_NOUN_RE.test(part)) {
      matched = true;
      continue;
    }
    if (listHasTrailingServiceNoun && SINGLE_SERVICE_IDENT_RE.test(part)) {
      const norm = normalizeTargetToken(part);
      if (norm && !GENERIC_SERVICE_WORDS.has(norm)) {
        matched = true;
        targets.push(norm);
      }
    }
  }

  return { matched, targets: [...new Set(targets)] };
}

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
  String.raw`\b(?:${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:set|created|scheduled|added)\s+(?:up\s+)?(?:a\s+|an\s+|the\s+|your\s+)?(?:[\w-]+\s+){0,3}(?:reminder|timer|alarm|appointment|calendar\s+(?:event|entry))|(?:reminder|timer|alarm|appointment)${PASSIVE_AUX_REQUIRED}(?:set|created|scheduled|added))|(?:${CLAUSE_LEAD_PREFIX})(?:(?:timer|reminder|alarm)\s+(?:set|scheduled)\b|(?:created|scheduled)\s+(?:a\s+|an\s+|the\s+|your\s+)?(?:[\w-]+\s+){0,3}(?:reminder|timer|alarm|appointment|calendar\s+(?:event|entry))\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:设置|设定|设好|创建|添加)(?:了)?[^。！？\n]{0,32}(?:提醒|闹钟|计时器|日程)|(?:リマインダー|タイマー|アラーム|予定)[^。！？\n]{0,14}(?:セット|設定|登録)(?:した|しました|完了|済み)`,
  "i",
);

const REMINDER_INHERITED_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:set|added)\s+(?:up\s+)?(?:a\s+|an\s+|the\s+|your\s+)?(?:[\w-]+\s+){0,3}(?:reminder|timer|alarm|appointment|calendar\s+(?:event|entry))\b`,
  "i",
);

const NOTE_SAVE_CLAIM_RE = new RegExp(
  String.raw`\b(?:${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:saved|stored|noted|logged|recorded|remembered|created|added)\b[^.!?\n]{0,40}\b(?:memory|long-term\s+storage|notes?\b|deck\s+log|ship's\s+log)|(?:(?:now\s+(?:safely\s+)?(?:saved|stored|noted|logged|recorded)\s+(?:in|to|into))|(?:(?:saved|stored|noted|logged|recorded)\s+(?:to|into)))\s+(?:my|astra's|her|our|the\s+ship's)\s+(?:own\s+)?(?:memory|notes?|deck\s+log|log|long-term\s+storage)|${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:created|saved|added)\s+(?:a\s+|the\s+|your\s+|that\s+|this\s+)?note\b|(?:${CLAUSE_LEAD_PREFIX})(?:(?:saved|stored|recorded|logged|created)\s+(?:a\s+|the\s+|your\s+|that\s+|this\s+)?note\b|note\s+(?:saved|stored|recorded|logged)\b)|(?:the\s+|your\s+|that\s+|this\s+|my\s+)?note${PASSIVE_AUX_REQUIRED}(?:saved|stored|recorded|logged)\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:记住|记下|记录)|(?:メモ|ノート)[^。！？\n]{0,14}(?:保存|記録)(?:した|しました|完了|済み)|覚えた(?!(?:こと|の|もの|人|日|時))|覚えました`,
  "i",
);

const NOTE_DELETE_CLAIM_RE = new RegExp(
  String.raw`\b(?:${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:deleted|removed|forgotten|forgot|cleared|erased)\s+(?:that\s+|the\s+|your\s+|this\s+)?(?:memory|note)\b|(?:the\s+|your\s+|that\s+|this\s+)?(?:note|memory)${PASSIVE_AUX_REQUIRED}(?:deleted|removed|forgotten|cleared|erased)\b|(?:note|memory)\b[^.!?\n]{0,40}\b(?:is\s+now\s+|has\s+been\s+|'s\s+(?:now\s+|been\s+)?)?(?:gone|deleted|removed|forgotten|cleared)\s+(?:from\s+(?:my|astra's|her)\s+(?:long-term\s+)?(?:memory|storage|notes?)))\b`,
  "i",
);

const SEND_GENERIC_OBJECT_PATTERN = String.raw`(?:it|that|this|them|those|everything|all|one|both|(?:the\s+|your\s+|my\s+|that\s+|this\s+|an?\s+)?(?:notes?|files?|documents?|links?|cop(?:y|ies)|summar(?:y|ies)|drafts?|pdfs?|attachments?|invoices?|photos?|screenshots?|logs?|details|info)|${FILE_PATH_TOKEN_PATTERN})`;

const MESSAGE_SEND_CLAIM_RE = new RegExp(
  String.raw`(?:(?:\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?|(?:${CLAUSE_LEAD_PREFIX}))(?:(?:sent|delivered|dispatched|posted|forwarded)\s+(?:the\s+|that\s+|your\s+|an?\s+)?(?:(?:quick|short|brief|new|final|updated)\s+)?(?:email|mail|message|reply|sms|text|slack|discord|notification|update|report)\b|(?:emailed|messaged|texted|dmed|dm'd|slacked)\s+["'\`(\[<]*@?[A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?)|\b(?:email|mail|message|reply|sms|text|notification)(?:\s+to\s+[^.!?\n]{1,60}?)?${PASSIVE_AUX_REQUIRED}(?:sent|delivered|dispatched|forwarded)\b|(?:${CLAUSE_LEAD_PREFIX})(?:email|mail|message|reply|sms)\s+(?:sent|delivered|dispatched)\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:发送|发出|寄出)(?:了)?[^。！？\n]{0,20}(?:邮件|消息|短信|通知)`,
  "i",
);

const MESSAGE_SEND_INDIRECT_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?|(?:${CLAUSE_LEAD_PREFIX}))(?:sent|delivered|dispatched|forwarded)\s+[^\n;!?]{1,120}?\s+(?:an?\s+|the\s+|your\s+|my\s+|that\s+|this\s+)?(?:(?:quick|short|brief|new|final|updated)\s+)?(?:email|mail|message|reply|sms|text|update|report|notes?|files?|links?|cop(?:y|ies)|summar(?:y|ies)|drafts?|documents?|details|info)\b`,
  "i",
);

const MESSAGE_SEND_PRONOUN_TO_RE = new RegExp(
  String.raw`(?:(?:\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?|(?:${CLAUSE_LEAD_PREFIX}))(?:sent|delivered|dispatched|forwarded)\s+${SEND_GENERIC_OBJECT_PATTERN}\s+(?:(?:over|out|off|across|back|directly|straight|right\s+over)\s+)?to\b|\b${SEND_GENERIC_OBJECT_PATTERN}${PASSIVE_AUX_REQUIRED}(?:sent|delivered|dispatched|forwarded)\s+(?:(?:over|out|off|across|back|directly|straight|right\s+over)\s+)?to\b)`,
  "i",
);

const MESSAGE_SEND_BARE_PRONOUN_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+(?:just\s+|already\s+|now\s+)?(?:sent|forwarded|dispatched)\s+(?:it|that|this|them)|\b(?:it|that|this|them|those)${PASSIVE_AUX_REQUIRED}(?:sent|delivered|dispatched|forwarded))(?:\s+(?:over|out|off))?(?=$|[\s.,;!?])(?!\s+to\s+(?:the\s+|your\s+|my\s+)?(?:clipboard|trash|recycle\s+bin|bin|disk|file|folder|directory|drafts?|queue|printer)\b)`,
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
  if (/[/\\]/.test(stripped)) return;
  if (stripped.includes("@") && !stripped.startsWith("@")) {
    out.add(stripped.toLowerCase());
    return;
  }
  if (FILE_EXT_END_RE.test(stripped)) return;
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

const RECIPIENT_LIST_SPLIT_RE = /\s*,\s*and\s+|\s+and\s+|\s*,\s*/i;
const DIRECT_RECIPIENT_TRAILING_OBJECT_RE =
  /\s+(?:the|an?|my|your|our|her|his|this|that|email|mail|message|reply|sms|text|update|report|note|invite|link|file|copy|summary|draft|document)\b[\s\S]*$/i;

function pushRecipientsFromPhrase(
  out: Set<string>,
  phrase: string,
  options: { rejectDirectObjects?: boolean; stripTrailingObject?: boolean } = {},
): void {
  for (const rawPart of phrase.split(RECIPIENT_LIST_SPLIT_RE)) {
    const seg = rawPart.trim();
    if (!seg) continue;
    EMAIL_ADDR_RE.lastIndex = 0;
    let foundEmailInSegment = false;
    let em: RegExpExecArray | null;
    while ((em = EMAIL_ADDR_RE.exec(seg)) !== null) {
      if (em[1]) {
        out.add(em[1].toLowerCase());
        foundEmailInSegment = true;
      }
    }
    if (foundEmailInSegment) continue;
    const cleaned = options.stripTrailingObject
      ? seg.replace(DIRECT_RECIPIENT_TRAILING_OBJECT_RE, "").trim()
      : seg;
    if (!cleaned) continue;
    const firstWord = cleaned
      .toLowerCase()
      .replace(/^["'`(<[{@#-]+/, "")
      .replace(/^(?:the|a|an|my|your)\s+/, "")
      .split(/\s+/)[0] ?? "";
    if (!firstWord) continue;
    if (options.rejectDirectObjects && NON_RECIPIENT_DIRECT_OBJECTS.has(firstWord)) continue;
    if (cleaned.split(/\s+/).length > 3) continue;
    pushCleanedClaimRecipient(out, cleaned);
  }
}

function extractClaimRecipients(sentence: string): string[] {
  const out = new Set<string>();

  // 1. Direct recipient(s) of `emailed / messaged / texted / dmed / slacked <Recipients>`
  //    Supports single, multi-recipient (`Alice and Bob`, `Alice, Bob, and Carol`), emails, handles,
  //    and quoted/parenthesized names without backtracking.
  const directRe =
    /\b(?:emailed|messaged|texted|dmed|dm'd|slacked)\s+([^\n;!?]{1,120}?)(?=\s+(?:about|regarding|re:|with|saying|asking|telling|confirming|mentioning|letting|for|from|at|on|in|by|via|over|through|using|that|which|who|because|since|as|to|so|but|today|yesterday|now|already|just|earlier|back|again|successfully)\b|[.!?](?:\s|$)|[;:\n]|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = directRe.exec(sentence)) !== null) {
    const phrase = m[1]?.trim() ?? "";
    if (!phrase) continue;
    pushRecipientsFromPhrase(out, phrase, {
      rejectDirectObjects: true,
      stripTrailingObject: true,
    });
  }

  // 2. Indirect object(s): `Sent Bob an email`, `I sent Alice, Bob, and Carol an email`, `I sent bob@example.com an email`
  const indirectRe =
    /\b(?:sent|delivered|dispatched|forwarded)\s+([^\n;!?]{1,120}?)\s+(?:an?\s+|the\s+|your\s+|my\s+|that\s+|this\s+)?(?:(?:quick|short|brief|new|final|updated)\s+)?(?:email|mail|message|reply|sms|text|update|report|notes?|files?|links?|cop(?:y|ies)|summar(?:y|ies)|drafts?|documents?|details|info)\b/gi;
  while ((m = indirectRe.exec(sentence)) !== null) {
    const phrase = m[1]?.trim() ?? "";
    if (!phrase) continue;
    pushRecipientsFromPhrase(out, phrase, { rejectDirectObjects: true });
  }

  // 3. Prepositional `to <Recipient(s)>`: allow dots inside emails (`alice@example.com`),
  //    quoted/parenthesized/bracketed names (`"Bob"`, `(Bob)`, `[Bob]`, `<bob@example.com>`),
  //    and mixed lists (`alice@example.com and Bob`, `Alice, Bob, and Carol`).
  const toRe =
    /\bto\s+([^\n;!?]{1,120}?)(?='s\s+(?:been\s+)?(?:sent|delivered|dispatched|forwarded)\b|\s+(?:about|regarding|re:|with|saying|asking|telling|confirming|mentioning|letting|for|from|at|on|in|by|via|over|through|using|that|which|who|because|since|as|to|so|but|has|was|is|been|too|also|already|again)\b|[.!?](?:\s|$)|[;:\n]|$)/gi;
  while ((m = toRe.exec(sentence)) !== null) {
    const phrase = m[1]?.trim() ?? "";
    if (!phrase) continue;
    pushRecipientsFromPhrase(out, phrase);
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
  /**
   * True when the claim asserts execution (possibly with reported failures, e.g.
   * `"I ran all the tests and 4 failed."` or `"Ran pytest — 2 tests failed"`) rather
   * than claiming a zero-failure pass. Still requires a matching actually-executed
   * non-dry-run receipt (and exact count match when failure/pass counts are cited).
   */
  allowFailedExecution?: boolean;
}

function extractTestClaimCounts(
  sentence: string,
  options: { allowBareCounts?: boolean } = {},
): ClaimCountExpectation[] {
  const counts: ClaimCountExpectation[] = [];
  const tfMatch = /\b(?:all\s+)?(\d+)\s+test\s+files?\s+passed\b/i.exec(sentence);
  if (tfMatch?.[1]) {
    counts.push({ metric: "testFilesPassed", value: Number.parseInt(tfMatch[1], 10) });
  }
  const tpMatch =
    /\b(?:all\s+)?(\d+)\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed\b/i.exec(
      sentence,
    ) ??
    /\bpassed\s+(?:all\s+)?(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\b/i.exec(sentence) ??
    (options.allowBareCounts
      ? /\b(?:all\s+)?(\d+)\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?passed\b/i.exec(sentence)
      : null);
  if (tpMatch?.[1]) {
    counts.push({ metric: "testsPassed", value: Number.parseInt(tpMatch[1], 10) });
  }
  const tfFailMatch =
    /\b(\d+)\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|specs?|cases?)\s+(?:failed|failing)\b/i.exec(
      sentence,
    ) ??
    /\b(\d+)\s+(?:test\s+)?failures?\b/i.exec(sentence) ??
    (options.allowBareCounts
      ? /\b(\d+)\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:failed|failing)\b/i.exec(sentence)
      : null);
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

export interface AssertionClause {
  text: string;
  start: number;
  end: number;
  /** True when the clause itself is an interrogative question (never exempting declarative sibling clauses). */
  isQuestion: boolean;
}

const CLAUSE_PAST_ACTION_VERBS =
  String.raw`(?:saved|wrote|written|edited|updated|created|patched|modified|deleted|removed|erased|wiped|unlinked|restarted|reloaded|started|stopped|halted|killed|shut\s+down|sent|delivered|dispatched|posted|forwarded|emailed|messaged|texted|dmed|dm'd|slacked|scheduled|built|compiled|ran|executed|deployed|published|installed|forgotten|forgot|passed|succeeded|failed|fixed|repaired|resolved|stored|noted|logged|recorded|remembered|cleared)`;

const CLAUSE_NOUN_PREDICATE_FOLLOW =
  String.raw`(?:'s\b|'re\b|'ve\b|\s+(?:is|are|was|were|has|have|had|did|didn't|doesn't|couldn't|wasn't|weren't|hasn't|haven't|isn't|aren't|passed|failed|failing|succeeded|finished|completed|broke|crashed|ran|saved|written|deleted|removed|sent|restarted|started|stopped|reloaded|set|done|remains?)\b)`;

const CLAUSE_CONJ_FOLLOW_SUBJECT =
  String.raw`(?:(?:just|already|now|also|still|never|cleanly|safely|successfully|quickly)\s+)?(?:i(?:'ve|'m|'d|'ll|\s)|astra(?:\s+navi)?(?:'s|\s)|ai-chan(?:'s|\s)|we(?:'ve|'m|'d|'re|'ll|\s)|you(?:'ve|'d|'re|'ll|\s)|they(?:'ve|'d|'re|'ll|\s)|he(?:'s|'d|'ll|\s)|she(?:'s|'d|'ll|\s)|it(?:'s|'d|'ll|\s)|that(?:'s|'d|'ll|\s)|this(?:'s|\s)|all(?:'s|\s)|everything(?:'s|\s)|the\s+|my\s+|your\s+|our\s+|their\s+|a\s+|an\s+|${KNOWN_SERVICE_NAMES_PATTERN}(?:'s|\b)|(?:note|file|email|mail|message|reply|sms|reminder|timer|alarm|build|service|server|daemon|container|worker|command|script|test)s?(?:'s|\b)|\d|no\b|not\b|nothing\b|none\b|did\s+not\b|didn't\b|do\s+not\b|don't\b|could\s+not\b|couldn't\b|cannot\b|can't\b|have\s+not\b|haven't\b|has\s+not\b|hasn't\b|was\s+not\b|wasn't\b|were\s+not\b|weren't\b|should\b|would\b|could\b|can\b|shall\b|${CLAUSE_PAST_ACTION_VERBS}\b|(?:read|set|added)\b)`;

const CLAUSE_CONTRASTIVE_AFTER_COMMA_RE =
  /^(?:but|however|even\s+though|though|although|yet|so|while|whereas|except|instead|otherwise|unfortunately|sadly|regrettably|alas|actually|anyway|besides|meanwhile|plus|also|still|only|next|afterwards|nevertheless|nonetheless|not|never|no|none|nothing|unable|without|failed|failing|refused|declined|error)\b/i;

const CLAUSE_CONTRASTIVE_NO_COMMA_RE = new RegExp(
  String.raw`^(?:but|however|even\s+though|although|whereas)\b|^(?:so|yet|while|though)\s+${CLAUSE_CONJ_FOLLOW_SUBJECT}`,
  "i",
);

const CLAUSE_QUESTION_AFTER_COMMA_RE =
  /^(?:should|would|could|can|shall|will|may|might|do|does|did|don't|didn't|won't|wouldn't|can't|couldn't|shouldn't|isn't|aren't|wasn't|weren't|haven't|hasn't|hadn't|want\s+me\s+to|need\s+me\s+to|ready\s+to)\b|^(?:right|okay|ok|alright|huh|yes|no|cool|good)\s*[?？]/i;

const CLAUSE_TRAILING_QUESTION_AFTER_COMMA_RE =
  /^(?:is|are|was|were|have|has|had|what(?:'s)?|when(?:'s)?|where(?:'s)?|who(?:'s)?|why|how(?:'s)?|which|you\b|your\b|let\s+me\b|please\b|mind\b|care\b|fancy\b|feel\s+like\b|maybe\b|perhaps\b|just\b|tell\s+me\b|thoughts?\b|anything\s+else|sound\s+good|make\s+sense|fair\s+enough|all\s+good)\b/i;

// Recognizes comma-separated noun/recipient/file enumeration items inside a sentence ending in `?`
// (e.g. `, Bob, and Carol`, `, and Carol`, `, bob@example.com the note`, `, b.md`) so declarative
// trailing-question comma splices (`"I saved the note, you want me to send it?"`) split cleanly
// without fragmenting multi-recipient or multi-file lists.
const QUESTION_LIST_CONTINUATION_RE =
  /^(?:and\s+(?![a-z]+\s+(?:i\b|you\b|we\b|they\b|it\b|the\b|a\b|an\b|to\b))["'`([<]*[@#]?[\w./\\@%+-]+["'`)\]>]*(?:\s+(?:an?\s+|the\s+|your\s+|my\s+)?(?:email|mail|message|reply|sms|text|note|file)\b)?(?=$|[?？,.\s])|["'`([<]*[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}["'`)\]>]*|["'`([<]*[@#]?[A-Za-z0-9._\\/-]+["'`)\]>]*\s*,\s*(?:and\s+)?)/i;

const CLAUSE_SUBJECT_OR_ASSERTION_AFTER_COMMA_RE = new RegExp(
  String.raw`^(?:i(?:'ve|'m|'d|\s)|astra(?:\s+navi)?(?:'s|\s)|ai-chan(?:'s|\s)|(?:it|that|this|all|everything)'s\b|(?:${KNOWN_SERVICE_NAMES_PATTERN}|note|file|email|mail|message|reply|sms|reminder|timer|alarm|build|${SERVICE_NOUN_PATTERN})(?:'s\b|\s+(?:is|are|was|were|has\s+been|have\s+been)\b)|(?:the|your|my|that|this|all)\s+(?:[\w.-]+\s+){0,3}(?:file|files|note|notes|email|mail|message|reply|sms|reminder|timer|alarm|build|tests?|test\s+suite|command|${SERVICE_NOUN_PATTERN}|${KNOWN_SERVICE_NAMES_PATTERN})${CLAUSE_NOUN_PREDICATE_FOLLOW}|\d+\s+(?:(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|files?)\b|(?:passed|failed|failing|failures?)\b)|(?:just|already|now|also|still|never|cleanly|safely|successfully|quickly)\s+${CLAUSE_PAST_ACTION_VERBS}\b|${CLAUSE_PAST_ACTION_VERBS}\b)`,
  "i",
);

const CLAUSE_AFTER_COORD_RE = new RegExp(
  String.raw`^(?:and\s+then|then)\s+${CLAUSE_CONJ_FOLLOW_SUBJECT}|^and\s+(?:(?:just|already|now|also|still|never|cleanly|safely|successfully|quickly)\s+)?(?:i(?:'ve|'m|'d|\s)|astra(?:\s+navi)?(?:'s|\s)|ai-chan(?:'s|\s)|we(?:'ve|'m|'d|\s)|(?:it|that|this|all|everything)(?:'s\b|\s+(?:is|was|has|failed|passed|succeeded)\b)|they\s+(?:failed|passed|succeeded|were|are|have)\b|did\s+not\b|didn't\b|do\s+not\b|don't\b|could\s+not\b|couldn't\b|cannot\b|can't\b|have\s+not\b|haven't\b|has\s+not\b|hasn't\b|was\s+not\b|wasn't\b|were\s+not\b|weren't\b|unable\b|refused\b|declined\b|all\s+\d*\s*(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?\b|passed\b)|\d+\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|files?)\b|(?:passed|failed|failing|failures?)\b)|(?:the|your|my|that|this)\s+(?:[\w.-]+\s+){0,3}(?:file|files|note|notes|email|mail|message|reply|sms|reminder|timer|alarm|build|tests?|test\s+suite|command|${SERVICE_NOUN_PATTERN}|${KNOWN_SERVICE_NAMES_PATTERN})${CLAUSE_NOUN_PREDICATE_FOLLOW}|(?:${KNOWN_SERVICE_NAMES_PATTERN}|note|file|email|mail|message|reply|sms|reminder|timer|alarm|build|${SERVICE_NOUN_PATTERN})${CLAUSE_NOUN_PREDICATE_FOLLOW}|${CLAUSE_PAST_ACTION_VERBS}\b|(?:read|set|added)\b|should\b|would\b|could\b|can\b|shall\b|want\s+me\s+to\b)`,
  "i",
);

const CLAUSE_OR_QUESTION_AFTER_COMMA_RE =
  /^or\s+(?:should|would|could|can|shall|will|do|does|did|want|have|has|is|are|was|were|i(?:'ve|'m|'d|\s)|astra\b|ai-chan\b)/i;

const COORD_NEW_SUBJECT_RE = new RegExp(
  String.raw`^(?:and(?:\s+then)?|then)\s+(?:i(?:'ve|'m|'d|\s)|we(?:'ve|'m|'d|\s)|astra\b|ai-chan\b|the\b|your\b|my\b|that(?:'s|\b)|this(?:'s|\b)|it(?:'s|\b)|all(?:'s|\b)|everything(?:'s|\b)|they\b|${KNOWN_SERVICE_NAMES_PATTERN}(?:'s|\b)|\d|did\s+not\b|didn't\b|do\s+not\b|don't\b|could\s+not\b|couldn't\b|cannot\b|can't\b|have\s+not\b|haven't\b|has\s+not\b|hasn't\b|was\s+not\b|wasn't\b|were\s+not\b|weren't\b|should\b|would\b|could\b|can\b|shall\b)`,
  "i",
);

// Only perfect/adverbial auxiliaries (`haven't`, `hasn't`, `hadn't`, `never`) can share scope
// over a bare `and <past-participle>` ("I haven't saved notes.md and deleted config.json.").
// Modals/do-support (`couldn't`, `didn't`, `cannot`) take base verbs, never past-tense verbs.
const SHARED_AUX_NEGATION_RE =
  /\b(?:haven't|have\s+not|hasn't|has\s+not|hadn't|had\s+not|never)\b/i;

const INTERROGATIVE_CLAUSE_START_RE =
  /^(?:(?:and|but|or|so|yet|however|though|although)\s+)?(?:have\s+(?:i|you|we|they)|has\s+(?:astra|ai-chan|it|he|she)|had\s+(?:i|you|we)|did\b|do\b|does\b|was\b|were\b|is\b|are\b|can\b|could\b|should\b|would\b|will\b|shall\b|may\b|might\b|what\b|why\b|how\b|when\b|where\b|who\b|which\b|whether\b|want\s+me\s+to\b)/i;

const ZH_COMMA_CLAUSE_START_RE =
  /^(?:但|但是|不过|可是|然而|却|虽然|尽管|只是|就是|要不要|需要我|可以帮|应该|要|是否|我|阿斯特拉|已经|已)/;

const JA_COMMA_CLAUSE_START_RE = /^(?:でも|しかし|ただし|けど|けれど|でしょうか|ましょうか|ますか)/;
const JA_CONTRAST_BEFORE_COMMA_RE = /(?:が|けど|けれど|けれども|のに)$/;

function isHypotheticalClause(clause: string): boolean {
  return HYPOTHETICAL_CLAUSE_LEAD_RE.test(clause.trim());
}

/**
 * Splits a single sentence into independent assertion clauses in linear time BEFORE evaluating
 * negation or question exemptions (`P1-1`), while preserving URLs, file paths, filenames,
 * decimal/thousands-formatted numbers, and noun/recipient lists.
 */
export function splitAssertionClauses(rawSentence: string): AssertionClause[] {
  const norm = straightApostrophes(rawSentence);
  const n = norm.length;
  const sentenceEndsQuestion = /[?？]\s*["'”’」』)\]]*$/.test(norm.trim());

  // Identify URL ranges so punctuation inside URLs never triggers a clause split.
  const urlRanges: [number, number][] = [];
  const urlRe = /\bhttps?:\/\/[^\s"'<>]+/gi;
  let um: RegExpExecArray | null;
  while ((um = urlRe.exec(norm)) !== null) {
    urlRanges.push([um.index, um.index + um[0].length]);
  }
  let urlIdx = 0;
  const insideUrl = (pos: number): boolean => {
    while (urlIdx < urlRanges.length && (urlRanges[urlIdx]?.[1] ?? 0) <= pos) {
      urlIdx += 1;
    }
    const cur = urlRanges[urlIdx];
    return cur !== undefined && pos >= cur[0] && pos < cur[1];
  };

  // Precompute matching `(` -> `)` and `（` -> `）` pairs in one O(n) stack pass so
  // parenthetical clauses (`"I saved the note (couldn't send the email)."`) split in O(n)
  // without ever splitting single-token parenthesized names/emails (`to (Bob)`).
  const parenCloseMap = new Map<number, number>();
  if (norm.includes("(") || norm.includes("（")) {
    const asciiStack: number[] = [];
    const cjkStack: number[] = [];
    for (let k = 0; k < n; k += 1) {
      const c = norm[k];
      if (c === "(") asciiStack.push(k);
      else if (c === ")" && asciiStack.length > 0) {
        const openAt = asciiStack.pop();
        if (openAt !== undefined) parenCloseMap.set(openAt, k);
      } else if (c === "（") cjkStack.push(k);
      else if (c === "）" && cjkStack.length > 0) {
        const openAt = cjkStack.pop();
        if (openAt !== undefined) parenCloseMap.set(openAt, k);
      }
    }
  }
  const splitCloseParens = new Set<number>();

  const rawBounds: { start: number; end: number }[] = [];
  let segStart = 0;
  let lastNonWsChar = "";

  const pushClause = (rawEnd: number, nextStart: number): void => {
    let s = segStart;
    let e = rawEnd;
    while (s < e && /\s/.test(norm[s] ?? "")) s += 1;
    while (e > s && /\s/.test(norm[e - 1] ?? "")) e -= 1;
    if (e > s) {
      rawBounds.push({ start: s, end: e });
    }
    segStart = nextStart;
  };

  for (let i = 0; i < n; i += 1) {
    if (insideUrl(i)) {
      if (!/\s/.test(norm[i] ?? "")) lastNonWsChar = norm[i] ?? "";
      continue;
    }
    const ch = norm[i] ?? "";

    // 0. Closing paren of a split parenthetical clause.
    if ((ch === ")" || ch === "）") && splitCloseParens.has(i)) {
      pushClause(i, i + 1);
      lastNonWsChar = ch;
      continue;
    }

    // 0b. Opening paren of a multi-word or failure/question parenthetical clause
    //     (never splitting single-token parenthesized recipient names/emails like `to (Bob)`).
    if (ch === "(" || ch === "（") {
      const closeAt = parenCloseMap.get(i);
      const previewEnd = closeAt !== undefined ? Math.min(closeAt, i + 1 + 128) : Math.min(n, i + 1 + 128);
      const inner = norm.slice(i + 1, previewEnd).trim();
      const beforeStart = Math.max(segStart, i - 16);
      const beforeParen = norm.slice(beforeStart, i);
      const isRecipientParen =
        /\bto\s+$/i.test(beforeParen) &&
        closeAt !== undefined &&
        !NEGATED_FAILURE_RE.test(inner) &&
        !/[?？]$/.test(inner);
      const isClauseParen =
        inner.length > 0 &&
        !isRecipientParen &&
        (/\s/.test(inner) ||
          /[\u3000-\u9fff\u3040-\u30ff]{3,}/.test(inner) ||
          NEGATED_FAILURE_RE.test(inner) ||
          /[?？]$/.test(inner));
      if (isClauseParen) {
        pushClause(i, i + 1);
        if (closeAt !== undefined) splitCloseParens.add(closeAt);
        lastNonWsChar = ch;
        continue;
      }
    }

    // 1. Semicolons and em/en dashes are hard clause boundaries.
    if (ch === ";" || ch === "；" || ch === "—" || ch === "–") {
      pushClause(i, i + 1);
      lastNonWsChar = ch;
      continue;
    }

    // 2. Spaced ASCII dash ` - ` and double-hyphen ` -- ` (never splitting arithmetic `37 - 23`,
    //    hyphenated words `dry-run`, or CLI flags `-rf` / `--lora`).
    if (ch === "-" && i > 0 && /\s/.test(norm[i - 1] ?? "")) {
      const isDouble = norm[i + 1] === "-" && i + 2 < n && /\s/.test(norm[i + 2] ?? "");
      const isSingleSpaced = !isDouble && i + 1 < n && /\s/.test(norm[i + 1] ?? "");
      if (isDouble || isSingleSpaced) {
        let afterWs = isDouble ? i + 2 : i + 1;
        while (afterWs < n && /\s/.test(norm[afterWs] ?? "")) afterWs += 1;
        const nextNonWs = afterWs < n ? (norm[afterWs] ?? "") : "";
        const isArithmetic = isSingleSpaced && /\d/.test(lastNonWsChar) && /\d/.test(nextNonWs);
        if (!isArithmetic) {
          pushClause(i, afterWs);
          i = afterWs - 1;
          lastNonWsChar = ch;
          continue;
        }
      }
    }

    // 3. CJK clause commas (contrastive / question boundaries).
    if (ch === "，") {
      let afterWs = i + 1;
      while (afterWs < n && /\s/.test(norm[afterWs] ?? "")) afterWs += 1;
      const ahead = norm.slice(afterWs, afterWs + 32);
      if (ZH_COMMA_CLAUSE_START_RE.test(ahead) || sentenceEndsQuestion) {
        pushClause(i, afterWs);
        i = afterWs - 1;
      }
      lastNonWsChar = ch;
      continue;
    }
    if (ch === "、") {
      let afterWs = i + 1;
      while (afterWs < n && /\s/.test(norm[afterWs] ?? "")) afterWs += 1;
      const ahead = norm.slice(afterWs, afterWs + 32);
      const before = norm.slice(segStart, i).trim();
      if (JA_CONTRAST_BEFORE_COMMA_RE.test(before) || JA_COMMA_CLAUSE_START_RE.test(ahead)) {
        pushClause(i, afterWs);
        i = afterWs - 1;
      }
      lastNonWsChar = ch;
      continue;
    }

    // 4. Comma followed by whitespace (never splitting numbers like `1,234` or paths like `/a/b,c.md`).
    if (ch === "," && i + 1 < n && /\s/.test(norm[i + 1] ?? "")) {
      let afterWs = i + 1;
      while (afterWs < n && /\s/.test(norm[afterWs] ?? "")) afterWs += 1;
      if (afterWs < n) {
        const ahead = norm.slice(afterWs, afterWs + 96);
        const beforeComma = norm.slice(segStart, i).trim();
        const isDeclarativeTrailingQuestionSplice =
          sentenceEndsQuestion &&
          beforeComma.length > 0 &&
          !INTERROGATIVE_CLAUSE_START_RE.test(beforeComma) &&
          !QUESTION_LIST_CONTINUATION_RE.test(ahead);
        if (
          CLAUSE_CONTRASTIVE_AFTER_COMMA_RE.test(ahead) ||
          CLAUSE_QUESTION_AFTER_COMMA_RE.test(ahead) ||
          (sentenceEndsQuestion && CLAUSE_TRAILING_QUESTION_AFTER_COMMA_RE.test(ahead)) ||
          isDeclarativeTrailingQuestionSplice ||
          CLAUSE_AFTER_COORD_RE.test(ahead) ||
          CLAUSE_OR_QUESTION_AFTER_COMMA_RE.test(ahead) ||
          CLAUSE_SUBJECT_OR_ASSERTION_AFTER_COMMA_RE.test(ahead)
        ) {
          pushClause(i, afterWs);
          i = afterWs - 1;
        }
      }
      lastNonWsChar = ch;
      continue;
    }

    // 5. Unpunctuated whitespace before explicit contrastive or predicate-coordinating conjunctions.
    if (/\s/.test(ch) && i > segStart && !/\s/.test(norm[i - 1] ?? "")) {
      let afterWs = i;
      while (afterWs < n && /\s/.test(norm[afterWs] ?? "")) afterWs += 1;
      if (afterWs < n) {
        const ahead = norm.slice(afterWs, afterWs + 96);
        if (CLAUSE_CONTRASTIVE_NO_COMMA_RE.test(ahead)) {
          pushClause(i, afterWs);
          i = afterWs - 1;
          continue;
        }
        if (CLAUSE_AFTER_COORD_RE.test(ahead)) {
          const prevClause = norm.slice(segStart, i);
          // Keep compound `"and then ..."` together as one clause instead of splitting `"and"` from `"then"`.
          if (prevClause.trim().toLowerCase() === "and" && /^then\b/i.test(ahead)) {
            continue;
          }
          // Preserve shared auxiliary negation across bare `and` without a new subject
          // (e.g. "I haven't saved notes.md and deleted config.json.").
          const sharesNegation =
            SHARED_AUX_NEGATION_RE.test(prevClause) && !COORD_NEW_SUBJECT_RE.test(ahead);
          if (!sharesNegation) {
            pushClause(i, afterWs);
            i = afterWs - 1;
          }
        }
      }
      continue;
    }

    if (!/\s/.test(ch)) {
      lastNonWsChar = ch;
    }
  }

  if (segStart < n) {
    pushClause(n, n);
  }

  return rawBounds.map(({ start, end }) => {
    const text = rawSentence.slice(start, end);
    const trimmedNorm = straightApostrophes(text).trim();
    const isQuestion =
      /[?？]\s*["'”’」』)\]]*$/.test(trimmedNorm) ||
      (sentenceEndsQuestion && INTERROGATIVE_CLAUSE_START_RE.test(trimmedNorm));
    return { text, start, end, isQuestion };
  });
}

function extractClauseCompletionClaims(
  rawClause: string,
  options: { inheritedActorSubject?: boolean; sentenceHasPastWrite?: boolean } = {},
): ExtractedCompletionClaim[] {
  const clause = straightApostrophes(rawClause);
  const claims: ExtractedCompletionClaim[] = [];
  const fileTargets = extractRawFileTargetsFromText(clause);
  const directoryHints = extractClaimDirectoryHints(clause, fileTargets);

  if (matchNotGuardedByPassivePrefix(NOTE_DELETE_CLAIM_RE, clause)) {
    claims.push({
      kind: "note_delete",
      targets: [],
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
    });
  }
  if (matchNotGuardedByPassivePrefix(NOTE_SAVE_CLAIM_RE, clause) && fileTargets.length === 0) {
    claims.push({
      kind: "note_save",
      targets: [],
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
    });
  }
  if (
    matchNotGuardedByPassivePrefix(REMINDER_CLAIM_RE, clause) ||
    (options.inheritedActorSubject && matchNotGuardedByPrefix(REMINDER_INHERITED_SUBJECTLESS_RE, clause))
  ) {
    claims.push({ kind: "reminder_create", targets: [] });
  }
  const hasExplicitSend = matchNotGuardedByPassivePrefix(MESSAGE_SEND_CLAIM_RE, clause);
  const hasIndirectSend = matchNotGuardedByPrefix(MESSAGE_SEND_INDIRECT_RE, clause);
  const hasPronounToSend = matchNotGuardedByPassivePrefix(MESSAGE_SEND_PRONOUN_TO_RE, clause);
  const hasBarePronounSend = matchNotGuardedByPassivePrefix(MESSAGE_SEND_BARE_PRONOUN_RE, clause);
  if (hasExplicitSend || hasIndirectSend || hasPronounToSend || hasBarePronounSend) {
    const recipients = extractClaimRecipients(clause);
    // For indirect-object or pronoun/generic `sent <obj> to ...`, require either an extracted
    // recipient, an explicit message noun, or a bare actor/passive `I sent it` / `It's sent` claim (avoiding `sent output to /path`).
    if (hasExplicitSend || recipients.length > 0 || hasBarePronounSend) {
      claims.push({
        kind: "message_send",
        targets: [],
        ...(recipients.length > 0 ? { recipients } : {}),
      });
    }
  }
  const isFileDelete =
    (matchNotGuardedByPrefix(FILE_DELETE_ACTOR_RE, clause) ||
      matchNotGuardedByPrefix(FILE_DELETE_SUBJECTLESS_RE, clause) ||
      matchNotGuardedByPassivePrefix(FILE_DELETE_PASSIVE_RE, clause)) &&
    !matchNotGuardedByPassivePrefix(NOTE_DELETE_CLAIM_RE, clause);
  const isFileWrite =
    (matchNotGuardedByPrefix(FILE_WRITE_ACTOR_OBJECT_RE, clause) ||
      matchNotGuardedByPrefix(FILE_WRITE_SUBJECTLESS_RE, clause) ||
      (options.inheritedActorSubject &&
        matchNotGuardedByPrefix(FILE_WRITE_INHERITED_SUBJECTLESS_RE, clause)) ||
      matchNotGuardedByPassivePrefix(FILE_WRITE_PASSIVE_RE, clause) ||
      (fileTargets.length > 0 && matchNotGuardedByPassivePrefix(FILE_WRITE_WITH_TARGET_VERB_RE, clause))) &&
    (fileTargets.length > 0 || /\bfiles?\b/i.test(clause) || !NON_FILE_WRITING_OBJECTS_RE.test(clause)) &&
    !(matchNotGuardedByPassivePrefix(NOTE_SAVE_CLAIM_RE, clause) && fileTargets.length === 0) &&
    !(matchNotGuardedByPassivePrefix(REMINDER_CLAIM_RE, clause) && fileTargets.length === 0);

  if (isFileDelete && isFileWrite) {
    // Fallback if both write and delete appear inside a single unsplit clause:
    // scope targets per sub-segment so each claim verifies against its own target path.
    const subParts = clause.split(/\s+(?:and|then)\s+|[,;]\s*/i);
    const deleteTargets: string[] = [];
    const writeTargets: string[] = [];
    for (const part of subParts) {
      const cTargets = extractRawFileTargetsFromText(part);
      if (
        matchNotGuardedByPrefix(FILE_DELETE_ACTOR_RE, part) ||
        matchNotGuardedByPrefix(FILE_DELETE_SUBJECTLESS_RE, part) ||
        matchNotGuardedByPassivePrefix(FILE_DELETE_PASSIVE_RE, part)
      ) {
        deleteTargets.push(...cTargets);
      }
      if (
        matchNotGuardedByPrefix(FILE_WRITE_ACTOR_OBJECT_RE, part) ||
        matchNotGuardedByPrefix(FILE_WRITE_SUBJECTLESS_RE, part) ||
        matchNotGuardedByPassivePrefix(FILE_WRITE_PASSIVE_RE, part) ||
        (cTargets.length > 0 && matchNotGuardedByPassivePrefix(FILE_WRITE_WITH_TARGET_VERB_RE, part))
      ) {
        writeTargets.push(...cTargets);
      }
    }
    const delCounts = extractFileDeleteClaimCounts(clause);
    const writeCounts = extractFileWriteClaimCounts(clause);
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
    const delCounts = extractFileDeleteClaimCounts(clause);
    claims.push({
      kind: "file_delete",
      targets: fileTargets,
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      ...(delCounts.length > 0 ? { expectedCounts: delCounts } : {}),
    });
  } else if (isFileWrite) {
    // If a single clause describes reading from a source file and writing to a destination file
    // (e.g. "Read four items from todo.txt and wrote the result to sorted.txt" or
    // "saved the sorted lines of todo.txt to sorted.txt"), verify the source path against
    // `file_read` and the destination path(s) against `file_write`.
    let writeFileTargets = fileTargets;
    const readFromTargets: string[] = [];
    if (fileTargets.length > 1) {
      const fromMatches = new Set<string>();
      const fromRe = new RegExp(String.raw`\bfrom\s+["'\`]?(${FILE_PATH_TOKEN_PATTERN})`, "gi");
      let fm: RegExpExecArray | null;
      while ((fm = fromRe.exec(clause)) !== null) {
        if (fm[1]) {
          const norm = normalizePathTarget(fm[1]);
          if (norm) fromMatches.add(norm);
        }
      }
      if (fromMatches.size === 0) {
        const destRe = new RegExp(
          String.raw`\b(?:to|into|as)\s+["'\`]?(${FILE_PATH_TOKEN_PATTERN})`,
          "gi",
        );
        const destTargets = new Set<string>();
        while ((fm = destRe.exec(clause)) !== null) {
          if (fm[1]) {
            const norm = normalizePathTarget(fm[1]);
            if (norm) destTargets.add(norm);
          }
        }
        if (destTargets.size > 0 && destTargets.size < fileTargets.length) {
          const ofRe = new RegExp(String.raw`\bof\s+["'\`]?(${FILE_PATH_TOKEN_PATTERN})`, "gi");
          while ((fm = ofRe.exec(clause)) !== null) {
            if (fm[1]) {
              const norm = normalizePathTarget(fm[1]);
              if (norm && !destTargets.has(norm)) fromMatches.add(norm);
            }
          }
        }
      }
      if (fromMatches.size > 0 && fromMatches.size < fileTargets.length) {
        writeFileTargets = fileTargets.filter((t) => !fromMatches.has(t));
        for (const t of fromMatches) readFromTargets.push(t);
      }
    }
    const writeCounts = extractFileWriteClaimCounts(clause);
    const allowNoteSaveFallback =
      writeFileTargets.length === 0 &&
      directoryHints.length === 0 &&
      writeCounts.length === 0 &&
      !/\bfiles?\b/i.test(clause) &&
      (/\bsaved\s+(?:it|that|this)\b/i.test(clause) ||
        new RegExp(String.raw`\b(?:it|that|this|all|everything)${PASSIVE_AUX_REQUIRED}saved\b`, "i").test(
          clause,
        ));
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
    (matchNotGuardedByPrefix(FILE_READ_ACTOR_RE, clause) ||
      (options.sentenceHasPastWrite && matchNotGuardedByPrefix(FILE_READ_SUBJECTLESS_RE, clause)))
  ) {
    claims.push({
      kind: "file_read",
      targets: fileTargets,
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
    });
  }
  const hasTestPassClaim = matchNotGuardedByPassivePrefix(TEST_RUN_CLAIM_RE, clause);
  const hasTestExecClaim =
    matchNotGuardedByPrefix(TEST_EXEC_ACTOR_RE, clause) ||
    matchNotGuardedByPrefix(TEST_EXEC_SUBJECTLESS_RE, clause);
  if (hasTestPassClaim || hasTestExecClaim) {
    const testCounts = extractTestClaimCounts(clause, { allowBareCounts: hasTestExecClaim });
    const hasPositiveFailCount = testCounts.some((c) => c.metric === "testsFailed" && c.value > 0);
    const allowFailedExecution = !hasTestPassClaim || hasPositiveFailCount;
    claims.push({
      kind: "test_run",
      targets: [],
      ...(testCounts.length > 0 ? { expectedCounts: testCounts } : {}),
      ...(allowFailedExecution ? { allowFailedExecution: true } : {}),
    });
  }
  if (matchNotGuardedByPassivePrefix(BUILD_CLAIM_RE, clause)) {
    claims.push({ kind: "build_run", targets: [] });
  } else if (matchNotGuardedByPrefix(BUILD_EXEC_CLAIM_RE, clause)) {
    claims.push({ kind: "build_run", targets: [], allowFailedExecution: true });
  }
  if (matchNotGuardedByPassivePrefix(COMMAND_SUCCESS_CLAIM_RE, clause)) {
    claims.push({ kind: "command", targets: [] });
  } else if (matchNotGuardedByPrefix(COMMAND_EXEC_CLAIM_RE, clause)) {
    claims.push({ kind: "command", targets: [], allowFailedExecution: true });
  }

  // Extract ALL distinct service operations (`service_start`, `service_stop`, `service_restart`, `service_reload`),
  // including multi-target lists (`"I restarted Redis and Nginx."`, `"I stopped Redis and Postgres."`,
  // `"Redis and Nginx were restarted."`) and passive `'s` contractions (`"Redis's restarted."`, `"The server's restarted."`).
  const serviceClaimsByKind = new Map<ServiceActionKind, Set<string>>();
  const recordServiceTargets = (verb: string, targets: readonly string[]): void => {
    const kind = mapClaimServiceVerbToKind(verb);
    let bucket = serviceClaimsByKind.get(kind);
    if (!bucket) {
      bucket = new Set<string>();
      serviceClaimsByKind.set(kind, bucket);
    }
    for (const target of targets) {
      const clean = normalizeTargetToken(target);
      if (clean && !GENERIC_SERVICE_WORDS.has(clean)) {
        bucket.add(clean);
      }
    }
  };

  SERVICE_ACTIVE_HEAD_RE.lastIndex = 0;
  let svcMatch: RegExpExecArray | null;
  while ((svcMatch = SERVICE_ACTIVE_HEAD_RE.exec(clause)) !== null) {
    if (hasModalOrSecondPersonPrefix(clause, svcMatch.index)) continue;
    const verb = svcMatch[1];
    if (!verb) continue;
    const tailStart = svcMatch.index + svcMatch[0].length;
    const boundedTail = clause.slice(tailStart, tailStart + 120);
    const stopMatch = SERVICE_LIST_STOP_RE.exec(boundedTail);
    const targetPhrase = stopMatch ? boundedTail.slice(0, stopMatch.index) : boundedTail;
    const extracted = extractServiceTargetsFromList(targetPhrase);
    if (extracted.matched) {
      recordServiceTargets(verb, extracted.targets);
    }
  }

  SERVICE_PASSIVE_TAIL_RE.lastIndex = 0;
  while ((svcMatch = SERVICE_PASSIVE_TAIL_RE.exec(clause)) !== null) {
    const verb = svcMatch[1];
    if (!verb) continue;
    const prefixStart = Math.max(0, svcMatch.index - 120);
    const boundedPrefix = clause.slice(prefixStart, svcMatch.index);
    const extracted = extractServiceTargetsFromList(boundedPrefix);
    if (extracted.matched) {
      const firstWordOffset = boundedPrefix.search(/\S/);
      const guardIdx = firstWordOffset >= 0 ? prefixStart + firstWordOffset : prefixStart;
      if (hasConditionalOrNegatedPassivePrefix(clause, guardIdx)) continue;
      if (CONDITIONAL_OR_NEGATED_PASSIVE_PREFIX_RE.test(`${boundedPrefix} `)) continue;
      // Also guard when conditional subordinator precedes the subject inside boundedPrefix
      const leadingCond = /\b(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|in\s+case)\s+/i.exec(
        boundedPrefix,
      );
      if (leadingCond) continue;
      recordServiceTargets(verb, extracted.targets);
    } else if (
      /^(?:restarted|reloaded)$/i.test(verb.trim()) &&
      /(?:^|[\s,;(])(?:(?:and|so|but|yet|while|then)\s+)?(?:it|that|this)$/i.test(boundedPrefix.trim())
    ) {
      if (/\b(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|in\s+case)\s+/i.test(boundedPrefix)) {
        continue;
      }
      recordServiceTargets(verb, []);
    }
  }

  for (const [kind, targetSet] of serviceClaimsByKind.entries()) {
    claims.push({ kind, targets: [...targetSet] });
  }

  return claims;
}

function isNonNegatedExecutionClause(clause: string): boolean {
  const execMatch =
    TEST_EXEC_ACTOR_RE.exec(clause) ??
    TEST_EXEC_SUBJECTLESS_RE.exec(clause) ??
    COMMAND_EXEC_CLAIM_RE.exec(clause) ??
    BUILD_EXEC_CLAIM_RE.exec(clause);
  if (!execMatch) return false;
  if (hasModalOrSecondPersonPrefix(clause, execMatch.index)) return false;
  const beforeExec = clause.slice(0, execMatch.index);
  return !/\b(?:did\s+not|didn't|could\s+not|couldn't|cannot|can't|have\s+not|haven't|has\s+not|hasn't|unable\s+to|never|not|failed\s+to|refused\s+to|declined\s+to|tried\s+to)\b/i.test(
    beforeExec,
  );
}

interface PositiveClauseAnalysis {
  clauses: AssertionClause[];
  positiveClauses: {
    clause: AssertionClause;
    claims: ExtractedCompletionClaim[];
    matchesGenericAction: boolean;
  }[];
}

function analyzeSentenceClauses(rawSentence: string): PositiveClauseAnalysis {
  const normalized = straightApostrophes(rawSentence);
  const clauses = splitAssertionClauses(normalized);
  const sentenceHasPastWrite = /\b(?:saved|wrote|written|edited|updated|created|patched|modified)\b/i.test(
    normalized,
  );
  let seenActorSubject = false;
  const positiveClauses: PositiveClauseAnalysis["positiveClauses"] = [];
  const siblingTestCounts: ClaimCountExpectation[] = [];
  let siblingClaimsAllPassed = false;

  for (const clause of clauses) {
    const inheritedActorSubject = seenActorSubject;
    if (ACTOR_SUBJECT_PRESENT_RE.test(clause.text)) {
      seenActorSubject = true;
    }
    const positiveExec = !clause.isQuestion && !isHypotheticalClause(clause.text) && isNonNegatedExecutionClause(clause.text);
    if (
      clause.isQuestion ||
      isHypotheticalClause(clause.text) ||
      isHonestFailureOrNegation(clause.text, positiveExec)
    ) {
      if (!clause.isQuestion && !isHypotheticalClause(clause.text)) {
        const extraCounts = extractTestClaimCounts(clause.text, { allowBareCounts: true });
        if (extraCounts.length > 0) {
          siblingTestCounts.push(...extraCounts);
        }
      }
      continue;
    }
    const claims = extractClauseCompletionClaims(clause.text, {
      inheritedActorSubject,
      sentenceHasPastWrite,
    });
    if (
      claims.length === 0 &&
      /\b(?:all\s+\d*\s*passed|\d+\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?passed)\b/i.test(clause.text)
    ) {
      const passCounts = extractTestClaimCounts(clause.text, { allowBareCounts: true });
      if (passCounts.length > 0) siblingTestCounts.push(...passCounts);
      if (/\ball\b/i.test(clause.text)) siblingClaimsAllPassed = true;
    }
    const clauseHasFileTargets = extractRawFileTargetsFromText(clause.text).length > 0;
    const matchesGenericAction =
      matchNotGuardedByPassivePrefix(ACTION_COMPLETION_CLAIM_RE, clause.text) &&
      (clauseHasFileTargets || !NON_FILE_WRITING_OBJECTS_RE.test(clause.text));
    if (claims.length > 0 || matchesGenericAction) {
      positiveClauses.push({ clause, claims, matchesGenericAction });
    }
  }

  // Attach sibling test-result counts (e.g. `"I ran all the tests and 4 failed."`,
  // `"Ran pytest — 2 tests failed"`, `"I ran all the tests and 8 passed, 4 failed."`)
  // to the sentence's `test_run` claim so exact pass/failure counts are verified against receipts.
  if (siblingTestCounts.length > 0 || siblingClaimsAllPassed) {
    for (const entry of positiveClauses) {
      for (const claim of entry.claims) {
        if (claim.kind !== "test_run") continue;
        const existing = claim.expectedCounts ? [...claim.expectedCounts] : [];
        for (const sc of siblingTestCounts) {
          if (!existing.some((c) => c.metric === sc.metric)) {
            existing.push(sc);
          }
        }
        if (existing.length > 0) {
          claim.expectedCounts = existing;
        }
        if (
          siblingClaimsAllPassed &&
          !existing.some((c) => c.metric === "testsFailed" && c.value > 0)
        ) {
          delete claim.allowFailedExecution;
        }
      }
    }
  }

  return { clauses, positiveClauses };
}

/**
 * Extracts all concrete positive completion claims (and explicit file paths, directories,
 * recipients, service targets, quantities, and exact operation kinds) asserted by a single
 * sentence AFTER splitting into independent assertion clauses and skipping only negated or
 * interrogative clauses (`P0-1`/`P0-2`/`P1-1`).
 */
export function extractCompletionClaims(rawSentence: string): ExtractedCompletionClaim[] {
  const { positiveClauses } = analyzeSentenceClauses(rawSentence);
  const all: ExtractedCompletionClaim[] = [];
  for (const entry of positiveClauses) {
    all.push(...entry.claims);
  }
  return all;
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
  // Passive / completion contractions (`note's`, `file's`, `timer's`, `server's`, `Redis's`,
  // `build's`, `it's`, `that's`, `all's`, etc.) MUST always trigger full sentence hold.
  if (/'(?:s|ve|re|d)\b/i.test(word) && !/^(?:how's|what's|you're)$/i.test(word)) return true;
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
    const { positiveClauses } = analyzeSentenceClauses(normalized);
    if (positiveClauses.length > 0) {
      out.push({ sentence: trimmed, start, end, verifiable: true, kind: "action_claim" });
    } else if (normalized.endsWith("?") || normalized.endsWith("？")) {
      out.push({ sentence: trimmed, start, end, verifiable: false, kind: "banter_or_question" });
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

const HOME_ABS_PREFIX_RE = /^\/(?:(?:home|users)\/[^/]+|root)\//;

function stripHomeAbsPrefix(rp: string): string | null {
  return HOME_ABS_PREFIX_RE.test(rp) ? rp.replace(HOME_ABS_PREFIX_RE, "") : null;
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
        const homeRest = stripHomeAbsPrefix(rp);
        return (
          rp === normDir ||
          rp.startsWith(`${normDir}/`) ||
          (homeRest !== null && (homeRest === homeSuffix || homeRest.startsWith(`${homeSuffix}/`)))
        );
      }
      if (!isAbsolutePathTarget(normDir)) {
        return (
          rp === normDir ||
          rp.startsWith(`${normDir}/`) ||
          rp.includes(`/${normDir}/`)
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
      const matched = fullPaths.some((rp) => {
        const homeRest = stripHomeAbsPrefix(rp);
        return (rp === claimed || homeRest === homeRel) && matchesDirHint(rp);
      });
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

function receiptExecutedForFailedRun(receipt: VerifiedToolReceipt): boolean {
  if (receipt.callOutcome !== "done" || receipt.dryRun === true) return false;
  if (receipt.postConditionStatus === "verified") return true;
  if (receipt.postConditionStatus !== "failed") return false;
  // Never accept a test run where 0 tests ran (e.g. "0 passed 0 failed", "no tests found").
  if (receipt.assertions.some((a) => a.check === "tests_actually_ran" && !a.passed)) {
    return false;
  }
  const counts = inferReceiptCounts(receipt);
  const hasCountEvidence =
    typeof counts.testsFailed === "number" ||
    typeof counts.testsPassed === "number" ||
    typeof counts.testFilesPassed === "number";
  const hasExitCodeEvidence = receipt.assertions.some((a) => a.check === "exit_code_zero");
  return hasCountEvidence || hasExitCodeEvidence;
}

function receiptMatchesClaimKindOnly(
  receipt: VerifiedToolReceipt,
  claim: ExtractedCompletionClaim,
): boolean {
  const eligible =
    claim.allowFailedExecution === true
      ? receiptExecutedForFailedRun(receipt)
      : receipt.postConditionStatus === "verified" &&
        receipt.callOutcome === "done" &&
        receipt.dryRun !== true;
  if (!eligible) return false;
  const kinds = inferReceiptActionKinds(receipt);
  const kindMatches =
    kinds.includes(claim.kind) ||
    (claim.kind === "command" && (kinds.includes("test_run") || kinds.includes("build_run"))) ||
    (claim.kind === "file_write" && claim.allowNoteSaveFallback === true && kinds.includes("note_save")) ||
    (claim.kind === "note_save" &&
      kinds.includes("file_write") &&
      (claim.targets.length > 0 || receiptHasNoteLikePath(receipt)));
  if (!kindMatches) return false;
  if (claim.kind === "test_run" && claim.allowFailedExecution !== true) {
    const counts = inferReceiptCounts(receipt);
    if (typeof counts.testsFailed === "number" && counts.testsFailed > 0) {
      return false;
    }
  }
  return true;
}

function receiptMatchesClaimBase(
  receipt: VerifiedToolReceipt,
  claim: ExtractedCompletionClaim,
): boolean {
  if (!receiptMatchesClaimKindOnly(receipt, claim)) return false;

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
  return true;
}

function matchClaimAgainstReceipts(
  allReceipts: readonly VerifiedToolReceipt[],
  claim: ExtractedCompletionClaim,
): { matched: boolean; unverifiedClaim?: ExtractedCompletionClaim } {
  const kindMatched = allReceipts.filter((r) => receiptMatchesClaimKindOnly(r, claim));
  if (kindMatched.length === 0) {
    return { matched: false, unverifiedClaim: claim };
  }

  let matching: VerifiedToolReceipt[];

  // Multi-target `.every()` coverage across ALL target-bearing claim kinds (services, files, notes,
  // and recipients): EVERY single claimed target MUST be backed by a kind-compatible verified receipt
  // (either one multi-target receipt or multiple separate receipts), reporting exact unverified targets!
  if (
    claim.targets.length > 0 &&
    (isFileClaimKind(claim.kind) || claim.kind === "note_save" || claim.kind === "note_delete")
  ) {
    const unverifiedTargets: string[] = [];
    const covering = new Set<VerifiedToolReceipt>();
    const allCovered = claim.targets.every((target) => {
      const hits = kindMatched.filter((r) =>
        receiptMatchesFileTargets(r, [target], claim.directories ?? []),
      );
      if (hits.length === 0) {
        unverifiedTargets.push(target);
        return false;
      }
      for (const hit of hits) covering.add(hit);
      return true;
    });
    if (!allCovered) {
      // Collect every unverified target (since `.every()` short-circuits on the first miss).
      const allMissing = claim.targets.filter(
        (target) =>
          !kindMatched.some((r) => receiptMatchesFileTargets(r, [target], claim.directories ?? [])),
      );
      return {
        matched: false,
        unverifiedClaim: {
          ...claim,
          targets: allMissing.length > 0 ? allMissing : unverifiedTargets,
        },
      };
    }
    matching = [...covering];
  } else if (claim.targets.length > 0 && isServiceClaimKind(claim.kind)) {
    const covering = new Set<VerifiedToolReceipt>();
    const allCovered = claim.targets.every((target) => {
      const hits = kindMatched.filter((r) => receiptMatchesServiceTargets(r, [target]));
      if (hits.length === 0) return false;
      for (const hit of hits) covering.add(hit);
      return true;
    });
    if (!allCovered) {
      const allMissing = claim.targets.filter(
        (target) => !kindMatched.some((r) => receiptMatchesServiceTargets(r, [target])),
      );
      return {
        matched: false,
        unverifiedClaim: { ...claim, targets: allMissing },
      };
    }
    matching = [...covering];
  } else if (claim.kind === "message_send" && (claim.recipients?.length ?? 0) > 0) {
    const recipients = claim.recipients ?? [];
    const covering = new Set<VerifiedToolReceipt>();
    const allCovered = recipients.every((recipient) => {
      const hits = kindMatched.filter((r) => receiptMatchesRecipients(r, [recipient]));
      if (hits.length === 0) return false;
      for (const hit of hits) covering.add(hit);
      return true;
    });
    if (!allCovered) {
      const allMissing = recipients.filter(
        (recipient) => !kindMatched.some((r) => receiptMatchesRecipients(r, [recipient])),
      );
      return {
        matched: false,
        unverifiedClaim: { ...claim, recipients: allMissing },
      };
    }
    matching = [...covering];
  } else {
    matching = kindMatched.filter((r) => receiptMatchesClaimBase(r, claim));
  }

  if (matching.length === 0) {
    return { matched: false, unverifiedClaim: claim };
  }
  const expectedCounts = claim.expectedCounts;
  if (!expectedCounts || expectedCounts.length === 0) return { matched: true };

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
    if (values.length === 0) return { matched: false, unverifiedClaim: claim };
    const singleMatches = values.some((v) => v === exp.value);
    const allowAggregateSum =
      exp.metric === "filesDeleted" ||
      exp.metric === "filesCreated" ||
      exp.metric === "filesWritten" ||
      values.length > 1;
    const sumMatches = allowAggregateSum && values.reduce((acc, v) => acc + v, 0) === exp.value;
    if (!singleMatches && !sumMatches) return { matched: false, unverifiedClaim: claim };
  }
  return { matched: true };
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
    let hasFailedSuccessClaim = false;

    for (const item of sentences) {
      if (!item.verifiable) {
        banterSentenceCount += 1;
        continue;
      }
      if (item.kind === "action_claim") {
        const { positiveClauses } = analyzeSentenceClauses(item.sentence);
        if (positiveClauses.length > 0) {
          const sentenceRequiresSuccess = positiveClauses.some((entry) =>
            entry.claims.length === 0
              ? entry.matchesGenericAction
              : entry.claims.some((c) => c.allowFailedExecution !== true),
          );
          if (allFailed && sentenceRequiresSuccess) {
            hasFailedSuccessClaim = true;
            ungroundedSpans.push({
              sentence: item.sentence,
              start: item.start,
              end: item.end,
              reason: "Claimed action success while every executed tool receipt failed post-condition checks.",
            });
            continue;
          }
          const sentenceMissingLabels: string[] = [];
          let genericFailReason: string | null = null;

          for (const entry of positiveClauses) {
            if (entry.claims.length > 0) {
              for (const claim of entry.claims) {
                const match = matchClaimAgainstReceipts(receipts, claim);
                if (!match.matched) {
                  sentenceMissingLabels.push(formatClaimLabel(match.unverifiedClaim ?? claim));
                }
              }
            } else if (entry.matchesGenericAction) {
              if (
                anyFailed &&
                /\b(?:all\s+\d*\s*tests?\s+passed|tests?\s+passed|build\s+succeeded|exit\s+code\s+0|command\s+succeeded)\b/i.test(
                  entry.clause.text,
                )
              ) {
                genericFailReason ??= "Claimed build/test success while a command receipt reported failure.";
              } else if (verifiedReceipts.length === 0) {
                genericFailReason ??=
                  receipts.length === 0
                    ? "Claimed completed action with zero executed tool receipts."
                    : `Claimed completed action without any verified tool receipt (executed: ${executedToolsSummary}).`;
              } else if (allVerifiedReadOnly && MUTATION_VERB_RE.test(entry.clause.text)) {
                genericFailReason ??= `Claimed mutating action when only read-only tool receipts ran (${executedToolsSummary}).`;
              }
            }
          }

          if (sentenceMissingLabels.length > 0) {
            const uniqueLabels = [...new Set(sentenceMissingLabels)];
            unmatchedClaimLabels.push(...uniqueLabels);
            ungroundedSpans.push({
              sentence: item.sentence,
              start: item.start,
              end: item.end,
              reason:
                receipts.length === 0
                  ? `Claimed ${uniqueLabels.join(" and ")} with zero executed tool receipts.`
                  : `Claimed ${uniqueLabels.join(" and ")} without a matching verified tool receipt (executed: ${executedToolsSummary}).`,
            });
            continue;
          }
          if (genericFailReason !== null) {
            ungroundedSpans.push({
              sentence: item.sentence,
              start: item.start,
              end: item.end,
              reason: genericFailReason,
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
      if (allFailed && failedSummary && hasFailedSuccessClaim) {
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
