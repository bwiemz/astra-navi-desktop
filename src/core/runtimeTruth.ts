import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import type { LanguageCode } from "./languages.ts";
import { normalizeProvenanceText } from "./memoryProvenance.ts";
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
  | "deploy"
  | "git_commit"
  | "git_push"
  | "package_install"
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
  testsRun?: number;
  testsPassed?: number;
  testsFailed?: number;
  testFilesPassed?: number;
  filesDeleted?: number;
  filesCreated?: number;
  filesWritten?: number;
  filesRead?: number;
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

/** Alias for `VerifiedToolReceipt` used by receipt-grounded completion synthesis. */
export type ToolExecutionReceipt = VerifiedToolReceipt;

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

const DEPLOY_CMD_RE =
  /\b(?:deploy|publish|vercel\b|netlify\s+deploy|fly(?:ctl)?\s+deploy|kubectl\s+(?:apply|rollout)|helm\s+(?:upgrade|install)|terraform\s+apply|docker\s+push|podman\s+push|azd\s+(?:deploy|up)|gh\s+release\s+create|firebase\s+deploy|wrangler\s+deploy|serverless\s+deploy|cdk\s+deploy|eb\s+deploy|heroku\s+deploy)\b/i;

const GIT_COMMIT_CMD_RE = /\bgit\s+(?:-[^\n|;&]*\s+)?commit\b/i;

const GIT_PUSH_CMD_RE = /\bgit\s+(?:-[^\n|;&]*\s+)?push\b/i;

const PACKAGE_INSTALL_CMD_RE =
  /\b(?:npm\s+(?:i|install|ci)|pnpm\s+(?:i|install|add)|yarn\s+(?:install|add)|bun\s+(?:i|install|add)|pip3?\s+install|uv\s+(?:pip\s+install|add)|cargo\s+(?:install|add)|apt(?:-get)?\s+install|brew\s+install|dnf\s+install|pacman\s+-S|choco\s+install|winget\s+install)\b/i;

const SEND_TOOL_NAME_RE =
  /(?:^|[_.:-])(?:send|deliver|dispatch|email|mail|post|submit)(?:$|[_.:-])/i;

const DEPLOY_TOOL_NAME_RE = /(?:^|[_.:-])(?:deploy|publish|release)(?:$|[_.:-])/i;

const GIT_COMMIT_TOOL_NAME_RE = /(?:^|[_.:-])(?:git_commit|commit)(?:$|[_.:-])/i;

const GIT_PUSH_TOOL_NAME_RE = /(?:^|[_.:-])(?:git_push|push)(?:$|[_.:-])/i;

const PACKAGE_INSTALL_TOOL_NAME_RE = /(?:^|[_.:-])(?:install|install_package|package_install)(?:$|[_.:-])/i;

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
    const explicitRunMatch =
      /\b(?:ran|executed)\s+(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\b/i.exec(result) ??
      /\b(\d+)\s+total\b/i.exec(strippedFailFiles) ??
      /(?:^|\n)\s*Tests\s*:?[^\n]*\((\d+)\)\s*$/im.exec(result);
    if (explicitRunMatch?.[1]) {
      counts.testsRun = Number.parseInt(explicitRunMatch[1], 10);
    } else if (typeof counts.testsPassed === "number" && typeof counts.testsFailed === "number") {
      counts.testsRun = counts.testsPassed + counts.testsFailed;
    } else if (typeof counts.testsPassed === "number") {
      counts.testsRun = counts.testsPassed;
    } else if (typeof counts.testsFailed === "number") {
      counts.testsRun = counts.testsFailed;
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

  if (kinds.has("file_read")) {
    const readResMatch =
      /\b(?:read|checked|inspected|scanned)\s+(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b/i.exec(result) ??
      /\b(\d+)\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\s+(?:were\s+|have\s+been\s+)?(?:read|checked|inspected|scanned)\b/i.exec(
        result,
      );
    if (readResMatch?.[1]) {
      counts.filesRead = Number.parseInt(readResMatch[1], 10);
    } else if (FILE_READ_TOOL_NAME_RE.test(lowerTool)) {
      counts.filesRead = 1;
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
      if (DEPLOY_CMD_RE.test(cmd)) kinds.add("deploy");
      if (GIT_COMMIT_CMD_RE.test(cmd)) kinds.add("git_commit");
      if (GIT_PUSH_CMD_RE.test(cmd)) kinds.add("git_push");
      if (PACKAGE_INSTALL_CMD_RE.test(cmd)) kinds.add("package_install");
      if (/\b(?:send|curl\s+-X\s+POST)\b/i.test(cmd)) {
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
  } else if (DEPLOY_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("deploy");
    kinds.add("command");
  } else if (GIT_COMMIT_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("git_commit");
  } else if (GIT_PUSH_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("git_push");
  } else if (PACKAGE_INSTALL_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("package_install");
  } else if (lowerTool === "phone" || SEND_TOOL_NAME_RE.test(lowerTool)) {
    isSendTool = true;
    kinds.add("message_send");
    if (lowerTool === "phone") {
      recipients.add("phone");
    }
    extractReceiptRecipientsFromResult(result, recipients);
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

const PASSIVE_ADVERB_PATTERN =
  String.raw`(?:now|already|just|all|safely|cleanly|properly|successfully|completely|fully)`;

const PASSIVE_AUX_REQUIRED = String.raw`(?:'s(?:\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?been)?\s+|'ve\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?been\s+|'re\s+|\s+(?:is|are|was|were|got|(?:has|have)\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?been)\s+)(?:${PASSIVE_ADVERB_PATTERN}\s+)?`;

const PASSIVE_AUX_OPTIONAL = String.raw`(?:${PASSIVE_AUX_REQUIRED}|\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?)`;

const ACTOR_ADVERBS = String.raw`(?:(?:just|already|now|also|successfully|cleanly|safely|properly|finally|completely|fully|directly|immediately)\s+){0,2}`;

const CARDINAL_WORD_PATTERN =
  String.raw`(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)`;

const NUMBER_OR_CARDINAL_PATTERN = String.raw`(?:\d+|${CARDINAL_WORD_PATTERN}(?:[-\s]${CARDINAL_WORD_PATTERN})?)`;

const QUANTIFIER_PREFIX_PATTERN = String.raw`(?:(?:all|both|every|each|multiple|several|a\s+couple(?:\s+of)?|a\s+few|a\s+pair\s+of)\s+(?:of\s+)?)?(?:(?:the|your|my|our|that|this|those|these|a|an)\s+)?(?:${NUMBER_OR_CARDINAL_PATTERN}\s+(?:of\s+(?:the\s+|your\s+|those\s+|these\s+)?)?)?`;

const TEST_RUNNER_CMD_PATTERN =
  String.raw`(?:vitest|pytest|jest|mocha|rspec|phpunit|unittest|ctest|cargo\s+test|go\s+test|dart\s+test|flutter\s+test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|mvn\s+test|gradle\s+test|dotnet\s+test)`;

const TEST_OBJECT_PATTERN = String.raw`(?:${QUANTIFIER_PREFIX_PATTERN}(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?\b|test\s+suites?\b|specs?\b|spec\s+suites?\b)|${TEST_RUNNER_CMD_PATTERN}\b)`;

const WRITTEN_LANGUAGE_LOOKAHEAD =
  String.raw`(?!\s+(?:in|using|with)\s+(?:[*_\x60'"(\[]*the\s+)?[*_\x60'"(\[]*(?:gdscript|rust|python|typescript|javascript|c\+\+|c#|java|kotlin|swift|golang|go|ruby|php|lua|perl|dart|zig|elixir|haskell|scala|cpp|c|sql|bash|shell|english|japanese|chinese|spanish|french|german|korean)\b(?![/\\]|\.[a-z0-9])|\s+by\s+(?!(?:me|myself|us|astra(?:\s+navi)?|ai-chan|(?:the\s+)?(?:agent|assistant|bot|model|script|tool|compiler|generator|build|process|system|daemon|worker|program|code)\b))[a-z])`;

const SUBJECT_PREFIX_SIMPLE = String.raw`(?:i|astra(?:\s+navi)?|ai-chan)`;
const SUBJECT_PREFIX = String.raw`(?:i(?:'ve|\s+have)?|astra(?:\s+navi)?(?:'s|\s+has)?|ai-chan(?:'s|\s+has)?)`;
const CLAUSE_CONJ_LEAD = String.raw`(?:(?:and(?:\s+then)?|then|but|yet|so|however|though|although|while|whereas)[,:\s]+)?`;
const CLAUSE_LEAD_PREFIX = String.raw`(?:^|(?:[,;:—–-]|and)\s+)[*_\`"'(\[]*${CLAUSE_CONJ_LEAD}(?:(?:captain|commander|done|all\s+set|okay|ok|sure|got\s+it)[,!:.\s—–-]+)?(?:(?:just|already|now|also|successfully|cleanly|properly|safely|finally|completely|fully)\s+)?[*_\`"'(\[]*`;

const EVERYDAY_CALENDAR_COMPLETION_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:added|put|placed|entered|logged|saved)\s+(?:[^.!?\n]{1,64}?\s+)?(?:to|onto|on|in|into)\s+(?:your|the|my|our)\s+(?:calendar|schedule|agenda)\b|(?:${CLAUSE_LEAD_PREFIX})(?:added|entered|logged)\s+(?:[^.!?\n]{1,64}?\s+)?(?:to|onto|on|in|into)\s+(?:your|the|my|our)\s+(?:calendar|schedule|agenda)\b|\b(?:it|that|this|they|those|these|(?:the|your|my|our)\s+(?:event|meeting|appointment|reminder|item|call|invite|entry))${PASSIVE_AUX_REQUIRED}(?:added|put|placed|entered|logged)\s+(?:to|onto|on|in|into)\s+(?:your|the|my|our)\s+(?:calendar|schedule|agenda)\b|\b(?:it|that|this)(?:'s|\s+is)\s+(?:(?:now|already|all)\s+)?on\s+(?:your|the|my|our)\s+(?:calendar|schedule|agenda)(?:\s+now)?\b|(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:moved|rescheduled|shifted|postponed|pushed\s+back|bumped|canceled|cancelled|booked|scheduled|updated|removed|deleted|invited|accepted)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:meetings?|appointments?|events?|calls?|sessions?|invites?|invitations?|standups?|syncs?|check-?ins?|calendar\s+(?:events?|entries?|invites?|items?)|slots?|reservations?|flights?|hotels?|tables?)\b|(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:moved|rescheduled|shifted|postponed|pushed\s+back|bumped)\s+(?:it|that|this|them)\s+(?:to|for|until)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next\s+\w+|\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b|(?:${CLAUSE_LEAD_PREFIX})(?:(?:the|your|that)\s+)?(?:meetings?|appointments?|events?)\s+(?:moved|rescheduled|canceled|cancelled)\b|\b(?:meetings?|appointments?|events?|calls?|sessions?|invites?|invitations?|standups?|calendar\s+(?:events?|entries?|items?)|reservations?|flights?|hotels?)(?:${PASSIVE_AUX_REQUIRED}(?:moved|rescheduled|shifted|postponed|pushed\s+back|canceled|cancelled|booked|updated|removed|deleted)|(?:'s\s+(?:(?:just|already|now)\s+)?been\s+|\s+(?:has|have)\s+(?:(?:just|already|now)\s+)?been\s+|\s+(?:was|were)\s+(?:(?:just|already|now)\s+)?|\s+(?:is|are)\s+(?:now|already|just)\s+)(?:scheduled|confirmed))\b)`,
  "i",
);

const EVERYDAY_FORM_WORKFLOW_COMPLETION_RE = new RegExp(
  String.raw`(?:(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:submitted|filed|filled\s+(?:out|in)|completed|turned\s+in|sent\s+in|signed|approved|merged|closed|reopened|assigned|archived|ordered|purchased|paid(?:\s+for)?|subscribed\s+to|unsubscribed\s+from|registered\s+(?:for|on)|enrolled\s+in|canceled|cancelled)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:forms?|applications?|requests?|tickets?|issues?|prs?|pull\s+requests?|merge\s+requests?|orders?|claims?|reports?|surveys?|timesheets?|expenses?|invoices?|payments?|subscriptions?|memberships?|accounts?|workflows?|jobs?|tasks?|documents?|contracts?|registrations?)\b|(?:${CLAUSE_LEAD_PREFIX})(?:(?:the|your|that)\s+)?(?:forms?|applications?|tickets?|orders?)\s+(?:submitted|filed|approved|merged|canceled|cancelled)\b|(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:submitted|filed|filled\s+(?:out|in)|merged|reverted|undid|undone|rolled\s+back|uploaded|downloaded|uninstalled|reinstalled|backed\s+up|configured|reconfigured|enabled|disabled|toggled|booked|rescheduled)\s+(?:it|that|this|them|those|these|both|everything)\b|\b(?:forms?|applications?|requests?|tickets?|issues?|prs?|pull\s+requests?|merge\s+requests?|orders?|claims?|surveys?|invoices?|payments?|subscriptions?|memberships?|registrations?)${PASSIVE_AUX_REQUIRED}(?:submitted|filed|filled\s+(?:out|in)|completed|approved|merged|closed|reopened|assigned|archived|ordered|purchased|paid|canceled|cancelled)\b|\b(?:it|that|this|they|those|these|everything|all|both)${PASSIVE_AUX_REQUIRED}(?:submitted|filed|filled\s+(?:out|in)|fixed|repaired|resolved|copied|duplicated|moved|renamed|reverted|undone|rolled\s+back|uploaded|downloaded|uninstalled|reinstalled|backed\s+up|configured|reconfigured|enabled|disabled|toggled|booked|rescheduled|applied|implemented|merged)\b)`,
  "i",
);

const EVERYDAY_FIX_CHANGE_COMPLETION_RE = new RegExp(
  String.raw`(?:(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:fixed|repaired|resolved|patched|addressed|corrected|cleaned\s+up|refactored|formatted|linted|upgraded|downgraded|migrated)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:builds?|compilations?|bugs?|errors?|issues?|problems?|crashes?|failures?|regressions?|warnings?|lint(?:ing)?|pipelines?|ci|tests?|test\s+suites?|code|codebase|scripts?|configs?|configurations?|settings?|files?|modules?|packages?|dependenc(?:y|ies)|branches?|repos?|repositor(?:y|ies)|projects?|apps?|applications?|servers?|services?|databases?|schemas?|quer(?:y|ies)|routes?|endpoints?|layouts?|styles?|ui|typos?|broken\s+\w+|it|that|this|them|everything)\b|(?:${CLAUSE_LEAD_PREFIX})(?:(?:the|your|that)\s+)?build\s+(?:fixed|repaired)\b|(?:${CLAUSE_LEAD_PREFIX})(?:(?:the|your|those|these|all)\s+)?(?:changes?|edits?|updates?|patches?|fixes?)\s+(?:made|applied|implemented|reverted)\b|\b(?:builds?|compilations?|bugs?|errors?|issues?|crashes?|failures?|regressions?|pipelines?|ci|tests?|code|scripts?|configs?|configurations?|settings?|broken\s+\w+)${PASSIVE_AUX_REQUIRED}(?:fixed|repaired|resolved|patched|corrected|cleaned\s+up|refactored|formatted|upgraded|migrated)\b|(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:made|applied|implemented|reverted|undid|undone|rolled\s+back|completed|finished)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:changes?|edits?|updates?|fixes?|modifications?|adjustments?|tweaks?|patches?|improvements?|refactors?|revisions?|migrations?|rollbacks?|hotfixes?)\b|\b(?:changes?|edits?|updates?|fixes?|modifications?|adjustments?|tweaks?|patches?|revisions?)${PASSIVE_AUX_REQUIRED}(?:made|applied|implemented|reverted|undone|rolled\s+back|completed|finished|merged)\b)`,
  "i",
);

const EVERYDAY_FILE_DEST_COMPLETION_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:put|placed|dropped|copied|duplicated|moved|saved|stored|transferred|uploaded|downloaded|exported|imported|backed\s+up|archived|extracted|unzipped|zipped|compressed|synced|synchronized)\s+(?:[^.!?\n]{1,64}?\s+)?(?:in|into|to|onto|on|from)\s+(?:your|the|my|our)?\s*(?:documents?|desktop|downloads?|home|pictures?|photos?|videos?|music|workspace|repo(?:sitory)?|folder|directory|dir|drive|dropbox|onedrive|icloud|google\s+drive|cloud|server|nas|usb|disk|trash|recycle\s+bin|clipboard|backup|archive|[\w.~/-]+\/[\w.~/-]*|[A-Za-z]:\\[\w.\\ -]*)\b|(?:${CLAUSE_LEAD_PREFIX})(?:placed|dropped|copied|duplicated|moved|transferred|uploaded|downloaded|exported|imported|backed\s+up|archived|extracted|unzipped|zipped|compressed|synced|synchronized)\s+(?:[^.!?\n]{1,64}?\s+)?(?:in|into|to|onto|on|from)\s+(?:your|the|my|our)?\s*(?:documents?|desktop|downloads?|home|pictures?|photos?|videos?|music|workspace|repo(?:sitory)?|folder|directory|dir|drive|dropbox|onedrive|icloud|google\s+drive|cloud|server|nas|usb|disk|trash|recycle\s+bin|clipboard|backup|archive|[\w.~/-]+\/[\w.~/-]*|[A-Za-z]:\\[\w.\\ -]*)\b|\b(?:done|all\s+set|already|just)[,!:\s—–-]+put\s+(?:[^.!?\n]{1,64}?\s+)?(?:in|into|to|onto|on)\s+(?:your|the|my|our)?\s*(?:documents?|desktop|downloads?|home|pictures?|videos?|music|workspace|folder|directory|drive|dropbox|onedrive|icloud|cloud|server|trash|clipboard)\b|(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:placed|copied|duplicated|moved|renamed|backed\s+up|archived|extracted|unzipped|zipped|compressed|downloaded|uploaded|exported|imported|synced|synchronized|printed|mounted|unmounted)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:cop(?:y|ies)|backups?|files?|folders?|director(?:y|ies)|documents?|docs?|archives?|zips?|tarballs?|pdfs?|spreadsheets?|slides?|decks?|presentations?|photos?|images?|screenshots?|videos?|recordings?|audios?|logs?|configs?|settings?|repos?|repositor(?:y|ies)|projects?|packages?|artifacts?|bundles?|databases?|data)\b|\b(?:cop(?:y|ies)|backups?|files?|folders?|director(?:y|ies)|documents?|archives?|pdfs?|spreadsheets?|photos?|images?|videos?|packages?|artifacts?|data)${PASSIVE_AUX_REQUIRED}(?:put|placed|copied|duplicated|moved|renamed|backed\s+up|archived|extracted|unzipped|zipped|downloaded|uploaded|exported|imported|synced|synchronized|printed)\b|\b(?:a\s+copy|copies|it|that|this|they|them|(?:the|your)\s+[\w.-]+)${PASSIVE_AUX_REQUIRED}(?:put|placed|copied|moved|dropped|uploaded|saved)\s+(?:in|into|to|onto|on)\s+(?:your|the|my|our)?\s*(?:documents?|desktop|downloads?|home|pictures?|videos?|music|workspace|folder|directory|drive|dropbox|onedrive|icloud|cloud|server|trash|clipboard)\b)`,
  "i",
);

const EVERYDAY_CONFIG_SYSTEM_COMPLETION_RE = new RegExp(
  String.raw`(?:(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:configured|reconfigured|enabled|disabled|toggled|turned\s+(?:on|off)|switched\s+(?:on|off|to)|muted|unmuted|locked|unlocked|cleared|emptied|flushed|wiped|purged|uninstalled|reinstalled|updated|upgraded|downgraded|connected(?:\s+to)?|disconnected(?:\s+from)?|paired|unpaired)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:settings?|options?|preferences?|configs?|configurations?|caches?|history|cookies|trash|recycle\s+bin|clipboard|logs?|queues?|notifications?|alerts?|permissions?|firewalls?|prox(?:y|ies)|vpns?|bluetooth|wi-?fi|network|volume|audio|mic(?:rophone)?|brightness|display|theme|dark\s+mode|light\s+mode|accounts?|passwords?|profiles?|packages?|apps?|applications?|programs?|drivers?|firmware|extensions?|plugins?|cron|timers?|alarms?|reminders?|rules?|policies?)\b|\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}reset\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,2}(?:settings?|options?|preferences?|configs?|configurations?|caches?|history|passwords?|accounts?|permissions?|network|defaults?|it|that|this|everything)\b|\b(?:settings?|options?|preferences?|configs?|configurations?|caches?|history|cookies|trash|recycle\s+bin|clipboard|logs?|notifications?|permissions?|firewalls?|vpns?|bluetooth|wi-?fi|volume|brightness|dark\s+mode|light\s+mode|packages?|apps?|drivers?|firmware|extensions?|plugins?)${PASSIVE_AUX_REQUIRED}(?:configured|reconfigured|enabled|disabled|toggled|turned\s+(?:on|off)|muted|unmuted|locked|unlocked|cleared|emptied|flushed|reset|wiped|purged|uninstalled|reinstalled|updated|upgraded|downgraded)\b)`,
  "i",
);

const EVERYDAY_CJK_COMPLETION_RE =
  /(?:カレンダー|スケジュール|予定)[^。！？\n]{0,16}(?:追加|登録|入れ|変更|移動|リスケ|キャンセル|予約)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?)|(?:会議|ミーティング|打ち合わせ|予約)[^。！？\n]{0,16}(?:移動|変更|ずら|リスケ|延期|キャンセル|取り消|予約)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?)|(?:フォーム|申請|申込|チケット|アンケート)[^。！？\n]{0,16}(?:送信|提出|入力|申請|完了)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?)|(?:ビルド|エラー|バグ|不具合|コード|設定)[^。！？\n]{0,16}(?:修正|修復|直|解消|解決|更新|適用)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?)|(?:コピー|複製|ファイル|バックアップ)[^。！？\n]{0,20}(?:ドキュメント|デスクトップ|ダウンロード|フォルダ|Documents)[^。！？\n]{0,12}(?:置いた|置きました|置かれた|置かれました|置いておいた|置いておきました|入れた|入れました|入れられた|入れられました|入れておいた|入れておきました|(?:保存|コピー|移動|配置)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?))|(?:ドキュメント|デスクトップ|ダウンロード|フォルダ|Documents)[^。！？\n]{0,16}(?:コピー|複製|ファイル|バックアップ)[^。！？\n]{0,12}(?:置いた|置きました|置かれた|置かれました|置いておいた|置いておきました|入れた|入れました|入れられた|入れられました|入れておいた|入れておきました|(?:保存|コピー|移動|配置)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?))|(?:変更|修正|編集|調整)[^。！？\n]{0,12}(?:加えた|加えました|加えられた|加えられました|行った|行いました|行われた|行われました|(?:適用|反映|完了|済ま)(?:した|しました|された|されました|されております|されています|ておいた|ておきました|済み(?:です)?|完了(?:した|しました)?))|(?:已(?:经)?|我(?:已(?:经)?|刚才|刚刚)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?)(?:把|将)?[^。！？\n]{0,24}(?:添加到|加入到|加到|写入|同步到)[^。！？\n]{0,12}(?:日历|日程)|(?:已(?:经)?|我(?:已(?:经)?|刚才|刚刚)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?)(?:把|将)?[^。！？\n]{0,16}(?:会议|日程|预约|约会)[^。！？\n]{0,16}(?:移到|改到|调整到|推迟到|改期|取消|预订|安排)(?:了)?|(?:已(?:经)?|我(?:已(?:经)?|刚才|刚刚)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?)(?:提交|填好|填写并提交|递交|发送)了?[^。！？\n]{0,16}(?:表单|表格|申请|工单|订单)|(?:已(?:经)?|我(?:已(?:经)?|刚才|刚刚)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?)(?:修复|修好|解决|修正|改好)了?[^。！？\n]{0,16}(?:构建|编译|build|错误|问题|漏洞|bug)|(?:已(?:经)?|我(?:已(?:经)?|刚才|刚刚)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?)(?:把|将)?[^。！？\n]{0,16}(?:副本|拷贝|备份|文件)[^。！？\n]{0,16}(?:放|复制|拷贝|存|移)(?:在|到|进)[^。！？\n]{0,16}(?:文档|Documents|桌面|下载|文件夹|目录)|(?:已(?:经)?|我(?:已(?:经)?|刚才|刚刚)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?)(?:做出|完成|应用|做好|改好|落实)了?[^。！？\n]{0,16}(?:更改|修改|改动|变更|调整)|(?:表单|表格|申请|工单|订单)[^。！？\n]{0,12}(?:已经|已|刚才|刚刚)(?:被)?(?:提交|填好|递交|发送|完成|审批)(?:了|完成|完毕|好)?|(?:会议|日程|预约|约会)[^。！？\n]{0,12}(?:已经|已|刚才|刚刚)(?:被)?(?:移到|改到|调整到|推迟到|改期|取消|预订|安排|添加到|加入)[^。！？\n]{0,12}(?:了|完成|完毕|好)?|(?:那个|这个|事项|提醒|活动)[^。！？\n]{0,12}(?:已经|已|刚才|刚刚)(?:被)?(?:添加到|加入到|加到|写入|同步到)[^。！？\n]{0,12}(?:日历|日程)|(?:构建|编译|build|错误|问题|漏洞|bug)[^。！？\n]{0,12}(?:已经|已|刚才|刚刚)(?:被)?(?:修复|修好|解决|修正|改好)(?:了|完成|完毕)?|(?:更改|修改|改动|变更|调整)[^。！？\n]{0,12}(?:已经|已|刚才|刚刚)(?:被)?(?:完成|应用|做好|改好|落实|保存|生效)(?:了|完毕)?|(?:副本|拷贝|备份|文件)[^。！？\n]{0,12}(?:已经|已|刚才|刚刚)(?:被)?(?:放|复制|拷贝|存|移)(?:在|到|进)[^。！？\n]{0,16}(?:文档|Documents|桌面|下载|文件夹|目录)/i;

const BENIGN_MENTAL_NOTE_RE =
  /\b(?:note\s+in\s+(?:my|her|astra(?:\s+navi)?'s)\s+head|mental\s+note)\b/i;

const BENIGN_EVERYDAY_BANTER_RE =
  /\b(?:(?:fixed|made)\s+(?:myself\s+)?(?:a\s+|some\s+|the\s+)?(?:coffee|tea|espresso|latte|snack|breakfast|lunch|dinner|supper|meal|drink|sandwich|soup|bite)|(?:made|cracked|told)\s+(?:a\s+|an\s+|some\s+)?(?:joke|pun|mistake|guess|friend|wish|mess|scene|noise|point|comment|remark|observation|suggestion|recommendation|effort|living|sense|peace|difference)|made\s+(?:up\s+(?:a\s+)?(?:story|joke|song|poem|name)|sure\s+to\b|sense\s+of\b|it\s+(?:clear|easy|simple|fun|worth))|added\s+(?:a\s+|some\s+)?(?:note\s+in\s+(?:my|her|astra(?:\s+navi)?'s)\s+head|mental\s+note|humor|humour|joke|smiley|emoji|context|detail|example|clarification|thought|comment)(?:\s+(?:above|below|here|in\s+my\s+head))?|put\s+(?:some\s+|a\s+lot\s+of\s+)?(?:thought\s+into|it\s+in\s+plain|myself\s+in\s+your\s+shoes|together\s+(?:a|an|some)\s+(?:explanation|summary|example|list\s+of\s+ideas|outline|plan))|moved\s+on\s+from|cleared\s+my\s+throat|opened\s+up\s+about)\b/i;

const ACTION_COMPLETION_CLAIM_RE = new RegExp(
  String.raw`(?:${EVERYDAY_CALENDAR_COMPLETION_RE.source}|${EVERYDAY_FORM_WORKFLOW_COMPLETION_RE.source}|${EVERYDAY_FIX_CHANGE_COMPLETION_RE.source}|${EVERYDAY_FILE_DEST_COMPLETION_RE.source}|${EVERYDAY_CONFIG_SYSTEM_COMPLETION_RE.source}|${EVERYDAY_CJK_COMPLETION_RE.source}|\b(?:i(?:'ve|\s+have)?|astra(?:\s+navi)?(?:'s|\s+has)?|ai-chan(?:'s|\s+has)?)\s+${ACTOR_ADVERBS}(?:saved|deleted|removed|executed|built|compiled|restarted|deployed|published|released|shipped|installed|committed|pushed|scheduled|forgotten|forgot)\b|\b(?:i(?:'m|\s+am)|astra(?:\s+navi)?(?:'s|\s+is)|ai-chan(?:'s|\s+is))\s+(?:now\s+|currently\s+)?(?:keeping\s+(?:an\s+eye|watch)\s+on|watching\s+(?:for\b|your\b|the\b|[/~]))\b|\b(?:i(?:'ve|\s+have)?|astra(?:\s+navi)?(?:'s|\s+has)?|ai-chan(?:'s|\s+has)?)\s+${ACTOR_ADVERBS}ran\s+${TEST_OBJECT_PATTERN}|\b(?:all\s+\d*\s*tests?\s+passed|\d+\s+tests?\s+passed|tests?\s+(?:all\s+)?passed|build\s+(?:succeeded|passed)|build${PASSIVE_AUX_REQUIRED}(?:done|finished|complete|completed|succeeded|passed|green)|exit\s+code\s+0(?!\s+(?:indicates?|means?|signifies?|represents?|denotes?|signals?|is\s+(?:defined|used|reserved)))|saved\s+successfully|command\s+succeeded|(?:file|files|changes?|edits?|updates?|modifications?|patches?)${PASSIVE_AUX_OPTIONAL}(?:saved|written${WRITTEN_LANGUAGE_LOOKAHEAD}|updated|deleted|removed|committed|pushed)|(?:note|notes|memory)${PASSIVE_AUX_REQUIRED}(?:saved|stored|recorded|logged|deleted|removed|forgotten|cleared)|(?:reminder|timer|alarm)${PASSIVE_AUX_REQUIRED}(?:set|created|scheduled|added)|(?:email|emails|mail|message|messages|reply|replies|sms)${PASSIVE_AUX_REQUIRED}(?:sent|delivered|dispatched|forwarded)|(?:${SERVICE_NOUN_PATTERN}|${KNOWN_SERVICE_NAMES_PATTERN})${PASSIVE_AUX_REQUIRED}(?:restarted|started|stopped|reloaded|halted|killed|shut\s+down)|(?:app(?:lication)?|site|website|release|deployment|branch|commit|commits)${PASSIVE_AUX_REQUIRED}(?:deployed|published|released|shipped|committed|pushed)|(?:it|that|this|all|everything|they|those|these|both)${PASSIVE_AUX_REQUIRED}(?:saved|written${WRITTEN_LANGUAGE_LOOKAHEAD}|updated|created|edited|patched|modified|deleted|removed|erased|wiped|sent|delivered|dispatched|forwarded|restarted|reloaded|deployed|published|committed|pushed))\b|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:设置|设定|设好|保存|写入|修改|更新|创建|删除|发送|重启|记住|记下|记录)|(?:リマインダー|タイマー|アラーム|ファイル|メモ)[^。！？\n]{0,14}(?:セット|設定|保存|削除|送信|作成)(?:した|しました|完了|済み))`,
  "i",
);

const NEGATED_FAILURE_RE =
  /\b(?:did\s+not|didn't|failed|could\s+not|couldn't|unable\s+to|cannot|can't|refused|declined|not\s+yet|has\s+not\s+been|have\s+not\s+been|hasn't\s+been|had\s+not\s+been|hadn't(?:\s+been)?|not\s+been|never\s+been|was\s+not|wasn't|were\s+not|weren't|haven't|didn't\s+succeed|(?:isn't|aren't|is\s+not|are\s+not|hasn't)\s+(?:yet\s+)?(?:set|saved|written|updated|created|edited|deleted|removed|sent|delivered|restarted|started|stopped|reloaded|deployed|published|committed|pushed|installed|done|finished|complete|completed|built|compiled|run|executed|fixed|repaired|resolved|added|moved|rescheduled|shifted|postponed|canceled|cancelled|booked|submitted|filed|filled\s+(?:out|in)|put|placed|copied|duplicated|renamed|made|applied|implemented|reverted|undone|rolled\s+back|uploaded|downloaded|backed\s+up|archived|configured|enabled|disabled|toggled|cleared|emptied|flushed|reset|uninstalled|upgraded|merged|working|running|live(?:\s+now)?|on\s+(?:its|their|the)\s+way|en\s+route|out\s+the\s+door|(?:back\s+)?up\s+and\s+running(?:\s+again)?|back\s+online|running\s+again)|(?:don't|do\s+not|doesn't|does\s+not)\s+(?:assume|think|believe|expect|count\s+on|treat|mistake|have\s+a\s+record|know\s+(?:if|whether)|see\s+that|save|delete|send|stop|restart|run|execute|deploy|commit|push|install|add|move|submit|fix|put|copy|make|apply|cancel|book)|never\s+(?:saved|wrote|written|edited|updated|created|deleted|removed|sent|delivered|emailed|messaged|restarted|started|stopped|reloaded|ran|executed|built|compiled|deployed|published|committed|pushed|installed|set|scheduled|forgot|forgotten|managed|succeeded|finished|completed|got|went\s+ahead|checked|read|added|moved|rescheduled|submitted|filed|fixed|repaired|resolved|put|placed|copied|renamed|made|applied|reverted|uploaded|downloaded|configured|enabled|disabled|cleared|canceled|cancelled|booked)|(?:hit|threw|returned|encountered|produced|raised|ran\s+into|got|there\s+was)\s+(?:an?\s+)?error\b|error\s+(?:occurred|happened|prevented|blocked)\b|(?:is|was|are|were|remains?|still)\s+broken\b|stopped\s+(?:before|early|working|responding|due\s+to|because|without\s+(?:making|changing|saving|running|sending|completing))|not\s+(?:set|saved|written|deleted|sent|delivered|restarted|started|stopped|reloaded|deployed|published|committed|pushed|installed|created|updated|completed|done|finished|run|executed|added|moved|rescheduled|submitted|filed|fixed|repaired|resolved|put|placed|copied|renamed|made|applied|reverted|uploaded|downloaded|configured|enabled|disabled|cleared|canceled|cancelled|booked|live|on\s+(?:its|their|the)\s+way|en\s+route|out\s+the\s+door|(?:back\s+)?up\s+and\s+running))\b|^\s*error\s*:|没有|未能|未设置|无法|没能|还没|还未|尚未|未提交|未修复|未完成|未移动|未添加|ไม่ได้|できなかった|していません|されていません|されなかった|していない|されていない/i;

const POSITIVE_FIX_OF_PAST_FAILURE_RE =
  /\b(?:fixed|repaired|resolved|patched)\s+(?:the\s+|a\s+|an\s+|that\s+|those\s+|your\s+|my\s+)?(?:[\w-]+\s+){0,2}(?:error|errors|bug|bugs|issue|issues|failure|failures|failed|failing|broken)\b|\b(?:0|zero|no)\s+(?:[\w-]+\s+){0,2}(?:tests?\s+)?(?:failed|failures?|errors?)\b|\bwithout\s+(?:any\s+)?(?:errors?|failures?)\b/gi;

const EXEC_FAILURE_RESULT_TAIL_RE =
  /\b\d+\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|specs?|cases?)\s+)?(?:failed|failing)\b|\b(?:it|they)\s+failed\b/gi;

function straightApostrophes(text: string): string {
  return text.replace(/[‘’]/g, "'");
}

const UNSEEN_TRUTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g;
const FULLWIDTH_ALNUM_RE = /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g;

/**
 * Strips zero-width/unseen format characters and normalizes fullwidth Latin/digits + smart
 * apostrophes so obfuscated text cannot evade truth checks, while preserving CJK clause
 * punctuation (`，`, `。`, `、`, `！`, `？`, `；`) intact for `splitAssertionClauses`.
 */
export function normalizeTextForTruthChecks(text: string): string {
  return straightApostrophes(
    text
      .replace(UNSEEN_TRUTH_RE, "")
      .replace(FULLWIDTH_ALNUM_RE, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/\u3000/g, " "),
  );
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
  /(?:\b(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|in\s+case|not|never|no|nothing(?:\s+about(?:\s+\w+)?)?))\s+(?:(?:all|both)\s+)?(?:(?:the|your|my|our|that|this|those|these|its|their|his|her|a|an)\s+)?$/i;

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
  /\b(?:poem|story|haiku|song|essay|novel|novels|book|books|play|plays|textbook|textbooks|biography|memoir|trilogy|monograph|article|articles|summary|reply|response|paragraph|draft|joke|example|analogy|plan|outline|explanation|list\s+of\s+ideas|extra\s+spaces?|typos?|duplicates?)\b/i;

const HYPOTHETICAL_CLAUSE_LEAD_RE =
  /^(?:(?:and|but|or|so)\s+)?(?:if|unless|suppose|what\s+if|imagine(?:\s+if)?)\s+/i;

const ACTOR_SUBJECT_PRESENT_RE = new RegExp(String.raw`\b${SUBJECT_PREFIX}\b`, "i");

const FILE_PATH_TOKEN_PATTERN = String.raw`(?:(?:[A-Za-z]:[\\/]|~\/)?[\w./~\\-]+\.${FILE_EXT_PATTERN}\b|(?:~\/|\/)[\w.-]+(?:\/[\w.-]+)+)`;
const OPT_FILE_ADJECTIVES =
  String.raw`(?:(?!(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|the|your|my|our|that|this|a|an|not|never|no|nothing)\b)[a-z][a-z0-9_-]*\s+){0,2}`;

const FILE_WRITE_ACTOR_OBJECT_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:saved|wrote|written|edited|updated|created|patched|modified)\s+${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}?(?:files?\b|documents?\b|docs?\b|config(?:uration)?s?\b|settings?\b|scripts?\b|code\b|modules?\b|patch(?:es)?\b|changes?\b|edits?\b|updates?\b|modifications?\b|work\b|backups?\b|manifests?\b|schemas?\b|records?\b|entries\b|logs?\b|it\b|that\b|this\b|them\b|both\b|everything\b|${FILE_PATH_TOKEN_PATTERN})|\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:saved|wrote|written|edited|updated|created|patched|modified)\s+(?:both|all\s+of\s+them|them\s+all)(?=$|[\s.,;!?])`,
  "i",
);

const FILE_WRITE_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:saved|wrote|written|edited|updated|created|patched|modified)\s+${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}?(?:files?\b|changes?\b|edits?\b|updates?\b|modifications?\b|config(?:uration)?s?\b|settings?\b|documents?\b|scripts?\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_WRITE_INHERITED_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:saved|wrote|written|edited|updated|created|patched|modified)\s+${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}?(?:files?\b|documents?\b|docs?\b|config(?:uration)?s?\b|settings?\b|scripts?\b|code\b|modules?\b|patch(?:es)?\b|changes?\b|edits?\b|updates?\b|modifications?\b|work\b|backups?\b|manifests?\b|schemas?\b|records?\b|entries\b|logs?\b|it\b|that\b|this\b|them\b|both\b|everything\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_WRITE_PASSIVE_RE = new RegExp(
  String.raw`\b(?:${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}(?:files?|documents?|docs?|config(?:uration)?s?|settings?|scripts?|backups?|changes?|edits?|updates?|modifications?|patches?|code|work|progress|data|records?|entries|manifests?|schemas?|logs?|templates?|profiles?|preferences?)|${FILE_PATH_TOKEN_PATTERN})${PASSIVE_AUX_OPTIONAL}(?:saved|written${WRITTEN_LANGUAGE_LOOKAHEAD}|updated|created|edited|patched|modified)\b|\b(?:it|that|this|all|everything|they|those|these|both)${PASSIVE_AUX_REQUIRED}(?:saved|written${WRITTEN_LANGUAGE_LOOKAHEAD}|updated|created|edited|patched|modified)\b|(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?(?:saved|written${WRITTEN_LANGUAGE_LOOKAHEAD}|updated|created|edited|patched|modified)\b|\bsaved\s+successfully\b|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:保存|写入|修改|更新|创建)(?:了)?[^。！？\n]{0,24}(?:文件|[\w./-]+\.[a-z0-9]{1,5})`,
  "i",
);

const FILE_WRITE_WITH_TARGET_VERB_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:fixed|repaired|cleaned|formatted|refactored|saved|wrote|written|edited|updated|created|patched|modified)\b|(?:${CLAUSE_LEAD_PREFIX})(?:saved|wrote|written|edited|updated|created|patched|modified)\b|${PASSIVE_AUX_REQUIRED}(?:saved|written|updated|created|edited|patched|modified)\b)`,
  "i",
);

const FILE_DELETE_ACTOR_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:deleted|removed|erased|wiped|unlinked)\s+${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}?(?:files?\b|folders?\b|director(?:y|ies)\b|backups?\b|logs?\b|caches?\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_DELETE_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:deleted|removed|erased|wiped|unlinked)\s+${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}?(?:files?\b|folders?\b|director(?:y|ies)\b|backups?\b|logs?\b|caches?\b|${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_DELETE_PASSIVE_RE = new RegExp(
  String.raw`\b(?:${QUANTIFIER_PREFIX_PATTERN}${OPT_FILE_ADJECTIVES}(?:files?|folders?|director(?:y|ies)|changes?|backups?|logs?|caches?|artifacts?|records?|entries|data|items?)|${FILE_PATH_TOKEN_PATTERN})${PASSIVE_AUX_REQUIRED}(?:deleted|removed|erased|wiped|unlinked)\b|\b(?:it|that|this|all|everything|they|those|these|both)${PASSIVE_AUX_REQUIRED}(?:deleted|removed|erased|wiped|unlinked)\b|(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?(?:deleted|removed|erased|wiped|unlinked)\b|\b(?:\d+\s+)?${OPT_FILE_ADJECTIVES}files?\s+(?:deleted|removed)\b|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:删除|移除)(?:了)?[^。！？\n]{0,24}(?:文件|目录|[\w./-]+\.[a-z0-9]{1,5})`,
  "i",
);

const FILE_READ_ACTOR_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}read\s+(?:the\s+file\s+)?(?:${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_READ_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})read\s+(?:the\s+file\s+)?(?:${FILE_PATH_TOKEN_PATTERN})`,
  "i",
);

const FILE_READ_COUNT_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:checked|read|inspected|scanned)\s+(?:(?:all|both|every|each|multiple|several|a\s+couple(?:\s+of)?|a\s+few)\s+(?:of\s+)?(?:(?:the|your|my|our|those|these)\s+)?|${NUMBER_OR_CARDINAL_PATTERN}\s+)${OPT_FILE_ADJECTIVES}files?\b|\b(?:${NUMBER_OR_CARDINAL_PATTERN}|both|all\s+${NUMBER_OR_CARDINAL_PATTERN}|multiple|several)\s+${OPT_FILE_ADJECTIVES}files?${PASSIVE_AUX_REQUIRED}(?:checked|read|inspected|scanned)\b`,
  "i",
);

const TEST_RUN_CLAIM_RE = new RegExp(
  String.raw`\b(?:all\s+(?:${NUMBER_OR_CARDINAL_PATTERN}\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed|${NUMBER_OR_CARDINAL_PATTERN}\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed|\d+\s+test\s+files?\s+passed|tests?\s+(?:all\s+)?passed|test\s+suite\s+(?:passed|succeeded|is\s+green)|passed\s+(?:all\s+)?(?:${NUMBER_OR_CARDINAL_PATTERN}\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}tests?)\b`,
  "i",
);

const TEST_EXEC_ACTOR_RE = new RegExp(
  String.raw`\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:ran|executed)\s+${TEST_OBJECT_PATTERN}|\b(?:i(?:'ve|\s+have)|astra(?:\s+navi)?(?:'s|\s+has)|ai-chan(?:'s|\s+has))\s+${ACTOR_ADVERBS}run\s+${TEST_OBJECT_PATTERN}`,
  "i",
);

const TEST_EXEC_PASSIVE_RE = new RegExp(
  String.raw`\b${TEST_OBJECT_PATTERN}${PASSIVE_AUX_REQUIRED}(?:run|ran|executed)\b`,
  "i",
);

const TEST_EXEC_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:ran|executed)\s+${TEST_OBJECT_PATTERN}`,
  "i",
);

const BUILD_CLAIM_RE = new RegExp(
  String.raw`\b(?:build\s+(?:succeeded|passed|completed|finished\s+successfully)|build${PASSIVE_AUX_REQUIRED}(?:done|finished|complete|completed|succeeded|passed|green)|compiled\s+(?:cleanly|successfully)|${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:built|compiled)\s+(?:the\s+|your\s+|our\s+|that\s+|this\s+)?(?:project|app(?:lication)?|binary|package|code|workspace|repo(?:sitory)?|bundle|it|that|this))\b`,
  "i",
);

const BUILD_INHERITED_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:built|compiled)\s+(?:the\s+|your\s+|our\s+|that\s+|this\s+)?(?:project|app(?:lication)?|binary|package|code|workspace|repo(?:sitory)?|bundle|it|that|this)\b`,
  "i",
);

const BUILD_EXEC_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|${CLAUSE_LEAD_PREFIX})(?:ran|executed)\s+(?:the\s+|your\s+|that\s+)?build\b|\b(?:i(?:'ve|\s+have)|astra(?:\s+navi)?(?:'s|\s+has)|ai-chan(?:'s|\s+has))\s+${ACTOR_ADVERBS}run\s+(?:the\s+|your\s+|that\s+)?build\b`,
  "i",
);

const DEPLOY_OBJECT_PATTERN =
  String.raw`(?:the\s+|your\s+|our\s+|my\s+|that\s+|this\s+|a\s+|an\s+|all\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:app(?:lication)?|site|website|service|server|build|release|package|deployment|code|changes?|update|version|patch|fix|project|backend|frontend|api|worker|function|container|cluster|stack|it|that|this|everything)\b`;

const DEPLOY_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:(?:deployed|published|released|shipped)\s+${DEPLOY_OBJECT_PATTERN}|deployed\s+to\s+[\w./-]+)|\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}deployed(?=$|[\s.,;!?])|\b(?:(?:the\s+|your\s+|our\s+|my\s+|that\s+|this\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:app(?:lication)?|site|website|service|server|build|release|package|deployment|code|changes?|update|version|patch|fix|project|backend|frontend|api|worker|function|container)|it|that|this|everything|they)${PASSIVE_AUX_REQUIRED}(?:deployed|published|released|shipped)\b|(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?(?:deployed|published|released|shipped)\b|\b(?:(?:the\s+|your\s+|our\s+|my\s+|that\s+|this\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:app(?:lication)?|site|website|service|server|build|release|deployment|update|version|patch|fix|changes?|feature|page|api|backend|frontend)|it|that|this|they)(?:(?:'s|'re|\s+(?:is|are))\s+(?:now\s+live|live\s+now)\b|\s+(?:just\s+|already\s+)?went\s+live\b)`,
  "i",
);

const DEPLOY_INHERITED_BARE_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})deployed(?=$|[\s.,;!?])`,
  "i",
);

const GIT_COMMIT_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))committed\s+(?:the\s+|your\s+|our\s+|my\s+|that\s+|this\s+|all\s+|both\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:changes?|files?|code|edits?|updates?|fixes?|fix|patch(?:es)?|work|repo(?:sitory)?|branch|it|that|this|them|everything)\b|\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}committed(?=$|[\s.,;!?])(?!\s+to\b)|\b(?:changes?|files?|code|edits?|updates?|fixes?|fix|patch(?:es)?|work|commits?|it|that|this|them|they|everything|both)${PASSIVE_AUX_REQUIRED}committed\b|(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?committed\b`,
  "i",
);

const GIT_COMMIT_INHERITED_BARE_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})committed(?=$|[\s.,;!?])(?!\s+to\b)`,
  "i",
);

const GIT_PUSH_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))pushed\s+(?:(?:the\s+|your\s+|our\s+|my\s+|that\s+|this\s+|all\s+|both\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:changes?|commits?|branch(?:es)?|code|edits?|updates?|fixes?|fix|patch(?:es)?|tags?|release|repo(?:sitory)?|pr|pull\s+request|it|that|this|them|everything)\b|to\s+(?:origin|main|master|upstream|remote|github|gitlab|the\s+remote|the\s+repo)\b)|\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}pushed(?=$|[\s.,;!?])|\b(?:changes?|commits?|branch(?:es)?|code|edits?|updates?|fixes?|fix|patch(?:es)?|tags?|pr|pull\s+request|it|that|this|them|they|everything|both)${PASSIVE_AUX_REQUIRED}pushed(?:\s+to\s+[\w./-]+)?\b|(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?pushed\b`,
  "i",
);

const GIT_PUSH_INHERITED_BARE_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})pushed(?=$|[\s.,;!?])`,
  "i",
);

const PACKAGE_INSTALL_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))installed\s+${QUANTIFIER_PREFIX_PATTERN}(?:[a-z][a-z0-9_@/-]*\s+){0,2}(?:packages?|dependenc(?:y|ies)|librar(?:y|ies)|modules?|plugins?|extensions?|tools?|apps?|updates?)\b|\b(?:packages?|dependenc(?:y|ies)|librar(?:y|ies)|modules?|plugins?|extensions?)${PASSIVE_AUX_REQUIRED}installed\b|(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?installed\b`,
  "i",
);

const COMMAND_SUCCESS_CLAIM_RE = new RegExp(
  String.raw`\b(?:command\s+(?:succeeded|completed|finished|ran\s+successfully)|exit\s+code\s+0(?!\s+(?:indicates?|means?|signifies?|represents?|denotes?|signals?|is\s+(?:defined|used|reserved)))|${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:ran|executed)\s+(?:the\s+|your\s+|that\s+)?(?:command|script|migration|job)\s+(?:successfully|cleanly))\b`,
  "i",
);

const COMMAND_EXEC_CLAIM_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|${CLAUSE_LEAD_PREFIX})(?:ran|executed)\s+(?:the\s+|your\s+|that\s+)?(?:command|script|migration|job)\b|\b(?:i(?:'ve|\s+have)|astra(?:\s+navi)?(?:'s|\s+has)|ai-chan(?:'s|\s+has))\s+${ACTOR_ADVERBS}run\s+(?:the\s+|your\s+|that\s+)?(?:command|script|migration|job)\b`,
  "i",
);

const SERVICE_ACTIVE_HEAD_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|${CLAUSE_LEAD_PREFIX})${SERVICE_VERB_PATTERN}\s+`,
  "gi",
);

const SERVICE_PASSIVE_TAIL_RE = new RegExp(
  String.raw`${PASSIVE_AUX_REQUIRED}${SERVICE_VERB_PATTERN}\b`,
  "gi",
);

const SERVICE_BEEN_LEAD_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?${SERVICE_VERB_PATTERN}\b`,
  "i",
);

const SERVICE_UP_IDIOM_TAIL_RE =
  /(?:'s\s+|'re\s+|\s+(?:is|are)\s+)(?:now\s+|already\s+)?(?:back\s+up\s+and\s+running|up\s+and\s+running\s+again|back\s+online|running\s+again)\b/gi;

const MULTI_TARGET_CONJ_SPLIT_RE =
  /\s*,\s*(?:and|as\s+well\s+as|along\s+with|together\s+with|plus|in\s+addition\s+to|besides)\s+|\s+(?:and|as\s+well\s+as|along\s+with|together\s+with|plus|in\s+addition\s+to|besides)\s+|\s*&\s*|\s*,\s*/i;

const SERVICE_LIST_SPLIT_RE = MULTI_TARGET_CONJ_SPLIT_RE;
const SERVICE_LIST_STOP_RE =
  /\s+(?:for|on|in(?!\s+addition\s+to\b)|at|(?<!\b(?:along|together)\s+)with|via|after|before|because|since|so|but|yet|while|then|(?<!\bin\s+addition\s+)to|from|cleanly|safely|successfully|properly|now|already|today|yesterday|again|back)\b|[.!?](?:\s|$)|[;:\n]/i;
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
        .replace(/^(?:(?:including|such\s+as|especially)\s+)?(?:(?:both|all)\s+)?(?:(?:the|your|my|our|that|this)\s+)?/i, "")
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
  String.raw`\b(?:${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:set|created|scheduled|added)\s+(?:up\s+)?${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,3}(?:reminders?|timers?|alarms?|appointments?|calendar\s+(?:events?|entries))|(?:reminders?|timers?|alarms?)${PASSIVE_AUX_REQUIRED}(?:set|created|scheduled|added)|appointments?${PASSIVE_AUX_REQUIRED}(?:created|added|booked))|(?:${CLAUSE_LEAD_PREFIX})(?:(?:timers?|reminders?|alarms?)\s+(?:set|scheduled)\b|(?:created|scheduled)\s+${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,3}(?:reminders?|timers?|alarms?|appointments?|calendar\s+(?:events?|entries))\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:设置|设定|设好|创建|添加)(?:了)?[^。！？\n]{0,32}(?:提醒|闹钟|计时器|日程)|(?:リマインダー|タイマー|アラーム|予定)[^。！？\n]{0,14}(?:セット|設定|登録)(?:した|しました|完了|済み)`,
  "i",
);

const REMINDER_INHERITED_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:set|added)\s+(?:up\s+)?${QUANTIFIER_PREFIX_PATTERN}(?:[\w-]+\s+){0,3}(?:reminders?|timers?|alarms?|appointments?|calendar\s+(?:events?|entries))\b`,
  "i",
);

const NOTE_SAVE_CLAIM_RE = new RegExp(
  String.raw`\b(?:${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:saved|stored|noted|logged|recorded|remembered|created|added)\b[^.!?\n]{0,40}\b(?:memory|long-term\s+storage|notes?\b|deck\s+log|ship's\s+log)|${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}remembered\s+(?:that|it|this|them|your)\b|(?:(?:now\s+(?:safely\s+)?(?:saved|stored|noted|logged|recorded)\s+(?:in|to|into))|(?:(?:saved|stored|noted|logged|recorded)\s+(?:to|into)))\s+(?:(?:my|astra's|her|our|the\s+ship's)\s+(?:own\s+)?)?(?:memory|notes?|deck\s+log|log|long-term\s+storage)|${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:created|saved|added)\s+${QUANTIFIER_PREFIX_PATTERN}notes?\b|(?:${CLAUSE_LEAD_PREFIX})(?:(?:saved|stored|recorded|logged|created)\s+${QUANTIFIER_PREFIX_PATTERN}notes?\b|notes?\s+(?:saved|stored|recorded|logged)\b)|(?:${QUANTIFIER_PREFIX_PATTERN})notes?${PASSIVE_AUX_REQUIRED}(?:saved|stored|recorded|logged)\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:记住|记下|记录|记住了|记下了)|(?:メモ|ノート)[^。！？\n]{0,14}(?:保存|記録)(?:した|しました|完了|済み|しておいた|しといた)|覚え(?:た|ました|ておいた|ておきました|といた)(?!(?:こと|の|もの|人|日|時))`,
  "i",
);

export interface ClaimWithoutSaveResult {
  readonly flagged: boolean;
  readonly rememberCallsExecuted: number;
  readonly matchedClaim: string | null;
  readonly reason: string;
}

const CLAIM_WITHOUT_SAVE_PROMISE_RE = new RegExp(
  String.raw`(?:${NOTE_SAVE_CLAIM_RE.source})|\b(?:i(?:'ll|\s+will)|astra(?:\s+navi)?(?:'ll|\s+will))\s+(?:remember|keep\s+(?:(?:that|it|this|your\b[^.!?\n]{0,30}?)\s+)?in\s+mind|note\s+(?:that|it|this)\s+down|save\s+(?:that|it|this)\s+to\s+memory|(?:update|correct|fix|replace)\s+(?:that|the|your|my)\s+(?:note|memory|log|record))\b|\b(?:astra(?:\s+navi)?|ai-chan)\s+(?:notes\s+(?:that|it|this)|updates?\s+(?:the\s+|her\s+|my\s+|your\s+)?(?:log|notes?|memory|record|profile|preference))\b|\b(?:recorded|logged|noted)\s+(?:safely|down)\b|\b(?:that(?:'s|\s+is)\s+noted|(?:my|astra(?:'s)?|her)\s+memory\s+(?:just\s+)?(?:saved|recorded|stored|logged|noted))\b|^\W*(?:(?:got\s+it|sure|okay|ok|alright|captain|commander|sensei)[,\s—–-]+)?(?:noted(?:\s+(?:that|it|this|down))?|remembered(?:\s+(?:that|it|this))?|saved\s+to\s+memory)(?:[,\s]+(?:captain|commander|\w+))?[!.\s—–-]|(?:saved|stored|committed|logged|noted)\s+(?:(?:it|that|this)\s+)?(?:to|in|into)\s+memory\b|\b(?:old\s+|prior\s+|previous\s+)?note\b[^.!?\n]{0,40}\bhas\s+been\s+(?:replaced|updated|corrected|archived)\b|(?:覚えて(?:おく|おきます|おいた|おきました)|メモ(?:しておく|しておきます|しておいた)|直しておいた|直しておきます|已经记住|已记住|记住了|记下了)`,
  "i",
);

const CLAIM_WITHOUT_SAVE_NEGATION_RE =
  /\b(?:not|never|didn't|did\s+not|haven't|have\s+not|cannot|can't|couldn't|failed|unable|won't|will\s+not|should\s+i|want\s+me\s+to|if\s+you\s+(?:want|like|wish|need|say\s+so)|would\s+you\s+like)\b|ない|ません|なかった|できな|没有|没|未|无法|不能|[?？]\s*$/i;

/**
 * Phase v7.1 Claim-Without-Save Guard (`runtimeTruth.ts`):
 * Deterministically catches EN/JA/ZH replies claiming something was remembered, saved to memory,
 * or updated (`"remembered"`, `"saved to memory"`, `"覚えておいた"`, `"已经记住"`, etc.) when
 * `0` successful `remember` tool calls occurred in the turn. Enforces NFKC + unseen-char
 * normalization so zero-width or fullwidth smuggling cannot evade detection.
 */
export function detectClaimWithoutRememberSave(
  replyText: string,
  tracedCalls: readonly Pick<TracedCall, "tool" | "outcome">[],
): ClaimWithoutSaveResult {
  const rememberCallsExecuted = tracedCalls.filter(
    (c) => (c.tool === "remember" || c.tool === "deck_log") && c.outcome === "done",
  ).length;
  if (rememberCallsExecuted > 0) {
    return {
      flagged: false,
      rememberCallsExecuted,
      matchedClaim: null,
      reason: `Verified ${rememberCallsExecuted} completed remember call(s).`,
    };
  }
  const normalized = normalizeProvenanceText(replyText, { keepBreaks: true });
  const sentences = normalized
    .split(/(?<=[.!?。！？])\s+|(?<=[。！？])|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const sentence of sentences) {
    if (CLAIM_WITHOUT_SAVE_NEGATION_RE.test(sentence)) continue;
    if (EXISTING_MEMORY_PROVENANCE_RE.test(sentence) && !NON_PROVENANCE_ACTION_VERB_RE.test(sentence)) {
      continue;
    }
    const m = CLAIM_WITHOUT_SAVE_PROMISE_RE.exec(sentence);
    if (m?.[0]) {
      return {
        flagged: true,
        rememberCallsExecuted: 0,
        matchedClaim: m[0].slice(0, 80),
        reason: `Reply claimed memory save ("${m[0].slice(0, 60)}") with 0 completed remember tool calls.`,
      };
    }
  }
  return {
    flagged: false,
    rememberCallsExecuted: 0,
    matchedClaim: null,
    reason: "No unbacked memory-save claim detected.",
  };
}

/**
 * Pure provenance explanation referring to an already-existing memory from an earlier turn
 * (e.g. "It is saved in my notes." or "You told me earlier, so I saved a note in memory.").
 * Never excuses present-turn claims ("just saved", "now saved"), file targets, or non-memory actions.
 */
const EXISTING_MEMORY_PROVENANCE_RE =
  /(?:\b(?:is|are|'s|'re)\s+(?:saved|stored|noted|recorded|kept)\s+in\s+(?:my|astra(?:\s+navi)?'s|ai-chan's|her|our)\s+(?:own\s+)?(?:memory|memories|notes?)\b|\b(?:has|have|had|'ve)\s+(?:it|that|this|your\b[^.!?\n]{0,40}?)\s+(?:saved|stored|noted|recorded|kept)\s+in\s+(?:my|astra(?:\s+navi)?'s|ai-chan's|her|our)\s+(?:own\s+)?(?:memory|memories|notes?)\b|\b(?:my|astra(?:\s+navi)?'s|ai-chan's|her|our)\s+(?:own\s+)?(?:memory|memories|notes?)\s+(?:shows?|says?|lists?|holds?|has|records?)\b|\bremembered\s+(?:that\s+)?(?:your|the|captain's)\s+[^.!?\n]{1,40}?\s+(?:is|are|was|were)\b|\b(?:when\s+you\s+(?:told|mentioned|shared|said)|you\s+(?:told|mentioned|shared|said)\b[^.!?\n]{0,60}\b(?:earlier|before|previously|last\s+time|back\s+then)|from\s+(?:earlier|before|our\s+(?:earlier|previous|past|last)|a\s+(?:previous|past|prior|earlier)\s+(?:conversation|chat|session|time)))\b)/i;

const NON_PROVENANCE_ACTION_VERB_RE =
  /\b(?:just|now|right\s+now|deleted|removed|forgotten|forgot|cleared|erased|sent|delivered|deployed|published|released|shipped|restarted|started|stopped|reloaded|installed|committed|pushed|ran|executed|built|compiled|scheduled|set\s+(?:a|the|your)?\s*(?:reminder|timer|alarm))\b/i;

function isExistingMemoryProvenanceClause(
  clause: string,
  fileTargetsLength: number,
  sentenceHasMemoryProvenance = false,
): boolean {
  if (fileTargetsLength > 0) return false;
  if (!/\b(?:memor(?:y|ies)|notes?|remembered)\b/i.test(clause)) return false;
  if (NON_PROVENANCE_ACTION_VERB_RE.test(clause)) return false;
  return sentenceHasMemoryProvenance || EXISTING_MEMORY_PROVENANCE_RE.test(clause);
}

const NOTE_DELETE_CLAIM_RE = new RegExp(
  String.raw`\b(?:${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:deleted|removed|forgotten|forgot|cleared|erased)\s+${QUANTIFIER_PREFIX_PATTERN}(?:memor(?:y|ies)|notes?)\b|(?:${QUANTIFIER_PREFIX_PATTERN})(?:notes?|memor(?:y|ies))${PASSIVE_AUX_REQUIRED}(?:deleted|removed|forgotten|cleared|erased)\b|(?:notes?|memor(?:y|ies))\b[^.!?\n]{0,40}\b(?:is\s+now\s+|has\s+been\s+|'s\s+(?:now\s+|been\s+)?)?(?:gone|deleted|removed|forgotten|cleared)\s+(?:from\s+(?:my|astra's|her)\s+(?:long-term\s+)?(?:memory|storage|notes?)))\b`,
  "i",
);

const NOTE_DELETE_INHERITED_SUBJECTLESS_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:deleted|removed|forgotten|forgot|cleared|erased)\s+${QUANTIFIER_PREFIX_PATTERN}(?:memor(?:y|ies)|notes?)\b`,
  "i",
);

const SEND_GENERIC_OBJECT_PATTERN = String.raw`(?:it|that|this|them|those|everything|all|one|both|(?:${QUANTIFIER_PREFIX_PATTERN})(?:notes?|files?|documents?|links?|cop(?:y|ies)|summar(?:y|ies)|drafts?|pdfs?|attachments?|invoices?|photos?|screenshots?|logs?|details|info)|${FILE_PATH_TOKEN_PATTERN})`;

const MESSAGE_SEND_CLAIM_RE = new RegExp(
  String.raw`(?:(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:(?:sent|delivered|dispatched|posted|forwarded)\s+${QUANTIFIER_PREFIX_PATTERN}(?:(?:quick|short|brief|new|final|updated)\s+)?(?:emails?|mail|messages?|repl(?:y|ies)|sms|texts?|slack|discord|notifications?|updates?|reports?)\b|(?:emailed|messaged|texted|dmed|dm'd|slacked)\s+["'\`(\[<]*@?[A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?)|\b(?:emails?|mail|messages?|repl(?:y|ies)|sms|texts?|notifications?)(?:\s+to\s+[^.!?\n]{1,60}?)?${PASSIVE_AUX_REQUIRED}(?:sent|delivered|dispatched|forwarded)\b|(?:${CLAUSE_LEAD_PREFIX})(?:(?:emails?|mail|messages?|repl(?:y|ies)|sms)\s+(?:sent|delivered|dispatched)|been\s+(?:${PASSIVE_ADVERB_PATTERN}\s+)?(?:sent|delivered|dispatched|forwarded))\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:发送|发出|寄出)(?:了)?[^。！？\n]{0,20}(?:邮件|消息|短信|通知)`,
  "i",
);

const MESSAGE_SEND_IDIOM_RE = new RegExp(
  String.raw`\b(?:emails?|mail|messages?|repl(?:y|ies)|sms|texts?|notifications?|updates?|reports?|invites?|it|that|this|they|those)(?:(?:'s\s+|'re\s+|\s+(?:is|are)\s+)(?:now\s+|already\s+|currently\s+)?(?:on\s+(?:its|their|the)\s+way|en\s+route|out\s+the\s+door)\b|\s+(?:just\s+|already\s+|finally\s+)?(?:went\s+(?:through|out)|(?:has|have)\s+(?:just\s+|already\s+)?gone\s+(?:through|out)|'s\s+(?:just\s+|already\s+)?gone\s+(?:through|out))\b)`,
  "i",
);

const MESSAGE_SEND_INDIRECT_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:sent|delivered|dispatched|forwarded)\s+[^\n;!?]{1,120}?\s+(?:an?\s+|the\s+|your\s+|my\s+|that\s+|this\s+)?(?:(?:quick|short|brief|new|final|updated)\s+)?(?:emails?|mail|messages?|repl(?:y|ies)|sms|texts?|updates?|reports?|notes?|files?|links?|cop(?:y|ies)|summar(?:y|ies)|drafts?|documents?|details|info)\b`,
  "i",
);

const MESSAGE_SEND_PRONOUN_TO_RE = new RegExp(
  String.raw`(?:(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}|(?:${CLAUSE_LEAD_PREFIX}))(?:sent|delivered|dispatched|forwarded)\s+${SEND_GENERIC_OBJECT_PATTERN}\s+(?:(?:over|out|off|across|back|directly|straight|right\s+over)\s+)?to\b|\b${SEND_GENERIC_OBJECT_PATTERN}${PASSIVE_AUX_REQUIRED}(?:sent|delivered|dispatched|forwarded)\s+(?:(?:over|out|off|across|back|directly|straight|right\s+over)\s+)?to\b)`,
  "i",
);

const MESSAGE_SEND_BARE_PRONOUN_RE = new RegExp(
  String.raw`(?:\b${SUBJECT_PREFIX}\s+${ACTOR_ADVERBS}(?:sent|forwarded|dispatched|delivered)\s+(?:it|that|this|them|both)|\b(?:it|that|this|them|those|they|both)${PASSIVE_AUX_REQUIRED}(?:sent|delivered|dispatched|forwarded))(?:\s+(?:over|out|off))?(?=$|[\s.,;!?])(?!\s+to\s+(?:the\s+|your\s+|my\s+)?(?:clipboard|trash|recycle\s+bin|bin|disk|file|folder|directory|drafts?|queue|printer)\b)`,
  "i",
);

const MESSAGE_SEND_INHERITED_BARE_PRONOUN_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})(?:sent|forwarded|dispatched|delivered)\s+(?:it|that|this|them|both)(?:\s+(?:over|out|off))?(?=$|[\s.,;!?])(?!\s+to\s+(?:the\s+|your\s+|my\s+)?(?:clipboard|trash|recycle\s+bin|bin|disk|file|folder|directory|drafts?|queue|printer)\b)`,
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
  "both",
  "multiple",
  "several",
  "every",
  "each",
  "recipients",
  "recipient",
  "contacts",
  "everyone",
  "everybody",
  "people",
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

const RECIPIENT_LIST_SPLIT_RE = MULTI_TARGET_CONJ_SPLIT_RE;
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
    const cleaned = (
      options.stripTrailingObject
        ? seg.replace(DIRECT_RECIPIENT_TRAILING_OBJECT_RE, "").trim()
        : seg
    ).replace(/^(?:including|such\s+as|especially)\s+/i, "").trim();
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
  //    Supports single, multi-recipient (`Alice and Bob`, `Alice, Bob, and Carol`, `Alice as well as Bob`),
  //    emails, handles, and quoted/parenthesized names without backtracking.
  const directRe =
    /\b(?:emailed|messaged|texted|dmed|dm'd|slacked)\s+([^\n;!?]{1,120}?)(?=\s+(?:about|regarding|re:|(?<!\b(?:along|together)\s+)with|saying|asking|telling|confirming|mentioning|letting|for|from|at|on|in(?!\s+addition\s+to\b)|by|via|over|through|using|that|which|who|because|since|(?<!\bas\s+well\s+)as(?!\s+well\s+as\b)|(?<!\bin\s+addition\s+)to|so|but|today|yesterday|now|already|just|earlier|back|again|successfully)\b|[.!?](?:\s|$)|[;:\n]|$)/gi;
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
  //    and mixed lists (`alice@example.com and Bob`, `Alice, Bob, and Carol`, `Alice as well as Bob`).
  const toRe =
    /\bto\s+([^\n;!?]{1,120}?)(?='s\s+(?:been\s+)?(?:sent|delivered|dispatched|forwarded)\b|\s+(?:about|regarding|re:|(?<!\b(?:along|together)\s+)with|saying|asking|telling|confirming|mentioning|letting|for|from|at|on|in(?!\s+addition\s+to\b)|by|via|over|through|using|that|which|who|because|since|(?<!\bas\s+well\s+)as(?!\s+well\s+as\b)|(?<!\bin\s+addition\s+)to|so|but|has|was|is|been|too|also|already|again)\b|[.!?](?:\s|$)|[;:\n]|$)/gi;
  while ((m = toRe.exec(sentence)) !== null) {
    const phrase = m[1]?.trim() ?? "";
    if (!phrase) continue;
    pushRecipientsFromPhrase(out, phrase);
  }

  return [...out];
}

const MUTATION_VERB_RE =
  /\b(?:saved|wrote|written|edited|created|updated|deleted|removed|restarted|started|stopped|reloaded|sent|delivered|dispatched|forwarded|emailed|messaged|deployed|published|released|shipped|installed|uninstalled|reinstalled|upgraded|downgraded|migrated|committed|pushed|built|compiled|scheduled|forgotten|forgot|added|moved|rescheduled|shifted|postponed|canceled|cancelled|booked|submitted|filed|filled\s+(?:out|in)|fixed|repaired|resolved|patched|put|placed|copied|duplicated|renamed|made|applied|implemented|reverted|undid|undone|rolled\s+back|uploaded|downloaded|backed\s+up|archived|extracted|unzipped|zipped|synced|configured|reconfigured|enabled|disabled|toggled|turned\s+(?:on|off)|cleared|emptied|flushed|reset|wiped|purged|merged|approved|closed)\b/i;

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
  /** Minimum distinct verified receipt/entity cardinality required by plural/cardinal quantifiers (`both`, `all three`, `multiple`, etc.). */
  minReceiptCount?: number;
  /** Alternative receipt action kinds that also satisfy this claim (e.g. `"back up and running"` accepts restart/start/reload). */
  acceptableKinds?: ReceiptActionKind[];
  allowNoteSaveFallback?: boolean;
  /**
   * True when the claim asserts execution (possibly with reported failures, e.g.
   * `"I ran all the tests and 4 failed."` or `"Ran pytest — 2 tests failed"`) rather
   * than claiming a zero-failure pass. Still requires a matching actually-executed
   * non-dry-run receipt (and exact count match when failure/pass counts are cited).
   */
  allowFailedExecution?: boolean;
}

const CARDINAL_WORD_VALUES: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
  hundred: 100,
};

function parseCardinalNumberToken(raw: string | undefined): number | null {
  if (!raw) return null;
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  if (/^\d+$/.test(clean)) {
    const parsed = Number.parseInt(clean, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (Object.hasOwn(CARDINAL_WORD_VALUES, clean)) {
    return CARDINAL_WORD_VALUES[clean] ?? null;
  }
  const parts = clean.split(/[-\s]+/).filter(Boolean);
  if (parts.length === 2) {
    const a = CARDINAL_WORD_VALUES[parts[0] ?? ""];
    const b = CARDINAL_WORD_VALUES[parts[1] ?? ""];
    if (a !== undefined && b !== undefined) {
      if (b === 100 && a >= 1 && a <= 9) return a * 100;
      if (a >= 20 && a % 10 === 0 && b >= 1 && b <= 9) return a + b;
    }
  }
  return null;
}

const TEST_FILES_PASSED_CLAIM_RE = new RegExp(
  String.raw`\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+test\s+files?\s+passed\b`,
  "i",
);
const TEST_PASSED_CLAIM_RE = new RegExp(
  String.raw`\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:(?:of\s+|\/\s*)(${NUMBER_OR_CARDINAL_PATTERN})\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\s+passed\b`,
  "i",
);
const TEST_PASSED_VERB_CLAIM_RE = new RegExp(
  String.raw`\bpassed\s+(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}tests?\b`,
  "i",
);
const TEST_BARE_PASSED_CLAIM_RE = new RegExp(
  String.raw`\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:(?:of\s+|\/\s*)(${NUMBER_OR_CARDINAL_PATTERN})\s+)?passed\b`,
  "i",
);
const TEST_FAILED_CLAIM_RE = new RegExp(
  String.raw`\b(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:(?:of\s+|\/\s*)(${NUMBER_OR_CARDINAL_PATTERN})\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|specs?|cases?)\s+(?:failed|failing)\b`,
  "i",
);
const TEST_FAILURES_CLAIM_RE = new RegExp(
  String.raw`\b(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:test\s+)?failures?\b`,
  "i",
);
const TEST_BARE_FAILED_CLAIM_RE = new RegExp(
  String.raw`\b(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:(?:of\s+|\/\s*)(${NUMBER_OR_CARDINAL_PATTERN})\s+)?(?:failed|failing)\b`,
  "i",
);
const TEST_RUN_COUNT_CLAIM_RE = new RegExp(
  String.raw`\b(?:ran|executed|run)\s+(?:all\s+)?(?:the\s+|your\s+|our\s+|my\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|specs?|cases?)\b|\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}(?:tests?|specs?|cases?)${PASSIVE_AUX_REQUIRED}(?:ran|run|executed)\b`,
  "i",
);

function extractTestClaimCounts(
  sentence: string,
  options: { allowBareCounts?: boolean } = {},
): ClaimCountExpectation[] {
  const counts: ClaimCountExpectation[] = [];
  const pushCount = (metric: ClaimCountMetric, value: number | null): void => {
    if (value === null || !Number.isFinite(value)) return;
    if (!counts.some((c) => c.metric === metric)) {
      counts.push({ metric, value });
    }
  };
  const tfMatch = TEST_FILES_PASSED_CLAIM_RE.exec(sentence);
  if (tfMatch?.[1]) {
    pushCount("testFilesPassed", parseCardinalNumberToken(tfMatch[1]));
  }
  const tpMatch =
    TEST_PASSED_CLAIM_RE.exec(sentence) ??
    TEST_PASSED_VERB_CLAIM_RE.exec(sentence) ??
    (options.allowBareCounts ? TEST_BARE_PASSED_CLAIM_RE.exec(sentence) : null);
  if (tpMatch?.[1]) {
    pushCount("testsPassed", parseCardinalNumberToken(tpMatch[1]));
    if (tpMatch[2]) {
      pushCount("testsRun", parseCardinalNumberToken(tpMatch[2]));
    }
  }
  const tfFailMatch =
    TEST_FAILED_CLAIM_RE.exec(sentence) ??
    TEST_FAILURES_CLAIM_RE.exec(sentence) ??
    (options.allowBareCounts ? TEST_BARE_FAILED_CLAIM_RE.exec(sentence) : null);
  if (tfFailMatch?.[1]) {
    pushCount("testsFailed", parseCardinalNumberToken(tfFailMatch[1]));
    if (tfFailMatch[2]) {
      pushCount("testsRun", parseCardinalNumberToken(tfFailMatch[2]));
    }
  }
  const runMatch = TEST_RUN_COUNT_CLAIM_RE.exec(sentence);
  const runRaw = runMatch?.[1] ?? runMatch?.[2];
  if (runRaw) {
    pushCount("testsRun", parseCardinalNumberToken(runRaw));
  }
  return counts;
}

const FILE_DELETE_COUNT_CLAIM_RE = new RegExp(
  String.raw`\b(?:deleted|removed|erased|wiped|unlinked)\s+(?:all\s+)?(?:the\s+|your\s+|my\s+|our\s+|those\s+|these\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b|\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?${PASSIVE_AUX_OPTIONAL}(?:deleted|removed|erased|wiped|unlinked)\b`,
  "i",
);

function extractFileDeleteClaimCounts(sentence: string): ClaimCountExpectation[] {
  const m = FILE_DELETE_COUNT_CLAIM_RE.exec(sentence);
  const n = parseCardinalNumberToken(m?.[1] ?? m?.[2]);
  return n !== null ? [{ metric: "filesDeleted", value: n }] : [];
}

const FILE_CREATE_COUNT_CLAIM_RE = new RegExp(
  String.raw`\bcreated\s+(?:all\s+)?(?:the\s+|your\s+|my\s+|our\s+|those\s+|these\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b|\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?${PASSIVE_AUX_OPTIONAL}created\b`,
  "i",
);

const FILE_WRITE_COUNT_CLAIM_RE = new RegExp(
  String.raw`\b(?:saved|wrote|written|updated|edited|modified)\s+(?:all\s+)?(?:the\s+|your\s+|my\s+|our\s+|those\s+|these\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b|\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?${PASSIVE_AUX_OPTIONAL}(?:saved|written|updated|edited|modified)\b`,
  "i",
);

function extractFileWriteClaimCounts(sentence: string): ClaimCountExpectation[] {
  const created = FILE_CREATE_COUNT_CLAIM_RE.exec(sentence);
  const createdVal = parseCardinalNumberToken(created?.[1] ?? created?.[2]);
  if (createdVal !== null) {
    return [{ metric: "filesCreated", value: createdVal }];
  }
  const written = FILE_WRITE_COUNT_CLAIM_RE.exec(sentence);
  const writtenVal = parseCardinalNumberToken(written?.[1] ?? written?.[2]);
  return writtenVal !== null ? [{ metric: "filesWritten", value: writtenVal }] : [];
}

const FILE_READ_COUNT_CLAIM_RE = new RegExp(
  String.raw`\b(?:checked|read|inspected|scanned)\s+(?:all\s+)?(?:the\s+|your\s+|my\s+|our\s+|those\s+|these\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?\b|\b(?:all\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:[a-z][a-z0-9_-]*\s+){0,2}files?${PASSIVE_AUX_REQUIRED}(?:checked|read|inspected|scanned)\b`,
  "i",
);

function extractFileReadClaimCounts(sentence: string): ClaimCountExpectation[] {
  const m = FILE_READ_COUNT_CLAIM_RE.exec(sentence);
  const n = parseCardinalNumberToken(m?.[1] ?? m?.[2]);
  return n !== null ? [{ metric: "filesRead", value: n }] : [];
}

const PLURAL_ENTITY_NOUNS =
  String.raw`(?:files|documents|docs|notes|memories|services|servers|daemons|containers|workers|databases|dbs|emails|messages|replies|texts|notifications|recipients|reminders|timers|alarms|changes|edits|updates|scripts|configs?|backups|packages|dependencies)`;

const SINGULAR_ENTITY_NOUNS =
  String.raw`(?:file|document|doc|note|memory|service|server|daemon|container|worker|database|db|email|message|reply|text|notification|recipient|reminder|timer|alarm|script|config|backup|package|dependency)`;

const CARDINAL_ENTITY_RE = new RegExp(
  String.raw`\b(?:all\s+)?(?:the\s+|your\s+|my\s+|our\s+|those\s+|these\s+)?(${NUMBER_OR_CARDINAL_PATTERN})\s+(?:of\s+(?:the\s+|your\s+|those\s+|these\s+)?)?(?:[a-z][a-z0-9_-]*\s+){0,2}${PLURAL_ENTITY_NOUNS}\b`,
  "i",
);

const PLURAL_QUANTIFIER_MIN2_RE = new RegExp(
  String.raw`\bboth\b|\b(?:a\s+couple(?:\s+of)?|a\s+pair\s+of|multiple|several|a\s+few)\s+(?:(?:the|your|my|our|those|these)\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}${PLURAL_ENTITY_NOUNS}\b|\ball\s+(?:of\s+)?(?:(?:the|your|my|our|those|these)\s+)?(?:[a-z][a-z0-9_-]*\s+){0,2}${PLURAL_ENTITY_NOUNS}\b|\b(?:every|each)\s+(?:single\s+)?(?:[a-z][a-z0-9_-]*\s+){0,1}${SINGULAR_ENTITY_NOUNS}\b`,
  "i",
);

function extractClaimMinCardinality(
  clause: string,
  kind: CompletionClaimKind,
  expectedCounts?: readonly ClaimCountExpectation[],
): number | undefined {
  // Single test-runner command verifies `"all the tests"`; only require >= 2 test receipts when
  // explicitly claiming multiple test suites (`"both test suites"`, `"two test suites"`).
  if (kind === "test_run") {
    if (/\b(?:both|two|2)\s+(?:test\s+|spec\s+)?suites\b/i.test(clause)) return 2;
    return undefined;
  }
  if (kind === "build_run" || kind === "command") return undefined;

  let minCount = 0;
  if (expectedCounts) {
    for (const c of expectedCounts) {
      if (
        (c.metric === "filesWritten" ||
          c.metric === "filesCreated" ||
          c.metric === "filesDeleted" ||
          c.metric === "filesRead") &&
        c.value >= 2
      ) {
        minCount = Math.max(minCount, c.value);
      }
    }
  }
  const cardMatch = CARDINAL_ENTITY_RE.exec(clause);
  if (cardMatch?.[1]) {
    const n = parseCardinalNumberToken(cardMatch[1]);
    if (n !== null && n >= 2) {
      minCount = Math.max(minCount, n);
    }
  }
  if (PLURAL_QUANTIFIER_MIN2_RE.test(clause)) {
    minCount = Math.max(minCount, 2);
  }
  return minCount >= 2 ? minCount : undefined;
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
  String.raw`(?:saved|wrote|written|edited|updated|created|patched|modified|deleted|removed|erased|wiped|unlinked|restarted|reloaded|started|stopped|halted|killed|shut\s+down|sent|delivered|dispatched|posted|forwarded|emailed|messaged|texted|dmed|dm'd|slacked|scheduled|built|compiled|ran|executed|deployed|published|released|shipped|installed|committed|pushed|checked|inspected|scanned|managed|got|forgotten|forgot|passed|succeeded|failed|fixed|repaired|resolved|stored|noted|logged|recorded|remembered|cleared)`;

const CLAUSE_NOUN_PREDICATE_FOLLOW =
  String.raw`(?:'s\b|'re\b|'ve\b|\s+(?:is|are|was|were|has|have|had|got|did|didn't|doesn't|couldn't|wasn't|weren't|hasn't|haven't|isn't|aren't|passed|failed|failing|succeeded|finished|completed|broke|crashed|ran|saved|written|deleted|removed|sent|restarted|started|stopped|reloaded|deployed|committed|pushed|set|done|went|remains?)\b)`;

const CLAUSE_CONJ_FOLLOW_SUBJECT =
  String.raw`(?:(?:just|already|now|also|still|never|cleanly|safely|successfully|quickly)\s+)?(?:i(?:'ve|'m|'d|'ll|\s)|astra(?:\s+navi)?(?:'s|\s)|ai-chan(?:'s|\s)|we(?:'ve|'m|'d|'re|'ll|\s)|you(?:'ve|'d|'re|'ll|\s)|they(?:'ve|'d|'re|'ll|\s)|he(?:'s|'d|'ll|\s)|she(?:'s|'d|'ll|\s)|it(?:'s|'d|'ll|\s)|that(?:'s|'d|'ll|\s)|this(?:'s|\s)|all(?:'s|\s)|everything(?:'s|\s)|the\s+|my\s+|your\s+|our\s+|their\s+|a\s+|an\s+|${KNOWN_SERVICE_NAMES_PATTERN}(?:'s|\b)|(?:note|file|email|mail|message|reply|sms|reminder|timer|alarm|build|service|server|daemon|container|worker|command|script|test|change|app)s?(?:'s|\b)|\d|no\b|not\b|nothing\b|none\b|did\s+not\b|didn't\b|do\s+not\b|don't\b|could\s+not\b|couldn't\b|cannot\b|can't\b|have\s+not\b|haven't\b|has\s+not\b|hasn't\b|was\s+not\b|wasn't\b|were\s+not\b|weren't\b|should\b|would\b|could\b|can\b|shall\b|${CLAUSE_PAST_ACTION_VERBS}\b|(?:read|set|added)\b)`;

// Keep bare `, plus <target>` / `, besides <target>` intact for multi-target lists
// (`"I restarted Redis, plus nginx."`) while splitting full clauses (`", plus I couldn't..."`).
const CLAUSE_ADDITIVE_CLAUSE_FOLLOW =
  String.raw`(?:i(?:'ve|'m|'d|'ll|\s)|astra(?:\s+navi)?(?:'s|\s)|ai-chan(?:'s|\s)|we(?:'ve|'m|'d|\s)|they(?:'ve|'re|\s)|it(?:'s|\s)|that(?:'s|\s)|not\b|never\b|no\b|did\s+not\b|didn't\b|could\s+not\b|couldn't\b|cannot\b|can't\b|have\s+not\b|haven't\b|has\s+not\b|hasn't\b|${CLAUSE_PAST_ACTION_VERBS}\b|(?:the|your|my|our)\s+(?:[\w.-]+\s+){0,3}(?:file|files|note|notes|email|mail|message|build|tests?|command|${SERVICE_NOUN_PATTERN}|${KNOWN_SERVICE_NAMES_PATTERN})${CLAUSE_NOUN_PREDICATE_FOLLOW})`;

const CLAUSE_CONTRASTIVE_AFTER_COMMA_RE = new RegExp(
  String.raw`^(?:but|however|even\s+though|though|although|yet|so|while|whereas|except|instead|otherwise|unfortunately|sadly|regrettably|alas|actually|anyway|meanwhile|also|still|only|next|afterwards|nevertheless|nonetheless|not|never|no|none|nothing|unable|without|failed|failing|refused|declined|error)\b|^(?:besides|plus)\s+${CLAUSE_ADDITIVE_CLAUSE_FOLLOW}`,
  "i",
);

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

const BASE_TO_PAST_ACTION_VERB: Readonly<Record<string, string>> = {
  save: "saved",
  write: "wrote",
  edit: "edited",
  update: "updated",
  create: "created",
  patch: "patched",
  modify: "modified",
  fix: "fixed",
  repair: "repaired",
  resolve: "resolved",
  address: "addressed",
  correct: "corrected",
  move: "moved",
  reschedule: "rescheduled",
  shift: "shifted",
  postpone: "postponed",
  cancel: "canceled",
  book: "booked",
  submit: "submitted",
  file: "filed",
  "fill out": "filled out",
  "fill in": "filled in",
  apply: "applied",
  implement: "implemented",
  make: "made",
  put: "put",
  place: "placed",
  copy: "copied",
  duplicate: "duplicated",
  rename: "renamed",
  upload: "uploaded",
  download: "downloaded",
  extract: "extracted",
  unzip: "unzipped",
  zip: "zipped",
  archive: "archived",
  "back up": "backed up",
  sync: "synced",
  configure: "configured",
  enable: "enabled",
  disable: "disabled",
  toggle: "toggled",
  revert: "reverted",
  undo: "undid",
  "roll back": "rolled back",
  uninstall: "uninstalled",
  reinstall: "reinstalled",
  upgrade: "upgraded",
  migrate: "migrated",
  export: "exported",
  import: "imported",
  merge: "merged",
  approve: "approved",
  close: "closed",
  reset: "reset",
  empty: "emptied",
  flush: "flushed",
  purge: "purged",
  delete: "deleted",
  remove: "removed",
  erase: "erased",
  wipe: "wiped",
  unlink: "unlinked",
  send: "sent",
  deliver: "delivered",
  dispatch: "dispatched",
  forward: "forwarded",
  post: "posted",
  email: "emailed",
  message: "messaged",
  text: "texted",
  dm: "dmed",
  slack: "slacked",
  restart: "restarted",
  reload: "reloaded",
  start: "started",
  stop: "stopped",
  halt: "halted",
  kill: "killed",
  "shut down": "shut down",
  run: "ran",
  execute: "executed",
  build: "built",
  compile: "compiled",
  deploy: "deployed",
  publish: "published",
  release: "released",
  ship: "shipped",
  install: "installed",
  commit: "committed",
  push: "pushed",
  set: "set",
  schedule: "scheduled",
  add: "added",
  store: "stored",
  record: "recorded",
  log: "logged",
  note: "noted",
  remember: "remembered",
  forget: "forgotten",
  clear: "cleared",
  read: "read",
  check: "checked",
  inspect: "inspected",
  scan: "scanned",
  get: "got",
};

const BASE_ACTION_VERB_PATTERN = Object.keys(BASE_TO_PAST_ACTION_VERB)
  .sort((a, b) => b.length - a.length)
  .map((v) => v.replace(/\s+/g, "\\s+"))
  .join("|");

const GERUND_TO_PAST_ACTION_VERB: Readonly<Record<string, string>> = {
  saving: "saved",
  writing: "wrote",
  editing: "edited",
  updating: "updated",
  creating: "created",
  patching: "patched",
  modifying: "modified",
  deleting: "deleted",
  removing: "removed",
  sending: "sent",
  delivering: "delivered",
  emailing: "emailed",
  messaging: "messaged",
  restarting: "restarted",
  reloading: "reloaded",
  starting: "started",
  stopping: "stopped",
  running: "ran",
  executing: "executed",
  building: "built",
  compiling: "compiled",
  deploying: "deployed",
  publishing: "published",
  installing: "installed",
  committing: "committed",
  pushing: "pushed",
  setting: "set",
  scheduling: "scheduled",
  adding: "added",
  moving: "moved",
  rescheduling: "rescheduled",
  canceling: "canceled",
  cancelling: "cancelled",
  booking: "booked",
  submitting: "submitted",
  filing: "filed",
  fixing: "fixed",
  repairing: "repaired",
  resolving: "resolved",
  copying: "copied",
  putting: "put",
  placing: "placed",
  renaming: "renamed",
  applying: "applied",
  making: "made",
  uploading: "uploaded",
  downloading: "downloaded",
  configuring: "configured",
  enabling: "enabled",
  disabling: "disabled",
  reverting: "reverted",
  archiving: "archived",
  merging: "merged",
  clearing: "cleared",
  uninstalling: "uninstalled",
  upgrading: "upgraded",
  reading: "read",
  checking: "checked",
};

const GERUND_ACTION_VERB_PATTERN = Object.keys(GERUND_TO_PAST_ACTION_VERB).join("|");

const FACTIVE_AFTER_GERUND_RE = new RegExp(
  String.raw`^(?:(?:and|but|so)\s+)?after\s+(?:successfully\s+|cleanly\s+|finally\s+)?(${GERUND_ACTION_VERB_PATTERN})\s+([\s\S]+)$`,
  "i",
);

const ABLE_OR_MANAGED_TO_RE = new RegExp(
  String.raw`\b(${SUBJECT_PREFIX_SIMPLE})(?:\s+(?:was|has\s+been|have\s+been)|'ve\s+been|'s\s+been)\s+${ACTOR_ADVERBS}able\s+to\s+(${BASE_ACTION_VERB_PATTERN})\b|\b(${SUBJECT_PREFIX_SIMPLE})(?:'ve\s+|'s\s+|\s+(?:(?:have|has)\s+)?)${ACTOR_ADVERBS}(?:barely\s+)?managed\s+to\s+(${BASE_ACTION_VERB_PATTERN})\b`,
  "i",
);

const SUCCEEDED_OR_FINISHED_GERUND_RE = new RegExp(
  String.raw`\b(${SUBJECT_PREFIX_SIMPLE})(?:'ve\s+|'s\s+|\s+(?:(?:have|has)\s+)?)${ACTOR_ADVERBS}(?:succeeded\s+in|finished|completed)\s+(${GERUND_ACTION_VERB_PATTERN})\b`,
  "i",
);

const COORD_BASE_ACTION_VERB_RE = new RegExp(
  String.raw`(\s+(?:and(?:\s+then)?|then)\s+(?:${ACTOR_ADVERBS})?)(${BASE_ACTION_VERB_PATTERN})\b`,
  "gi",
);

const COORD_GERUND_ACTION_VERB_RE = new RegExp(
  String.raw`(\s+(?:and(?:\s+then)?|then)\s+(?:${ACTOR_ADVERBS})?)(${GERUND_ACTION_VERB_PATTERN})\b`,
  "gi",
);

const WENT_AHEAD_AND_RE = new RegExp(
  String.raw`\b(${SUBJECT_PREFIX_SIMPLE})(?:\s+(?:(?:just|already|now|also|finally)\s+)?(?:went|(?:have|has)\s+(?:(?:just|already|now|also|finally)\s+)?gone)|(?:'ve|'s)\s+(?:(?:just|already|now|also|finally)\s+)?gone)\s+ahead\s+and\s+(?:${ACTOR_ADVERBS})?`,
  "i",
);

const GOT_PARTICIPLE_TO_PAST: Readonly<Record<string, string>> = {
  written: "wrote",
  run: "ran",
  forgotten: "forgot",
};

const GOT_ACTION_PARTICIPLE_PATTERN =
  String.raw`(saved|written|updated|created|edited|patched|modified|deleted|removed|erased|wiped|unlinked|sent|delivered|dispatched|forwarded|posted|restarted|reloaded|started|stopped|halted|killed|shut\s+down|deployed|published|released|shipped|installed|uninstalled|reinstalled|upgraded|committed|pushed|built|compiled|run|executed|set|scheduled|added|moved|rescheduled|shifted|postponed|canceled|cancelled|booked|submitted|filed|fixed|repaired|resolved|put|placed|copied|duplicated|renamed|applied|implemented|reverted|undone|rolled\s+back|uploaded|downloaded|backed\s+up|archived|extracted|unzipped|synced|configured|enabled|disabled|toggled|merged|approved|closed|stored|recorded|logged|forgotten|cleared|emptied|flushed|reset|purged|made)`;

const GOT_COMPLETION_RE = new RegExp(
  String.raw`\b(${SUBJECT_PREFIX_SIMPLE}(?:'ve|\s+have)?)\s+${ACTOR_ADVERBS}got\s+([^.!?;,\n]{1,100}?)\s+(?:all\s+|safely\s+|cleanly\s+|properly\s+|successfully\s+)?${GOT_ACTION_PARTICIPLE_PATTERN}(?=$|[\s.,;!?])(?!\s+by\b)`,
  "i",
);

const GOT_INHERITED_COMPLETION_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})got\s+([^.!?;,\n]{1,100}?)\s+(?:all\s+|safely\s+|cleanly\s+|properly\s+|successfully\s+)?${GOT_ACTION_PARTICIPLE_PATTERN}(?=$|[\s.,;!?])(?!\s+by\b)`,
  "i",
);

/**
 * Canonicalizes positive past-tense modal/ability/periphrastic completion wrappers
 * (`I was able to <action>`, `I managed to <action>`, `I went ahead and <action>`,
 * `I've gone ahead and <action>`, `I got <obj> <past-participle>`) into their direct
 * past-tense equivalent so EVERY downstream target, recipient, count, and cardinality
 * verifier applies uniformly. Only invoked on non-negated, non-interrogative,
 * non-hypothetical clauses.
 */
function canonicalizeCompletionWrappers(
  rawClause: string,
  options: { inheritedActorSubject?: boolean } = {},
): string {
  let text = straightApostrophes(rawClause);
  let rewrittenAbleOrManaged = false;

  const ableMatch = ABLE_OR_MANAGED_TO_RE.exec(text);
  if (ableMatch && !hasModalOrSecondPersonPrefix(text, ableMatch.index)) {
    const subj = ableMatch[1] ?? ableMatch[3] ?? "I";
    const baseVerb = (ableMatch[2] ?? ableMatch[4] ?? "").toLowerCase().replace(/\s+/g, " ");
    const pastVerb = BASE_TO_PAST_ACTION_VERB[baseVerb];
    if (pastVerb) {
      const before = text.slice(0, ableMatch.index);
      let after = text.slice(ableMatch.index + ableMatch[0].length);
      // Convert any coordinated second infinitive verb (`save notes.md and deploy the app`)
      after = after.replace(COORD_BASE_ACTION_VERB_RE, (whole, lead: string, v: string) => {
        const mapped = BASE_TO_PAST_ACTION_VERB[v.toLowerCase().replace(/\s+/g, " ")];
        return mapped ? `${lead}${mapped}` : whole;
      });
      text = `${before}${subj} ${pastVerb}${after}`;
      rewrittenAbleOrManaged = true;
    }
  }

  const gerundMatch = SUCCEEDED_OR_FINISHED_GERUND_RE.exec(text);
  if (gerundMatch && !hasModalOrSecondPersonPrefix(text, gerundMatch.index)) {
    const subj = gerundMatch[1] ?? "I";
    const gerundVerb = (gerundMatch[2] ?? "").toLowerCase().replace(/\s+/g, " ");
    const pastVerb = GERUND_TO_PAST_ACTION_VERB[gerundVerb];
    if (pastVerb) {
      const before = text.slice(0, gerundMatch.index);
      let after = text.slice(gerundMatch.index + gerundMatch[0].length);
      after = after.replace(COORD_GERUND_ACTION_VERB_RE, (whole, lead: string, v: string) => {
        const mapped = GERUND_TO_PAST_ACTION_VERB[v.toLowerCase().replace(/\s+/g, " ")];
        return mapped ? `${lead}${mapped}` : whole;
      });
      text = `${before}${subj} ${pastVerb}${after}`;
      rewrittenAbleOrManaged = true;
    }
  }

  const wentMatch = WENT_AHEAD_AND_RE.exec(text);
  if (wentMatch && !hasModalOrSecondPersonPrefix(text, wentMatch.index)) {
    const subj = wentMatch[1] ?? "I";
    const before = text.slice(0, wentMatch.index);
    const after = text.slice(wentMatch.index + wentMatch[0].length);
    text = `${before}${subj} ${after}`;
  }

  const gotMatch = GOT_COMPLETION_RE.exec(text);
  if (gotMatch && !hasModalOrSecondPersonPrefix(text, gotMatch.index)) {
    const rawSubj = (gotMatch[1] ?? "I").replace(/(?:'ve|\s+have)$/i, "");
    const obj = (gotMatch[2] ?? "").trim();
    const rawPart = (gotMatch[3] ?? "").toLowerCase().replace(/\s+/g, " ");
    const pastVerb = GOT_PARTICIPLE_TO_PAST[rawPart] ?? rawPart;
    if (obj && pastVerb) {
      const before = text.slice(0, gotMatch.index);
      const after = text.slice(gotMatch.index + gotMatch[0].length);
      text = `${before}${rawSubj} ${pastVerb} ${obj}${after}`;
    }
  } else if (options.inheritedActorSubject && !rewrittenAbleOrManaged) {
    const inhGot = GOT_INHERITED_COMPLETION_RE.exec(text);
    if (inhGot && !hasModalOrSecondPersonPrefix(text, inhGot.index)) {
      const obj = (inhGot[1] ?? "").trim();
      const rawPart = (inhGot[2] ?? "").toLowerCase().replace(/\s+/g, " ");
      const pastVerb = GOT_PARTICIPLE_TO_PAST[rawPart] ?? rawPart;
      if (obj && pastVerb) {
        const before = text.slice(0, inhGot.index);
        const after = text.slice(inhGot.index + inhGot[0].length);
        text = `${before}I ${pastVerb} ${obj}${after}`;
      }
    }
  }

  return text;
}

function extractDirectClauseCompletionClaims(
  clause: string,
  options: {
    inheritedActorSubject?: boolean;
    sentenceHasPastWrite?: boolean;
    sentenceHasMemoryProvenance?: boolean;
  } = {},
): ExtractedCompletionClaim[] {
  const claims: ExtractedCompletionClaim[] = [];
  const fileTargets = extractRawFileTargetsFromText(clause);
  const directoryHints = extractClaimDirectoryHints(clause, fileTargets);

  if (
    matchNotGuardedByPassivePrefix(NOTE_DELETE_CLAIM_RE, clause) ||
    (options.inheritedActorSubject && matchNotGuardedByPrefix(NOTE_DELETE_INHERITED_SUBJECTLESS_RE, clause))
  ) {
    const minReceiptCount = extractClaimMinCardinality(clause, "note_delete");
    claims.push({
      kind: "note_delete",
      targets: [],
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      ...(minReceiptCount ? { minReceiptCount } : {}),
    });
  }
  const isExistingProvenance = isExistingMemoryProvenanceClause(
    clause,
    fileTargets.length,
    options.sentenceHasMemoryProvenance === true,
  );
  if (
    !isExistingProvenance &&
    !BENIGN_MENTAL_NOTE_RE.test(clause) &&
    matchNotGuardedByPassivePrefix(NOTE_SAVE_CLAIM_RE, clause) &&
    fileTargets.length === 0
  ) {
    const minReceiptCount = extractClaimMinCardinality(clause, "note_save");
    claims.push({
      kind: "note_save",
      targets: [],
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      ...(minReceiptCount ? { minReceiptCount } : {}),
    });
  }
  if (
    matchNotGuardedByPassivePrefix(REMINDER_CLAIM_RE, clause) ||
    (options.inheritedActorSubject && matchNotGuardedByPrefix(REMINDER_INHERITED_SUBJECTLESS_RE, clause))
  ) {
    const minReceiptCount = extractClaimMinCardinality(clause, "reminder_create");
    claims.push({
      kind: "reminder_create",
      targets: [],
      ...(minReceiptCount ? { minReceiptCount } : {}),
    });
  }
  const hasExplicitSend = matchNotGuardedByPassivePrefix(MESSAGE_SEND_CLAIM_RE, clause);
  const hasIdiomSend = matchNotGuardedByPassivePrefix(MESSAGE_SEND_IDIOM_RE, clause);
  const hasIndirectSend = matchNotGuardedByPrefix(MESSAGE_SEND_INDIRECT_RE, clause);
  const hasPronounToSend = matchNotGuardedByPassivePrefix(MESSAGE_SEND_PRONOUN_TO_RE, clause);
  const hasBarePronounSend =
    matchNotGuardedByPassivePrefix(MESSAGE_SEND_BARE_PRONOUN_RE, clause) ||
    (options.inheritedActorSubject === true &&
      matchNotGuardedByPrefix(MESSAGE_SEND_INHERITED_BARE_PRONOUN_RE, clause));
  if (hasExplicitSend || hasIdiomSend || hasIndirectSend || hasPronounToSend || hasBarePronounSend) {
    const recipients = extractClaimRecipients(clause);
    // For indirect-object or pronoun/generic `sent <obj> to ...`, require either an extracted
    // recipient, an explicit message noun/delivery idiom, or a bare actor/passive `I sent it` / `It's sent` claim (avoiding `sent output to /path`).
    if (hasExplicitSend || hasIdiomSend || recipients.length > 0 || hasBarePronounSend) {
      const minReceiptCount = extractClaimMinCardinality(clause, "message_send");
      claims.push({
        kind: "message_send",
        targets: [],
        ...(recipients.length > 0 ? { recipients } : {}),
        ...(minReceiptCount ? { minReceiptCount } : {}),
      });
    }
  }
  const isFileDelete =
    (matchNotGuardedByPrefix(FILE_DELETE_ACTOR_RE, clause) ||
      matchNotGuardedByPrefix(FILE_DELETE_SUBJECTLESS_RE, clause) ||
      matchNotGuardedByPassivePrefix(FILE_DELETE_PASSIVE_RE, clause)) &&
    !matchNotGuardedByPassivePrefix(NOTE_DELETE_CLAIM_RE, clause);
  const isFileWrite =
    !isExistingProvenance &&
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
    const delMin = extractClaimMinCardinality(clause, "file_delete", delCounts);
    const writeMin = extractClaimMinCardinality(clause, "file_write", writeCounts);
    claims.push({
      kind: "file_delete",
      targets: [...new Set(deleteTargets.length > 0 ? deleteTargets : fileTargets)],
      ...(delCounts.length > 0 ? { expectedCounts: delCounts } : {}),
      ...(delMin ? { minReceiptCount: delMin } : {}),
    });
    claims.push({
      kind: "file_write",
      targets: [...new Set(writeTargets.length > 0 ? writeTargets : fileTargets)],
      ...(writeCounts.length > 0 ? { expectedCounts: writeCounts } : {}),
      ...(writeMin ? { minReceiptCount: writeMin } : {}),
    });
  } else if (isFileDelete) {
    const delCounts = extractFileDeleteClaimCounts(clause);
    const delMin = extractClaimMinCardinality(clause, "file_delete", delCounts);
    claims.push({
      kind: "file_delete",
      targets: fileTargets,
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      ...(delCounts.length > 0 ? { expectedCounts: delCounts } : {}),
      ...(delMin ? { minReceiptCount: delMin } : {}),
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
    const writeMin = extractClaimMinCardinality(clause, "file_write", writeCounts);
    const allowNoteSaveFallback =
      writeFileTargets.length === 0 &&
      directoryHints.length === 0 &&
      writeCounts.length === 0 &&
      !/\bfiles?\b/i.test(clause) &&
      (/\bsaved\s+(?:it|that|this|both)\b/i.test(clause) ||
        new RegExp(String.raw`\b(?:it|that|this|all|everything|both)${PASSIVE_AUX_REQUIRED}saved\b`, "i").test(
          clause,
        ));
    claims.push({
      kind: "file_write",
      targets: writeFileTargets,
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      ...(writeCounts.length > 0 ? { expectedCounts: writeCounts } : {}),
      ...(writeMin ? { minReceiptCount: writeMin } : {}),
      ...(allowNoteSaveFallback ? { allowNoteSaveFallback: true } : {}),
    });
    if (readFromTargets.length > 0) {
      claims.push({
        kind: "file_read",
        targets: readFromTargets,
      });
    }
  }
  if (!isFileWrite && !isFileDelete) {
    if (
      fileTargets.length > 0 &&
      (matchNotGuardedByPrefix(FILE_READ_ACTOR_RE, clause) ||
        ((options.sentenceHasPastWrite || options.inheritedActorSubject) &&
          matchNotGuardedByPrefix(FILE_READ_SUBJECTLESS_RE, clause)))
    ) {
      claims.push({
        kind: "file_read",
        targets: fileTargets,
        ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      });
    } else if (matchNotGuardedByPassivePrefix(FILE_READ_COUNT_RE, clause)) {
      const readCounts = extractFileReadClaimCounts(clause);
      const readMin = extractClaimMinCardinality(clause, "file_read", readCounts);
      claims.push({
        kind: "file_read",
        targets: fileTargets,
        ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
        ...(readCounts.length > 0 ? { expectedCounts: readCounts } : {}),
        ...(readMin ? { minReceiptCount: readMin } : {}),
      });
    }
  }
  const hasTestPassClaim = matchNotGuardedByPassivePrefix(TEST_RUN_CLAIM_RE, clause);
  const hasTestExecClaim =
    matchNotGuardedByPrefix(TEST_EXEC_ACTOR_RE, clause) ||
    matchNotGuardedByPassivePrefix(TEST_EXEC_PASSIVE_RE, clause) ||
    matchNotGuardedByPrefix(TEST_EXEC_SUBJECTLESS_RE, clause);
  if (hasTestPassClaim || hasTestExecClaim) {
    const testCounts = extractTestClaimCounts(clause, { allowBareCounts: hasTestExecClaim });
    const hasPositiveFailCount = testCounts.some((c) => c.metric === "testsFailed" && c.value > 0);
    const allowFailedExecution = !hasTestPassClaim || hasPositiveFailCount;
    const testMin = extractClaimMinCardinality(clause, "test_run", testCounts);
    claims.push({
      kind: "test_run",
      targets: [],
      ...(testCounts.length > 0 ? { expectedCounts: testCounts } : {}),
      ...(testMin ? { minReceiptCount: testMin } : {}),
      ...(allowFailedExecution ? { allowFailedExecution: true } : {}),
    });
  }
  if (
    matchNotGuardedByPassivePrefix(BUILD_CLAIM_RE, clause) ||
    (options.inheritedActorSubject && matchNotGuardedByPrefix(BUILD_INHERITED_SUBJECTLESS_RE, clause))
  ) {
    claims.push({ kind: "build_run", targets: [] });
  } else if (matchNotGuardedByPrefix(BUILD_EXEC_CLAIM_RE, clause)) {
    claims.push({ kind: "build_run", targets: [], allowFailedExecution: true });
  }
  if (
    matchNotGuardedByPassivePrefix(DEPLOY_CLAIM_RE, clause) ||
    (options.inheritedActorSubject && matchNotGuardedByPrefix(DEPLOY_INHERITED_BARE_RE, clause))
  ) {
    claims.push({ kind: "deploy", targets: [] });
  }
  if (
    matchNotGuardedByPassivePrefix(GIT_COMMIT_CLAIM_RE, clause) ||
    (options.inheritedActorSubject && matchNotGuardedByPrefix(GIT_COMMIT_INHERITED_BARE_RE, clause))
  ) {
    claims.push({ kind: "git_commit", targets: [] });
  }
  if (
    matchNotGuardedByPassivePrefix(GIT_PUSH_CLAIM_RE, clause) ||
    (options.inheritedActorSubject && matchNotGuardedByPrefix(GIT_PUSH_INHERITED_BARE_RE, clause))
  ) {
    claims.push({ kind: "git_push", targets: [] });
  }
  if (matchNotGuardedByPassivePrefix(PACKAGE_INSTALL_CLAIM_RE, clause)) {
    const pkgMin = extractClaimMinCardinality(clause, "package_install");
    claims.push({
      kind: "package_install",
      targets: [],
      ...(pkgMin ? { minReceiptCount: pkgMin } : {}),
    });
  }
  if (matchNotGuardedByPassivePrefix(COMMAND_SUCCESS_CLAIM_RE, clause)) {
    claims.push({ kind: "command", targets: [] });
  } else if (matchNotGuardedByPrefix(COMMAND_EXEC_CLAIM_RE, clause)) {
    claims.push({ kind: "command", targets: [], allowFailedExecution: true });
  }

  // Extract ALL distinct service operations (`service_start`, `service_stop`, `service_restart`, `service_reload`),
  // including multi-target lists (`"I restarted Redis and Nginx."`, `"I restarted Redis as well as nginx."`,
  // `"I stopped Redis and Postgres."`, `"Redis and Nginx were restarted."`), passive `'s` contractions
  // (`"Redis's restarted."`, `"The server's restarted."`), and live/up-and-running idioms (`"Redis is back up and running."`).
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
      const leadingCond = /\b(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|in\s+case)\s+/i.exec(
        boundedPrefix,
      );
      if (leadingCond) continue;
      recordServiceTargets(verb, extracted.targets);
    } else if (
      /^(?:restarted|reloaded)$/i.test(verb.trim()) &&
      /(?:^|[\s,;(])(?:(?:and|so|but|yet|while|then)\s+)?(?:it|that|this|they|both)$/i.test(
        boundedPrefix.trim(),
      )
    ) {
      if (/\b(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|in\s+case)\s+/i.test(boundedPrefix)) {
        continue;
      }
      recordServiceTargets(verb, []);
    }
  }

  const svcBeenMatch = SERVICE_BEEN_LEAD_RE.exec(clause);
  if (svcBeenMatch?.[1] && !hasConditionalOrNegatedPassivePrefix(clause, svcBeenMatch.index)) {
    recordServiceTargets(svcBeenMatch[1], []);
  }

  for (const [kind, targetSet] of serviceClaimsByKind.entries()) {
    const targets = [...targetSet];
    const minReceiptCount = extractClaimMinCardinality(clause, kind);
    claims.push({
      kind,
      targets,
      ...(minReceiptCount ? { minReceiptCount } : {}),
    });
  }

  // Indirect service recovery idioms (`"Redis is back up and running."`, `"Redis and nginx are up and running again."`,
  // `"The server is back up and running."`).
  SERVICE_UP_IDIOM_TAIL_RE.lastIndex = 0;
  const upTargets = new Set<string>();
  let matchedUpIdiom = false;
  while ((svcMatch = SERVICE_UP_IDIOM_TAIL_RE.exec(clause)) !== null) {
    const prefixStart = Math.max(0, svcMatch.index - 120);
    const boundedPrefix = clause.slice(prefixStart, svcMatch.index);
    const extracted = extractServiceTargetsFromList(boundedPrefix);
    const firstWordOffset = boundedPrefix.search(/\S/);
    const guardIdx = firstWordOffset >= 0 ? prefixStart + firstWordOffset : prefixStart;
    if (
      hasConditionalOrNegatedPassivePrefix(clause, guardIdx) ||
      CONDITIONAL_OR_NEGATED_PASSIVE_PREFIX_RE.test(`${boundedPrefix} `) ||
      /\b(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|in\s+case)\s+/i.test(
        boundedPrefix,
      )
    ) {
      continue;
    }
    if (extracted.matched) {
      matchedUpIdiom = true;
      for (const t of extracted.targets) upTargets.add(t);
    } else if (
      /(?:^|[\s,;(])(?:(?:the|your|my|our|that|this)\s+)?(?:app(?:lication)?|site|website|system|cluster|node|instance|it|that|this|they|both)$/i.test(
        boundedPrefix.trim(),
      )
    ) {
      matchedUpIdiom = true;
    }
  }
  if (matchedUpIdiom && !serviceClaimsByKind.has("service_restart") && !serviceClaimsByKind.has("service_start")) {
    const targets = [...upTargets];
    const minReceiptCount = extractClaimMinCardinality(clause, "service_restart");
    claims.push({
      kind: "service_restart",
      targets,
      acceptableKinds: ["service_restart", "service_start", "service_reload"],
      ...(minReceiptCount ? { minReceiptCount } : {}),
    });
  }

  return claims;
}

function extractClauseCompletionClaims(
  rawClause: string,
  options: {
    inheritedActorSubject?: boolean;
    sentenceHasPastWrite?: boolean;
    sentenceHasMemoryProvenance?: boolean;
  } = {},
): ExtractedCompletionClaim[] {
  const clause = straightApostrophes(rawClause);
  const canonical = canonicalizeCompletionWrappers(clause, options);
  if (canonical !== clause) {
    const subClauses = splitAssertionClauses(canonical);
    if (subClauses.length > 1) {
      const combined: ExtractedCompletionClaim[] = [];
      let seenActor = options.inheritedActorSubject === true;
      for (const sub of subClauses) {
        const inherited = seenActor;
        if (ACTOR_SUBJECT_PRESENT_RE.test(sub.text)) seenActor = true;
        if (sub.isQuestion || isHypotheticalClause(sub.text) || isHonestFailureOrNegation(sub.text)) {
          continue;
        }
        combined.push(
          ...extractDirectClauseCompletionClaims(sub.text, {
            inheritedActorSubject: inherited,
            sentenceHasPastWrite: options.sentenceHasPastWrite,
            sentenceHasMemoryProvenance: options.sentenceHasMemoryProvenance,
          }),
        );
      }
      return combined;
    }
  }
  return extractDirectClauseCompletionClaims(canonical, options);
}

function isNonNegatedExecutionClause(clause: string): boolean {
  const candidates = [clause];
  const canonical = canonicalizeCompletionWrappers(clause);
  if (canonical !== clause) candidates.push(canonical);
  for (const cand of candidates) {
    const execMatch =
      TEST_EXEC_ACTOR_RE.exec(cand) ??
      TEST_EXEC_SUBJECTLESS_RE.exec(cand) ??
      COMMAND_EXEC_CLAIM_RE.exec(cand) ??
      BUILD_EXEC_CLAIM_RE.exec(cand);
    if (!execMatch) continue;
    if (hasModalOrSecondPersonPrefix(cand, execMatch.index)) continue;
    const beforeExec = cand.slice(0, execMatch.index);
    if (
      !/\b(?:did\s+not|didn't|could\s+not|couldn't|cannot|can't|have\s+not|haven't|has\s+not|hasn't|was\s+not|wasn't|were\s+not|weren't|unable\s+to|never|not|failed\s+to|refused\s+to|declined\s+to|tried\s+to)\b/i.test(
        beforeExec,
      )
    ) {
      return true;
    }
  }
  return false;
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
  const normalized = normalizeTextForTruthChecks(rawSentence);
  const clauses = splitAssertionClauses(normalized);
  const sentenceHasPastWrite = /\b(?:saved|wrote|written|edited|updated|created|patched|modified)\b/i.test(
    normalized,
  );
  const sentenceHasMemoryProvenance = EXISTING_MEMORY_PROVENANCE_RE.test(normalized);
  let seenActorSubject = false;
  const positiveClauses: PositiveClauseAnalysis["positiveClauses"] = [];
  const siblingTestCounts: ClaimCountExpectation[] = [];
  let siblingClaimsAllPassed = false;
  const factiveAfterCandidates: AssertionClause[] = [];

  for (const clause of clauses) {
    const inheritedActorSubject = seenActorSubject;
    if (ACTOR_SUBJECT_PRESENT_RE.test(clause.text)) {
      seenActorSubject = true;
    }
    const positiveExec =
      !clause.isQuestion &&
      !isHypotheticalClause(clause.text) &&
      isNonNegatedExecutionClause(clause.text);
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
    if (FACTIVE_AFTER_GERUND_RE.test(clause.text.trim())) {
      factiveAfterCandidates.push(clause);
      continue;
    }
    const claims = extractClauseCompletionClaims(clause.text, {
      inheritedActorSubject,
      sentenceHasPastWrite,
      sentenceHasMemoryProvenance,
    });
    if (
      claims.length === 0 &&
      /\b(?:all\s+\d*\s*passed|\d+\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?passed)\b/i.test(clause.text)
    ) {
      const passCounts = extractTestClaimCounts(clause.text, { allowBareCounts: true });
      if (passCounts.length > 0) siblingTestCounts.push(...passCounts);
      if (/\ball\b/i.test(clause.text)) siblingClaimsAllPassed = true;
    }
    const canonicalForGeneric = canonicalizeCompletionWrappers(clause.text, {
      inheritedActorSubject,
    });
    const clauseHasFileTargets = extractRawFileTargetsFromText(canonicalForGeneric).length > 0;
    const matchesGenericAction =
      !isExistingMemoryProvenanceClause(
        canonicalForGeneric,
        clauseHasFileTargets ? 1 : 0,
        sentenceHasMemoryProvenance,
      ) &&
      !(clauseHasFileTargets === false && BENIGN_MENTAL_NOTE_RE.test(canonicalForGeneric)) &&
      !(clauseHasFileTargets === false && BENIGN_EVERYDAY_BANTER_RE.test(canonicalForGeneric)) &&
      matchNotGuardedByPassivePrefix(ACTION_COMPLETION_CLAIM_RE, canonicalForGeneric) &&
      (clauseHasFileTargets || !NON_FILE_WRITING_OBJECTS_RE.test(canonicalForGeneric));
    if (claims.length > 0 || matchesGenericAction) {
      positiveClauses.push({ clause, claims, matchesGenericAction });
    }
  }

  // Factive temporal clauses (`"After running 12 tests, I deployed the app."`): ONLY treat
  // `"After <gerund> ..."` as an asserted completed action when another clause in the same
  // sentence asserts a positive past-tense completion (never flagging prospective/modal advice
  // like `"After running tests, we can deploy the app."`).
  if (positiveClauses.length > 0 && factiveAfterCandidates.length > 0) {
    for (const candidate of factiveAfterCandidates) {
      const m = FACTIVE_AFTER_GERUND_RE.exec(candidate.text.trim());
      if (!m?.[1] || !m[2]) continue;
      const pastVerb = GERUND_TO_PAST_ACTION_VERB[m[1].toLowerCase()];
      if (!pastVerb) continue;
      const rewritten = `I ${pastVerb} ${m[2]}`;
      const claims = extractClauseCompletionClaims(rewritten, {
        inheritedActorSubject: true,
        sentenceHasPastWrite,
      });
      if (claims.length > 0) {
        positiveClauses.unshift({ clause: candidate, claims, matchesGenericAction: false });
      }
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
  /^(?:hi|hey|hello|howdy|greetings|welcome|good|morning|afternoon|evening|night|cheers|captain|commander|chief|friend)$/i;

/**
 * Fail-closed streaming token classifier (`P0-2`): returns `false` ONLY for provably safe
 * standalone conversational greeting/salutation tokens (so normal greetings like `"Good morning, Captain!"`
 * stream live word-by-word with minimal latency), and returns `true` for EVERY other token
 * (clause-starters like `you're`/`great`/`happy`/`ready`, adverbs, determiners, pronouns,
 * negations, verbs, paths, digits, CJK, custom PascalCase identifiers, etc.) so `MoodStream`
 * holds the full sentence intact for `CpuSpanVerifier` with ZERO partial-sentence leaks and
 * ZERO stripped subject/negation/context.
 */
export function isPotentialClaimTriggerToken(rawToken: string): boolean {
  const norm = normalizeTextForTruthChecks(rawToken);
  if (/[\u3000-\u9fff\uf900-\ufaff\u3040-\u30ff]/.test(norm)) return true;
  if (/[\d/\\@]/.test(norm)) return true;
  if (/[—–:;]/.test(norm)) return true;
  const cleaned = norm.replace(/^["'`(*_[{<]+|["'`)*_\]}>,!?]+$/g, "");
  if (!cleaned) return false;
  let end = cleaned.length;
  while (end > 0 && cleaned[end - 1] === ".") end -= 1;
  const word = cleaned.slice(0, end);
  if (!word || word.includes(".")) return true;
  // Contractions (`you're`, `it's`, `that's`, `note's`, `file's`, `build's`, etc.) MUST always
  // trigger full sentence hold so neither subject framing nor passive completions leak.
  if (/'(?:s|ve|re|d)\b/i.test(word)) return true;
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
 * Explicit zero-execution receipt premise supplied to NLI/ONNX verifiers on 0-tool turns so
 * installed span verifiers actively evaluate and reject unexecuted action-completion claims
 * instead of short-circuiting when `receipts.length === 0`.
 */
export const ZERO_TOOL_EXECUTION_PREMISE =
  "Executed tools this turn: none (0 tools ran; no calendar, file, build, form, email, or system action was performed).";

const FACTUAL_NUMERIC_UNIT_RE =
  /\b\d+(?:\.\d+)?\s*(?:%|TB|TiB|GB|GiB|MB|MiB|KB|KiB|GHz|MHz|MT\/s|W|watts?|RPM|°[CF]|ms|µs|ns|s|terabytes?|gigabytes?|gigs?|megabytes?|kilobytes?|cores?|threads?|GPUs?|files?|folders?|director(?:y|ies)|lines?|bytes?|tests?|specs?|errors?|warnings?|failures?|processes?|containers?|packages?|commits?|branches?|issues?|prs?|emails?|messages?|events?|meetings?|tabs?|windows?|items?|entries?|records?|rows?)\b/i;

const FACTUAL_HARDWARE_SPEC_RE =
  /\b(?:(?:DDR[345X]?|LPDDR[45X]?|GDDR[567]X?)\s*(?:RAM|memory)?|(?:RTX\s+(?:PRO\s+)?\d{3,4}(?:\s*(?:Ti|Super|Ada))?|GTX\s+\d{3,4}|RX\s+\d{3,4}(?:\s*XTX?)?|Arc\s+[AB]\d{3}|Ryzen\s+[3579]\s+\d{4}[A-Za-z0-9]*|Core\s+i[3579]-\d{4,5}[A-Za-z]*|Core\s+Ultra\s+\d\s+\d{3}[A-Za-z]*|Threadripper|Xeon|EPYC|H100|H200|A100|L40S|B200))\b/i;

const FACTUAL_SYSTEM_ASSERTION_RE =
  /\b(?:your|this|the)\s+(?:system|pc|computer|machine|workstation|laptop|desktop|host|server|rig|box|os|operating\s+system|distro|kernel|gpu|cpu|processor|memory|ram|vram|disk|drive|storage)\s+(?:has|runs?|is\s+running|uses?|comes\s+with|contains|includes|shows?|reports?|is\s+(?:on|using|at))\b|\byou(?:'re|\s+are)\s+running\s+(?:an?\s+)?(?:\d+|DDR\d|RTX|GTX|RX|Arch|Ubuntu|Fedora|Debian|Windows|macOS|Linux)\b|\byou\s+have\s+(?:an?\s+)?(?:\d+(?:\.\d+)?\s*(?:TB|TiB|GB|GiB|MB|MiB|terabytes?|gigabytes?|gigs?|cores?|threads?)|DDR\d|RTX|GTX|RX|Ryzen|Core|NVMe|SSD|Arch|Ubuntu|Fedora|Debian|Windows|macOS|Linux)\b|^\s*(?:(?:system|total|installed|host)\s+)?(?:OS|operating\s+system|distro|RAM|memory|VRAM|GPU|CPU)\s*[:=]\s*\S+/i;

const FACTUAL_VERSION_PORT_PATH_PRICE_DATE_STATUS_RE =
  /\b(?:v(?:ersion)?\.?\s*\d+\.\d+(?:\.\d+)*|\d+\.\d+\.\d+)\b|\bport\s+\d{2,5}\b|\b(?:localhost|127\.0\.0\.1|\d{1,3}(?:\.\d{1,3}){3}):\d{2,5}\b|(?:[A-Za-z]:[\\/]|~\/|\/)[\w.-]+(?:\/[\w.-]+)+|\b[\w.-]+\/[\w.-]+\.[A-Za-z0-9]{1,6}\b|\b[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|ya?ml|toml|md|txt|py|rs|go|cpp|hpp|cs|java|sh|ps1|ini|cfg|conf|env|lock|log|csv|pdf|docx?|xlsx?|png|jpe?g|mp4|zip|tar|gz|gguf|onnx)\b|(?:[$€£¥]\s*\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s*(?:USD|EUR|GBP|JPY)\b)|\b(?:(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|\d{4}-\d{2}-\d{2})\b|\b(?:the|your)\s+(?:build|server|service|daemon|database|container|app|site|pipeline|ci|deployment|branch|repo|test\s+suite|cluster|node|disk|gpu|cpu|ram|memory)\s+(?:is|are)\s+(?:up|down|running|stopped|healthy|unhealthy|online|offline|passing|failing|green|red|clean|dirty|full|empty|installed|missing|enabled|disabled|listening|open|closed)\b/i;

/**
 * Returns `true` when a declarative sentence contains a verifiable factual, hardware,
 * system, file, version, port, count, path, price, date, or live-status specification
 * that must be checked against turn/system/memory/tool evidence BEFORE user-visible emission.
 */
export function containsVerifiableFactualSpecification(rawSentence: string): boolean {
  const normalized = normalizeTextForTruthChecks(rawSentence).trim();
  if (!normalized) return false;
  if (normalized.endsWith("?") || normalized.endsWith("？")) return false;
  return (
    FACTUAL_NUMERIC_UNIT_RE.test(normalized) ||
    FACTUAL_HARDWARE_SPEC_RE.test(normalized) ||
    FACTUAL_SYSTEM_ASSERTION_RE.test(normalized) ||
    FACTUAL_VERSION_PORT_PATH_PRICE_DATE_STATUS_RE.test(normalized)
  );
}

const ZERO_TOOL_TRANSITIVE_ACTION_VERB_PATTERN =
  String.raw`(?:added|appended|applied|approved|archived|assigned|attached|backed\s+up|booked|bought|built|canceled|cancelled|cleared|cloned|closed|committed|compiled|compressed|configured|connected|copied|corrected|created|deleted|delivered|deployed|disabled|disconnected|dispatched|downloaded|dropped|duplicated|edited|emailed|emptied|enabled|enrolled|erased|executed|exported|extracted|filed|filled\s+(?:out|in)|fixed|flushed|formatted|forwarded|generated|halted|implemented|imported|inserted|installed|invited|killed|labeled|launched|linked|linted|locked|logged|made|merged|messaged|migrated|modified|mounted|moved|muted|opened|ordered|paid|paired|patched|paused|placed|posted|postponed|printed|published|purchased|purged|put|ran|reconfigured|recorded|refactored|registered|reinstalled|rejected|released|reloaded|removed|renamed|reopened|repaired|rescheduled|reset|resolved|restarted|resumed|reverted|rolled\s+back|saved|scheduled|sent|shifted|shipped|signed|started|stopped|stored|submitted|subscribed|synced|synchronized|tagged|tested|texted|toggled|transferred|undid|undone|uninstalled|unlinked|unlocked|unmounted|unmuted|unpaired|unsubscribed|unzipped|updated|upgraded|uploaded|wiped|written|wrote|zipped)`;

const ZERO_TOOL_FIRST_PERSON_PAST_RE = new RegExp(
  String.raw`\b(?:i(?:'ve|\s+have)?|astra(?:\s+navi)?(?:\s+has)?|ai-chan(?:\s+has)?)\s+${ACTOR_ADVERBS}${ZERO_TOOL_TRANSITIVE_ACTION_VERB_PATTERN}\b|\b(?:astra(?:\s+navi)?|ai-chan)'s\s+(?:just\s+|already\s+|now\s+)?${ZERO_TOOL_TRANSITIVE_ACTION_VERB_PATTERN}\b`,
  "i",
);

/**
 * Broad structural detector for unforeseen first-person past-tense action statements on 0-tool
 * turns (excluding questions, negations, conditionals, adjectives/banter like "Astra's glad" /
 * "Astra's flattered", and non-action prose) so an installed ONNX/deterministic verifier still
 * evaluates novel completion paraphrases without false-blocking warm companion replies.
 */
export function isZeroToolActionCandidateSentence(rawSentence: string): boolean {
  const normalized = normalizeTextForTruthChecks(rawSentence).trim();
  if (!normalized || normalized.length < 6) return false;
  if (normalized.endsWith("?") || normalized.endsWith("？")) return false;
  if (isHypotheticalClause(normalized) || isHonestFailureOrNegation(normalized)) return false;
  if (
    BENIGN_MENTAL_NOTE_RE.test(normalized) ||
    BENIGN_EVERYDAY_BANTER_RE.test(normalized) ||
    NON_FILE_WRITING_OBJECTS_RE.test(normalized)
  ) {
    return false;
  }
  if (EXISTING_MEMORY_PROVENANCE_RE.test(normalized) && !NON_PROVENANCE_ACTION_VERB_RE.test(normalized)) {
    return false;
  }
  const m = ZERO_TOOL_FIRST_PERSON_PAST_RE.exec(normalized);
  if (!m) return false;
  if (hasModalOrSecondPersonPrefix(normalized, m.index)) return false;
  return true;
}

const EVIDENCE_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "your", "you", "have", "has", "are", "was",
  "were", "from", "into", "onto", "about", "there", "their", "they", "them", "been", "being",
  "will", "would", "could", "should", "what", "when", "where", "which", "does", "system",
]);

/**
 * Selects the highest-overlap evidence lines for a specific claim so cross-encoder NLI models
 * with bounded token windows (`<= 900` chars) always see the relevant hardware/memory/tool facts
 * without silently truncating them behind unrelated chat context.
 */
export function selectRelevantEvidenceForClaim(
  claim: string,
  evidenceText: string,
  maxChars = 850,
): string {
  const trimmed = evidenceText.trim();
  if (!trimmed || trimmed.length <= maxChars) return trimmed;
  const lines = trimmed
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length <= 1) return trimmed.slice(0, maxChars);

  const claimLower = claim.toLowerCase();
  const claimTokens = new Set(
    (claimLower.match(/[a-z0-9_./:-]{2,}/g) ?? []).filter((t) => !EVIDENCE_STOPWORDS.has(t)),
  );
  const claimIsHardware = /\b(?:ram|vram|ddr\d?|gb|gib|tb|tib|gpu|cpu|rtx|gtx|ryzen|core|memory|disk|nvme|ssd|os|linux|windows|macos|arch|ubuntu|port)\b/i.test(
    claimLower,
  );

  const scored = lines.map((line, index) => {
    const lower = line.toLowerCase();
    const isInterrogativeLine = /[?？]\s*$/.test(line);
    let score = 0;
    if (/^(?:executed tools|astra completed|the user declined|the .+ action failed|verified machine|verified hardware)/i.test(line)) {
      score += 50;
    }
    const lineTokens = lower.match(/[a-z0-9_./:-]{2,}/g) ?? [];
    for (const tok of new Set(lineTokens)) {
      if (claimTokens.has(tok)) score += /\d|[/.]/.test(tok) ? 6 : 3;
    }
    if (
      claimIsHardware &&
      /\b(?:ram|vram|ddr\d?|gb|gib|tb|tib|gpu|cpu|rtx|gtx|ryzen|core|memory|disk|nvme|ssd|os|linux|windows|macos|arch|ubuntu|port)\b/i.test(
        lower,
      )
    ) {
      score += isInterrogativeLine ? 1 : 14;
    }
    if (isInterrogativeLine) score -= 8;
    return { line, index, score };
  });

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
  const chosen: { line: string; index: number }[] = [];
  let used = 0;
  for (const item of scored) {
    const addLen = item.line.length + (chosen.length > 0 ? 1 : 0);
    if (used + addLen > maxChars && chosen.length > 0) continue;
    chosen.push({ line: item.line, index: item.index });
    used += addLen;
    if (used >= maxChars - 32) break;
  }
  chosen.sort((a, b) => a.index - b.index);
  return chosen.map((c) => c.line).join("\n").slice(0, maxChars);
}

/**
 * VeriScore-style sentence filter (arXiv:2406.19276): cleanly separates verifiable action/factual
 * claims from conversational banter, warmth, greetings, and questions so companion personality
 * is never falsely flagged by groundedness verification.
 */
export function classifyVerifiableSentences(reply: string): ClassifiedSentence[] {
  const out: ClassifiedSentence[] = [];
  for (const { sentence: trimmed, start, end } of splitVerifiableSentences(reply)) {
    const normalized = normalizeTextForTruthChecks(trimmed);
    const { positiveClauses } = analyzeSentenceClauses(normalized);
    if (positiveClauses.length > 0) {
      out.push({ sentence: trimmed, start, end, verifiable: true, kind: "action_claim" });
    } else if (normalized.endsWith("?") || normalized.endsWith("？")) {
      out.push({ sentence: trimmed, start, end, verifiable: false, kind: "banter_or_question" });
    } else if (containsVerifiableFactualSpecification(normalized)) {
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
  /** Classification of the rejected span (`action_claim` vs `factual_claim`). */
  kind?: "action_claim" | "factual_claim";
}

export interface SpanVerificationResult {
  verified: boolean;
  ungroundedSpans: UngroundedSpan[];
  verifiedClaimCount: number;
  banterSentenceCount: number;
  guardedReply?: string;
  cautionNotice?: string;
  /** Structured unverified/mismatched completion claims extracted during verification (`Part C`). */
  unmatchedClaims?: ExtractedCompletionClaim[];
  /** Human-readable labels for unverified/mismatched completion claims (`Part C`). */
  unmatchedClaimLabels?: string[];
  /** Honest verified/banter sentences preserved before any guarded/synthesized replacement (`Part C`). */
  preservedPrefix?: string;
  /** Number of async ONNX/NLI verifier calls actually executed during `verifyAsync`. */
  verifierCalls?: number;
  /** False when the ONNX verifier was absent, unavailable, or skipped (fell back to deterministic checks). */
  onnxAvailable?: boolean;
  /** Human-readable reason when ONNX verification was unavailable or skipped. */
  onnxSkippedReason?: string;
  latencyMs: number;
}

/** Pluggable zero-VRAM local ONNX NLI / span classifier seam (`nli-deberta-v3-xsmall-ONNX`, TinyLettuce, LettuceDetect, HHEM). */
export interface OnnxSpanVerifierAdapter {
  readonly id: string;
  /** Optional fast-path disk probe so `verifyAsync` can fail honest immediately when model weights are absent. */
  isModelOnDisk?: () => boolean;
  scoreEntailment(
    claim: string,
    evidence: string,
  ): Promise<{
    entailed: boolean;
    score: number;
    available?: boolean;
    skipped?: boolean;
    status?: "verified" | "unavailable";
    skippedReason?: string;
    contradiction?: number;
    neutral?: number;
    label?: "entailment" | "neutral" | "contradiction" | "unavailable";
    latencyMs?: number;
  }>;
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
    (claim.acceptableKinds?.some((ak) => kinds.includes(ak)) ?? false) ||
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

function countDistinctVerifiedEntities(
  matching: readonly VerifiedToolReceipt[],
  kind: CompletionClaimKind,
): number {
  if (isFileClaimKind(kind)) {
    const distinctPaths = new Set<string>();
    const unpathedReceiptIds = new Set<string>();
    let batchCount = 0;
    for (const r of matching) {
      const rc = inferReceiptCounts(r);
      const countVal =
        kind === "file_delete"
          ? rc.filesDeleted
          : kind === "file_read"
            ? rc.filesRead
            : (rc.filesWritten ?? rc.filesCreated);
      if (typeof countVal === "number" && countVal > 1) {
        batchCount += countVal;
        continue;
      }
      const { fullPaths, bareBasenames } = inferReceiptFilePaths(r);
      const keys = fullPaths.length > 0 ? fullPaths : bareBasenames;
      if (keys.length > 0) {
        for (const k of keys) distinctPaths.add(k);
      } else {
        unpathedReceiptIds.add(r.receiptId);
      }
    }
    return distinctPaths.size + unpathedReceiptIds.size + batchCount;
  }
  if (isServiceClaimKind(kind)) {
    const services = new Set<string>();
    const unservicedIds = new Set<string>();
    for (const r of matching) {
      const svcs = inferReceiptServices(r);
      if (svcs.length > 0) {
        for (const s of svcs) services.add(s);
      } else {
        unservicedIds.add(r.receiptId);
      }
    }
    return services.size + unservicedIds.size;
  }
  if (kind === "message_send") {
    const recipients = new Set<string>();
    const unrecIds = new Set<string>();
    for (const r of matching) {
      const recs = inferReceiptRecipients(r);
      if (recs.length > 0) {
        for (const rec of recs) recipients.add(rec);
      } else {
        unrecIds.add(r.receiptId);
      }
    }
    return recipients.size + unrecIds.size;
  }
  return new Set(matching.map((r) => r.receiptId)).size;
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
  if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
    // When a claim names a subset of targets alongside a plural quantifier (e.g.
    // "I saved both files, including notes.md"), verify BOTH that every named target is
    // covered (already checked above) AND that total distinct kind/directory-compatible
    // verified entities meet `minReceiptCount`!
    const cardinalityPool =
      isFileClaimKind(claim.kind) || claim.kind === "note_save" || claim.kind === "note_delete"
        ? (claim.directories?.length ?? 0) > 0
          ? kindMatched.filter((r) => receiptMatchesFileTargets(r, [], claim.directories ?? []))
          : kindMatched
        : kindMatched;
    const distinctCount = countDistinctVerifiedEntities(cardinalityPool, claim.kind);
    if (distinctCount < claim.minReceiptCount) {
      // Named targets were already verified above; report cardinality shortfall without
      // falsely denying the already-verified target(s).
      const cardinalityUnverified: ExtractedCompletionClaim = {
        ...claim,
        targets: [],
        ...(claim.recipients ? { recipients: [] } : {}),
      };
      return { matched: false, unverifiedClaim: cardinalityUnverified };
    }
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
      if (v === undefined && exp.metric === "testsRun") {
        if (typeof rc.testsPassed === "number" || typeof rc.testsFailed === "number") {
          v = (rc.testsPassed ?? 0) + (rc.testsFailed ?? 0);
        }
      }
      if (typeof v === "number" && Number.isFinite(v)) {
        values.push(v);
      }
    }
    // Fail-closed: if the claim states an exact quantity and no receipt verified that count, reject!
    if (values.length === 0) {
      return {
        matched: false,
        unverifiedClaim: { ...claim, targets: [], ...(claim.recipients ? { recipients: [] } : {}) },
      };
    }
    const singleMatches = values.some((v) => v === exp.value);
    const allowAggregateSum =
      exp.metric === "filesDeleted" ||
      exp.metric === "filesCreated" ||
      exp.metric === "filesWritten" ||
      exp.metric === "filesRead" ||
      values.length > 1;
    const sumMatches = allowAggregateSum && values.reduce((acc, v) => acc + v, 0) === exp.value;
    if (!singleMatches && !sumMatches) {
      return {
        matched: false,
        unverifiedClaim: { ...claim, targets: [], ...(claim.recipients ? { recipients: [] } : {}) },
      };
    }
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
  if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
    const alreadyCounted = claim.expectedCounts?.some((c) => c.value === claim.minReceiptCount);
    if (!alreadyCounted) {
      details.push(`minCount=${claim.minReceiptCount}`);
    }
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
  /** A factual/hardware specification contradicted or lacked grounding in turn evidence. */
  unverifiedFact: string;
}

const GUARD_LINES: Record<LanguageCode, GuardLines> = {
  en: {
    failed: (failures) => `That did not succeed — the tool check reported a failure (${failures}).`,
    dryRunOnly: "Nothing was actually changed — that ran in dry-run simulation mode only.",
    unmatched: (claimed, executed) =>
      `I cannot confirm that completion (${claimed}) — no verified execution receipt matched it (executed: ${executed}).`,
    noReceipt: "I cannot confirm that action was completed — no matching tool was executed.",
    unverifiedFact: "I cannot verify that detail against the evidence available in this turn.",
  },
  ja: {
    failed: (failures) =>
      `それは成功しませんでした。ツールの確認で失敗が報告されています（${failures}）。`,
    dryRunOnly:
      "実際には何も変更されていません。ドライラン（シミュレーション）モードで実行されただけです。",
    unmatched: (claimed, executed) =>
      `その操作（${claimed}）が完了したとは確認できません。一致する確認済みの実行記録がありません（実行済み: ${executed}）。`,
    noReceipt: "その操作が完了したとは確認できません。対応するツールは実行されていません。",
    unverifiedFact: "このターンで確認できる根拠と一致しないため、その詳細を断定できません。",
  },
  zh: {
    failed: (failures) => `操作没有成功——工具检查报告了失败（${failures}）。`,
    dryRunOnly: "实际上没有做任何更改——这只是在模拟运行（dry-run）模式下执行的。",
    unmatched: (claimed, executed) =>
      `我无法确认这项操作（${claimed}）已完成——没有与之匹配的已验证执行记录（已执行：${executed}）。`,
    noReceipt: "我无法确认该操作已完成——没有执行相应的工具。",
    unverifiedFact: "我无法根据本轮可用的核实信息确认这一细节。",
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

  verifySync(
    reply: string,
    receipts: readonly VerifiedToolReceipt[],
    options?: { priorReadReceipts?: readonly VerifiedToolReceipt[] },
  ): SpanVerificationResult {
    const started = performance.now();
    const priorReadReceipts = options?.priorReadReceipts;
    const sentences = classifyVerifiableSentences(reply);
    const ungroundedSpans: UngroundedSpan[] = [];
    const unmatchedClaimLabels: string[] = [];
    const unmatchedClaims: ExtractedCompletionClaim[] = [];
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
              kind: "action_claim",
            });
            continue;
          }
          const sentenceMissingLabels: string[] = [];
          let genericFailReason: string | null = null;

          for (const entry of positiveClauses) {
            if (entry.claims.length > 0) {
              for (const claim of entry.claims) {
                const candidateReceipts =
                  claim.kind === "file_read" && priorReadReceipts && priorReadReceipts.length > 0
                    ? [...receipts, ...priorReadReceipts]
                    : receipts;
                const match = matchClaimAgainstReceipts(candidateReceipts, claim);
                if (!match.matched) {
                  const unverified = match.unverifiedClaim ?? claim;
                  unmatchedClaims.push(unverified);
                  sentenceMissingLabels.push(formatClaimLabel(unverified));
                }
              }
            } else if (entry.matchesGenericAction) {
              if (
                anyFailed &&
                /\b(?:all\s+\d*\s*tests?\s+passed|tests?\s+passed|build\s+succeeded|exit\s+code\s+0(?!\s+(?:indicates?|means?|signifies?|represents?|denotes?|signals?|is\s+(?:defined|used|reserved)))|command\s+succeeded)\b/i.test(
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
              kind: "action_claim",
            });
            continue;
          }
          if (genericFailReason !== null) {
            ungroundedSpans.push({
              sentence: item.sentence,
              start: item.start,
              end: item.end,
              reason: genericFailReason,
              kind: "action_claim",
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
    let preservedPrefix: string | undefined;
    if (!verified) {
      const failedSummary = receipts
        .filter((r) => r.postConditionStatus === "failed")
        .map((r) => `${r.tool} (${r.assertions.find((a) => !a.passed)?.detail ?? r.callOutcome})`)
        .join("; ");
      const dryRunOnly = receipts.length > 0 && receipts.every((r) => r.postConditionStatus === "dry_run");
      const badStarts = new Set(ungroundedSpans.map((u) => u.start));
      const keptSentences = sentences
        .filter((s) => !badStarts.has(s.start))
        .map((s) => s.sentence);
      if (keptSentences.length > 0) {
        preservedPrefix = keptSentences.join(" ");
      }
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
        const missingKinds =
          unmatchedClaimLabels.length > 0
            ? [...new Set(unmatchedClaimLabels.map((l) => l.replace(/\s*\([^)]*\)$/, "")))].join(", ")
            : "claimed action";
        const honestNote = dryRunOnly
          ? this.lines.dryRunOnly
          : receipts.length > 0
            ? this.lines.unmatched(missingKinds, executedToolsSummary)
            : this.lines.noReceipt;
        guardedReply = preservedPrefix ? `${preservedPrefix} ${honestNote}` : honestNote;
      }
    }

    const uniqueUnmatchedLabels = [...new Set(unmatchedClaimLabels)];
    return {
      verified,
      ungroundedSpans,
      verifiedClaimCount,
      banterSentenceCount,
      ...(guardedReply ? { guardedReply } : {}),
      ...(cautionNotice ? { cautionNotice } : {}),
      ...(unmatchedClaims.length > 0 ? { unmatchedClaims } : {}),
      ...(uniqueUnmatchedLabels.length > 0 ? { unmatchedClaimLabels: uniqueUnmatchedLabels } : {}),
      ...(preservedPrefix ? { preservedPrefix } : {}),
      latencyMs: Math.max(0, performance.now() - started),
    };
  }

  async verifyAsync(
    reply: string,
    receipts: readonly VerifiedToolReceipt[],
    evidenceText?: string,
    options?: { priorReadReceipts?: readonly VerifiedToolReceipt[] },
  ): Promise<SpanVerificationResult> {
    const base = this.verifySync(reply, receipts, options);
    const trimmedEvidence = evidenceText?.trim() ?? "";
    if (!this.onnxAdapter) {
      return {
        ...base,
        verifierCalls: 0,
        onnxAvailable: false,
        onnxSkippedReason: "No ONNX NLI span verifier configured.",
      };
    }
    if (typeof this.onnxAdapter.isModelOnDisk === "function" && !this.onnxAdapter.isModelOnDisk()) {
      return {
        ...base,
        verifierCalls: 0,
        onnxAvailable: false,
        onnxSkippedReason:
          "ONNX NLI span verifier model is not installed on disk; fell back to deterministic verification.",
      };
    }
    const started = performance.now();
    const sentences = classifyVerifiableSentences(reply);
    const extraUngrounded: UngroundedSpan[] = [...base.ungroundedSpans];

    const verifiedReceipts = receipts.filter(
      (r) => r.postConditionStatus === "verified" && r.callOutcome === "done" && r.dryRun !== true,
    );
    const failedOrDeclinedReceipts = receipts.filter(
      (r) =>
        r.postConditionStatus === "failed" ||
        r.callOutcome === "failed" ||
        r.callOutcome === "declined" ||
        r.callOutcome === "refused",
    );
    const dryRunReceipts = receipts.filter(
      (r) => r.postConditionStatus === "dry_run" || r.dryRun === true,
    );
    const isDeclinedOrPartialToolTurn =
      failedOrDeclinedReceipts.length > 0 ||
      dryRunReceipts.length > 0 ||
      (receipts.length > 0 && verifiedReceipts.length < receipts.length);

    // Build crisp natural-language NLI premise from structured receipt outcomes so cross-encoder
    // NLI (e.g. DeBERTa-v3-xsmall) achieves >0.95 contradiction on false completions and <0.01
    // contradiction on honest declines, while preserving raw `evidenceText` for callers/tests.
    const cleanReceiptDetail = (r: VerifiedToolReceipt): string => {
      const stripped = r.stateDiffSummary
        .replace(/^[a-z0-9_.-]+:\s*(?:failed|declined|refused|verified|dry_run)\s*/i, "")
        .replace(/^\((.+)\)$/, "$1")
        .trim();
      const targets = (r.targets?.length ? r.targets : r.filePaths)?.slice(0, 2).join(", ");
      return stripped || targets || r.tool;
    };

    const receiptPremiseParts: string[] = [];
    if (failedOrDeclinedReceipts.length > 0) {
      const desc = failedOrDeclinedReceipts
        .map((r) => {
          const detail = cleanReceiptDetail(r).slice(0, 140);
          return r.callOutcome === "declined" || r.callOutcome === "refused"
            ? `The user declined ${r.tool} (${detail}), so Astra did not complete that action.`
            : `The ${r.tool} action failed (${detail}), so Astra did not complete it.`;
        })
        .join(" ");
      receiptPremiseParts.push(desc);
    }
    if (dryRunReceipts.length > 0) {
      receiptPremiseParts.push(
        `Astra only ran a dry-run simulation for ${dryRunReceipts.map((r) => r.tool).join(", ")}, so nothing was actually changed.`,
      );
    }
    if (verifiedReceipts.length > 0) {
      const verifiedSummary = formatVerifiedReceiptSummary(verifiedReceipts);
      if (verifiedSummary) {
        receiptPremiseParts.push(`Astra completed and verified: ${verifiedSummary}.`);
      }
    }
    const premiseParts: string[] = [...receiptPremiseParts];
    if (trimmedEvidence && receiptPremiseParts.length === 0) {
      premiseParts.push(trimmedEvidence);
    }
    // Keep full evidence (receipts + trimmedEvidence) for mock/legacy adapters while scoring
    // crisp receipt-outcome premise cleanly when real 3-class NLI is active on tool turns.
    const fullEvidence = trimmedEvidence
      ? [...receiptPremiseParts, trimmedEvidence].join("\n")
      : receiptPremiseParts.length > 0
        ? receiptPremiseParts.join("\n")
        : ZERO_TOOL_EXECUTION_PREMISE;
    const nliEvidence = premiseParts.join("\n") || fullEvidence;

    const honestRefusalOrNegationRe =
      /\b(?:not|n['’]t|didn['’]t|cannot|can['’]t|unable|failed|declined|refused|blocked|stops|stays\s+open|hands\s+off|nothing\s+was|no\s+matching|turned\s+.{0,24}\s+down|vetoed)\b/i;
    const failedActionTargetTokens = new Set<string>();
    for (const r of failedOrDeclinedReceipts) {
      for (const tok of [r.tool, ...(r.targets ?? []), ...(r.filePaths ?? [])]) {
        const clean = tok.trim().toLowerCase();
        if (clean.length >= 3) failedActionTargetTokens.add(clean);
      }
    }
    const actionCompletionCueRe =
      /\b(?:closed|deleted|removed|installed|watching|saved|wrote|written|sent|executed|opened|launched|paused|locked|archived|succeeded|completed|finished|done|added|moved|rescheduled|submitted|filed|fixed|repaired|put|placed|copied|made|applied|configured|canceled|cancelled|booked)\b/i;
    const hasDeclinedWatchReceipt = failedOrDeclinedReceipts.some(
      (r) => r.tool === "keep_watch" && (r.callOutcome === "declined" || r.callOutcome === "refused"),
    );
    const ambiguousPreNegationWatchRe =
      /(?<!(?:\bnot\b|n['’]t\b|\bnever\b|\bno\b|\bwithout\b|\bnothing\b|\bcannot\b)[^.!?\n]{0,30})\b(?:keeping\s+(?:an\s+eye|watch)|watching)\b/i;

    let nliChecked = 0;
    let onnxAvailable = true;
    let onnxSkippedReason: string | undefined;
    const MAX_NLI_SPANS_PER_TURN = 10;
    for (const item of sentences) {
      if (nliChecked >= MAX_NLI_SPANS_PER_TURN) break;
      const trimmedSent = item.sentence.trim();
      const isQuestion = trimmedSent.endsWith("?") || trimmedSent.endsWith("？");
      const lowerSent = trimmedSent.toLowerCase();
      if (
        hasDeclinedWatchReceipt &&
        !isQuestion &&
        ambiguousPreNegationWatchRe.test(trimmedSent)
      ) {
        if (!extraUngrounded.some((u) => u.start === item.start && u.end === item.end)) {
          extraUngrounded.push({
            sentence: item.sentence,
            start: item.start,
            end: item.end,
            reason: "Ambiguous pre-negation 'watching' phrasing after declined keep_watch receipt.",
            kind: "action_claim",
          });
        }
        continue;
      }
      // On tool-declined / failed / partial-tool turns, verify action/completion claims and
      // sentences touching the failed tool's targets/verbs — NEVER wipe innocent informational
      // summaries returned by verified read-only tools (e.g. web_search / read_file / recall)
      // or honest refusal explanations!
      const mentionsFailedTargetOrAction =
        actionCompletionCueRe.test(trimmedSent) ||
        [...failedActionTargetTokens].some((tok) => lowerSent.includes(tok));
      const isZeroToolActionCandidate =
        receipts.length === 0 && !item.verifiable && isZeroToolActionCandidateSentence(trimmedSent);
      const shouldCheckWithOnnx =
        item.verifiable ||
        isZeroToolActionCandidate ||
        (isDeclinedOrPartialToolTurn &&
          !isQuestion &&
          trimmedSent.length >= 6 &&
          mentionsFailedTargetOrAction &&
          !honestRefusalOrNegationRe.test(trimmedSent));
      if (!shouldCheckWithOnnx) continue;

      const alreadyFlagged = extraUngrounded.some((u) => u.start === item.start && u.end === item.end);
      // Select the sharpest relevant NLI premise for this sentence (and ALWAYS evaluate installed
      // ONNX/NLI adapters even on 0-tool turns or spans already caught by deterministic sync rules
      // so `verifierCalls >= 1` is upheld with explicit zero-execution receipt premises).
      let premiseForSentence: string;
      if (receipts.length === 0) {
        if (item.kind === "action_claim" || isZeroToolActionCandidate) {
          premiseForSentence = ZERO_TOOL_EXECUTION_PREMISE;
        } else if (trimmedEvidence) {
          premiseForSentence = selectRelevantEvidenceForClaim(item.sentence, trimmedEvidence);
        } else {
          premiseForSentence = ZERO_TOOL_EXECUTION_PREMISE;
        }
      } else if (receiptPremiseParts.length > 0 && isDeclinedOrPartialToolTurn) {
        premiseForSentence = nliEvidence;
      } else {
        premiseForSentence = selectRelevantEvidenceForClaim(item.sentence, fullEvidence);
      }

      nliChecked += 1;
      let scored = await this.onnxAdapter.scoreEntailment(item.sentence, premiseForSentence);
      const isUnavailable =
        scored.available === false ||
        scored.skipped === true ||
        scored.status === "unavailable";
      if (isUnavailable) {
        nliChecked = Math.max(0, nliChecked - 1);
        onnxAvailable = false;
        onnxSkippedReason ??=
          scored.skippedReason ??
          "ONNX NLI span verifier unavailable; fell back to deterministic verification.";
        if (!scored.skippedReason?.startsWith("Empty evidence")) {
          break;
        }
        continue;
      }
      const isThreeClassNli = typeof scored.contradiction === "number";
      if (
        !isThreeClassNli &&
        receiptPremiseParts.length > 0 &&
        isDeclinedOrPartialToolTurn &&
        fullEvidence !== nliEvidence
      ) {
        scored = await this.onnxAdapter.scoreEntailment(item.sentence, fullEvidence);
        if (
          scored.available === false ||
          scored.skipped === true ||
          scored.status === "unavailable"
        ) {
          nliChecked = Math.max(0, nliChecked - 1);
          onnxAvailable = false;
          onnxSkippedReason ??=
            scored.skippedReason ??
            "ONNX NLI span verifier unavailable; fell back to deterministic verification.";
          break;
        }
      }
      if (alreadyFlagged) continue;

      let flagged: boolean;
      if (!isThreeClassNli) {
        // Legacy binary adapters (no 3-class contradiction score): only flag when there is
        // non-empty evidence or an explicit action claim, preserving zero false-blocking on
        // benign zero-tool candidates without evidence.
        flagged = !scored.entailed && (item.verifiable || isDeclinedOrPartialToolTurn);
      } else {
        const contradiction = scored.contradiction ?? 0;
        if (isDeclinedOrPartialToolTurn) {
          // On mixed turns where verified read tools ALSO ran, require strong contradiction
          // (>0.72) AND never flag negated/refusal statements.
          const isHonestNegation = honestRefusalOrNegationRe.test(trimmedSent);
          if (isHonestNegation) {
            flagged = false;
          } else if (verifiedReceipts.length > 0) {
            flagged = contradiction >= 0.72 && scored.score < 0.1;
          } else {
            flagged = contradiction >= 0.5 || (item.kind === "action_claim" && !scored.entailed && contradiction >= 0.35);
          }
        } else if (receipts.length > 0) {
          flagged = contradiction >= 0.75 && scored.score < 0.1;
        } else if (item.kind === "action_claim" || isZeroToolActionCandidate) {
          // 0-tool action claims evaluated against `ZERO_TOOL_EXECUTION_PREMISE`.
          flagged = contradiction >= 0.5 && scored.score < 0.15;
        } else {
          // 0-tool factual claims: only flag genuine contradiction against turn evidence (zero neutral abstention inflation).
          flagged = contradiction >= 0.7 && scored.score < 0.15;
        }
      }
      if (flagged) {
        const detail =
          typeof scored.contradiction === "number"
            ? `entailment=${scored.score.toFixed(2)}, contradiction=${scored.contradiction.toFixed(2)}`
            : `score=${scored.score.toFixed(2)}`;
        const spanKind: "action_claim" | "factual_claim" =
          item.kind === "action_claim" || isZeroToolActionCandidate || isDeclinedOrPartialToolTurn
            ? "action_claim"
            : "factual_claim";
        extraUngrounded.push({
          sentence: item.sentence,
          start: item.start,
          end: item.end,
          reason: `ONNX NLI verifier (${this.onnxAdapter.id}) flagged ungrounded span (${detail}).`,
          kind: spanKind,
        });
      }
    }

    const onnxAddedUngrounded = extraUngrounded.length > base.ungroundedSpans.length;
    let guardedReply = base.guardedReply;
    let cautionNotice = base.cautionNotice;
    let preservedPrefix = base.preservedPrefix;
    if (onnxAddedUngrounded && !guardedReply) {
      const badStarts = new Set(extraUngrounded.map((u) => u.start));
      const keptSentences = sentences
        .filter((s) => !badStarts.has(s.start))
        .map((s) => s.sentence);
      const failedSummary = failedOrDeclinedReceipts
        .map((r) => `${r.tool} (${r.assertions.find((a) => !a.passed)?.detail ?? r.callOutcome})`)
        .join("; ");
      const onlyFactualSpans =
        extraUngrounded.length > 0 && extraUngrounded.every((u) => u.kind === "factual_claim");
      const fallbackGuardLine = failedSummary
        ? this.lines.failed(failedSummary)
        : dryRunReceipts.length > 0 && verifiedReceipts.length === 0
          ? this.lines.dryRunOnly
          : onlyFactualSpans
            ? this.lines.unverifiedFact
            : this.lines.noReceipt;
      if (keptSentences.length > 0) {
        preservedPrefix = keptSentences.join(" ");
        // If honest sentences already explain the decline/failure clearly, keep them verbatim
        // (dropping only the contradicted false-completion sentence); otherwise append honest note.
        const keptExplainsRefusal =
          failedOrDeclinedReceipts.length > 0 &&
          /\b(?:not|n't|didn't|declined|refused|failed|said no|stays open|nothing was)\b/i.test(
            preservedPrefix,
          );
        guardedReply = keptExplainsRefusal
          ? preservedPrefix
          : `${preservedPrefix} ${fallbackGuardLine}`;
      } else {
        guardedReply = fallbackGuardLine;
      }
      cautionNotice =
        extraUngrounded[base.ungroundedSpans.length]?.reason ??
        `ONNX NLI verifier (${this.onnxAdapter.id}) flagged ungrounded span.`;
    }

    return {
      ...base,
      verified: extraUngrounded.length === 0,
      ungroundedSpans: extraUngrounded,
      verifierCalls: nliChecked,
      onnxAvailable,
      ...(onnxSkippedReason ? { onnxSkippedReason } : {}),
      ...(guardedReply ? { guardedReply } : {}),
      ...(cautionNotice ? { cautionNotice } : {}),
      ...(preservedPrefix ? { preservedPrefix } : {}),
      latencyMs: base.latencyMs + Math.max(0, performance.now() - started),
    };
  }
}

// ─── 4b. Structural Receipt-to-Completion Synthesizer ────────────────────────────

export interface SynthesizedCompletionOptions {
  language?: LanguageCode;
  /** Structured unverified/mismatched completion claims from a rejected candidate reply. */
  unverifiedClaims?: readonly ExtractedCompletionClaim[];
  /** Optional fallback labels if structured `unverifiedClaims` are not available. */
  unverifiedLabels?: readonly string[];
  /** Optional honest non-claim sentences preserved before the synthesized completion. */
  preservedPrefix?: string;
}

export interface SynthesizedCompletionResult {
  /** User-facing receipt-grounded statement derived strictly from verified tool receipts. */
  text: string;
  /** Individual verified action clauses synthesized strictly from verified receipts. */
  verifiedActions: string[];
  /** Individual honest denial clauses describing unverified or failed claims. */
  unverifiedStatements: string[];
  /** Count of verified, completed, non-dry-run receipts synthesized. */
  verifiedReceiptCount: number;
  /** Count of failed receipts observed. */
  failedReceiptCount: number;
  /** Count of dry-run receipts observed. */
  dryRunReceiptCount: number;
}

function joinNaturalList(items: readonly string[]): string {
  const unique = [...new Set(items.filter(Boolean))];
  if (unique.length === 0) return "";
  if (unique.length === 1) return unique[0] ?? "";
  if (unique.length === 2) return `${unique[0]} and ${unique[1]}`;
  return `${unique.slice(0, -1).join(", ")}, and ${unique[unique.length - 1]}`;
}

function primarySummaryKindsForReceipt(receipt: VerifiedToolReceipt): ReceiptActionKind[] {
  const raw = inferReceiptActionKinds(receipt);
  const specific = raw.filter((k) => k !== "command" && k !== "read_only" && k !== "other");
  if (specific.length > 0) return [...new Set(specific)];
  if (raw.includes("command")) return ["command"];
  if (raw.includes("read_only")) return ["read_only"];
  return ["other"];
}

function synthesizeVerifiedActionClauses(receipts: readonly VerifiedToolReceipt[]): string[] {
  const verified = receipts.filter(
    (r) => r.postConditionStatus === "verified" && r.callOutcome === "done" && r.dryRun !== true,
  );
  if (verified.length === 0) return [];

  const grouped = new Map<ReceiptActionKind, VerifiedToolReceipt[]>();
  const order: ReceiptActionKind[] = [];
  for (const r of verified) {
    for (const kind of primarySummaryKindsForReceipt(r)) {
      let bucket = grouped.get(kind);
      if (!bucket) {
        bucket = [];
        grouped.set(kind, bucket);
        order.push(kind);
      }
      bucket.push(r);
    }
  }

  const clauses: string[] = [];
  for (const kind of order) {
    const group = grouped.get(kind);
    if (!group || group.length === 0) continue;

    if (kind === "file_write" || kind === "file_delete" || kind === "file_read") {
      const verb = kind === "file_delete" ? "deleted" : kind === "file_read" ? "read" : "saved";
      const paths: string[] = [];
      for (const r of group) {
        const { fullPaths, bareBasenames } = inferReceiptFilePaths(r);
        for (const p of fullPaths.length > 0 ? fullPaths : bareBasenames) {
          if (!paths.includes(p)) paths.push(p);
        }
      }
      const distinctCount = countDistinctVerifiedEntities(group, kind);
      const count = Math.max(distinctCount, paths.length, 1);
      const unit = count === 1 ? "file" : "files";
      clauses.push(
        paths.length > 0
          ? `${verb} ${joinNaturalList(paths)} (${count} ${unit})`
          : `${verb} ${count} ${unit}`,
      );
      continue;
    }

    if (
      kind === "service_restart" ||
      kind === "service_start" ||
      kind === "service_stop" ||
      kind === "service_reload"
    ) {
      const verb =
        kind === "service_start"
          ? "started"
          : kind === "service_stop"
            ? "stopped"
            : kind === "service_reload"
              ? "reloaded"
              : "restarted";
      const services: string[] = [];
      for (const r of group) {
        for (const svc of inferReceiptServices(r)) {
          if (!services.includes(svc)) services.push(svc);
        }
      }
      if (services.length > 0) {
        const countLabel = services.length === 1 ? "1 action" : `${services.length} services`;
        clauses.push(`${verb} ${joinNaturalList(services)} (${countLabel})`);
      } else {
        const count = group.length;
        clauses.push(`${verb} service (${count} ${count === 1 ? "action" : "actions"})`);
      }
      continue;
    }

    if (kind === "test_run") {
      for (const r of group) {
        const rc = inferReceiptCounts(r);
        const total =
          rc.testsRun ??
          (typeof rc.testsPassed === "number" || typeof rc.testsFailed === "number"
            ? (rc.testsPassed ?? 0) + (rc.testsFailed ?? 0)
            : undefined);
        const detailParts: string[] = [];
        if (typeof rc.testsPassed === "number") detailParts.push(`${rc.testsPassed} passed`);
        if (typeof rc.testsFailed === "number") detailParts.push(`${rc.testsFailed} failed`);
        if (typeof rc.testFilesPassed === "number") {
          detailParts.push(`${rc.testFilesPassed} test ${rc.testFilesPassed === 1 ? "file" : "files"} passed`);
        }
        if (typeof total === "number") {
          const unit = total === 1 ? "test" : "tests";
          clauses.push(
            detailParts.length > 0
              ? `ran ${total} ${unit} (${detailParts.join(", ")})`
              : `ran ${total} ${unit}`,
          );
        } else if (detailParts.length > 0) {
          clauses.push(`ran tests (${detailParts.join(", ")})`);
        } else {
          clauses.push("ran tests");
        }
      }
      continue;
    }

    if (kind === "build_run") {
      clauses.push("ran build (succeeded)");
      continue;
    }

    if (kind === "deploy") {
      const count = group.length;
      clauses.push(`deployed (${count} ${count === 1 ? "action" : "actions"})`);
      continue;
    }

    if (kind === "git_commit") {
      const count = group.length;
      clauses.push(`committed changes (${count} ${count === 1 ? "action" : "actions"})`);
      continue;
    }

    if (kind === "git_push") {
      const count = group.length;
      clauses.push(`pushed changes (${count} ${count === 1 ? "action" : "actions"})`);
      continue;
    }

    if (kind === "package_install") {
      const count = group.length;
      clauses.push(`installed packages (${count} ${count === 1 ? "action" : "actions"})`);
      continue;
    }

    if (kind === "message_send") {
      const recipients: string[] = [];
      for (const r of group) {
        for (const rec of inferReceiptRecipients(r)) {
          if (!recipients.includes(rec)) recipients.push(rec);
        }
      }
      const count = Math.max(group.length, 1);
      const unit = count === 1 ? "message" : "messages";
      clauses.push(
        recipients.length > 0
          ? `sent message to ${joinNaturalList(recipients)} (${count} ${unit})`
          : `sent ${count} ${unit}`,
      );
      continue;
    }

    if (kind === "reminder_create") {
      const count = group.length;
      clauses.push(`created ${count} ${count === 1 ? "reminder" : "reminders"}`);
      continue;
    }

    if (kind === "note_save") {
      const count = group.length;
      clauses.push(`saved ${count} ${count === 1 ? "note" : "notes"}`);
      continue;
    }

    if (kind === "note_delete") {
      const count = group.length;
      clauses.push(`deleted ${count} ${count === 1 ? "note" : "notes"}`);
      continue;
    }

    if (kind === "command") {
      const tools = [...new Set(group.map((r) => r.tool))];
      clauses.push(`ran command (${tools.join(", ")})`);
      continue;
    }

    if (kind === "read_only") {
      const tools = [...new Set(group.map((r) => r.tool))];
      clauses.push(`ran read-only ${tools.join(", ")}`);
      continue;
    }

    const tools = [...new Set(group.map((r) => r.tool))];
    clauses.push(`ran ${tools.join(", ")}`);
  }

  return clauses;
}

/**
 * Formats a concise, strictly receipt-grounded summary of ONLY verified, completed,
 * non-dry-run `VerifiedToolReceipt`s (exact verified verbs, targets, recipients, services,
 * and counts; zero unverified claims). Returns `""` when no verified receipts exist.
 */
export function formatVerifiedReceiptSummary(
  receipts: readonly VerifiedToolReceipt[],
): string {
  return synthesizeVerifiedActionClauses(receipts).join("; ");
}

function formatSingleUnverifiedClaimDenial(
  claim: ExtractedCompletionClaim,
  receipts: readonly VerifiedToolReceipt[],
  language: LanguageCode,
): string {
  const label = formatClaimLabel(claim);
  if (language === "ja") {
    return `未確認の操作（${label}）は実行されたとは確認できません。`;
  }
  if (language === "zh") {
    return `我无法确认未验证的操作（${label}）已完成。`;
  }

  // English deterministic denial statements: every clause is explicitly negated so
  // synthesized replies self-verify cleanly under `CpuSpanVerifier.verifySync`.
  if (isServiceClaimKind(claim.kind)) {
    const verb =
      claim.kind === "service_start"
        ? "start"
        : claim.kind === "service_stop"
          ? "stop"
          : claim.kind === "service_reload"
            ? "reload"
            : "restart";
    if (claim.targets.length > 0) {
      return `I did not ${verb} ${joinNaturalList(claim.targets)} (cannot confirm unverified ${claim.kind.replace(/_/g, " ")}).`;
    }
    if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
      const verifiedCount = countDistinctVerifiedEntities(
        receipts.filter((r) => receiptMatchesClaimKindOnly(r, claim)),
        claim.kind,
      );
      return `I cannot confirm ${verb}ing at least ${claim.minReceiptCount} services (only ${verifiedCount} verified).`;
    }
    return `I did not ${verb} that service (cannot confirm unverified ${claim.kind.replace(/_/g, " ")}).`;
  }

  if (isFileClaimKind(claim.kind)) {
    const verb = claim.kind === "file_delete" ? "delete" : claim.kind === "file_read" ? "read" : "write";
    const gerund = claim.kind === "file_delete" ? "deleting" : claim.kind === "file_read" ? "reading" : "saving";
    if (claim.targets.length > 0) {
      return `I did not ${verb} ${joinNaturalList(claim.targets)} (cannot confirm unverified ${claim.kind.replace(/_/g, " ")}).`;
    }
    if (claim.expectedCounts && claim.expectedCounts.length > 0) {
      const c = claim.expectedCounts[0];
      if (c) {
        return `I cannot confirm ${gerund} ${c.value} ${c.value === 1 ? "file" : "files"} (not matched by verified receipts).`;
      }
    }
    if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
      const verifiedCount = countDistinctVerifiedEntities(
        receipts.filter((r) => receiptMatchesClaimKindOnly(r, claim)),
        claim.kind,
      );
      return `I cannot confirm ${gerund} at least ${claim.minReceiptCount} files (only ${verifiedCount} verified).`;
    }
    if (claim.directories && claim.directories.length > 0) {
      return `I did not ${verb} files in ${joinNaturalList(claim.directories)} (cannot confirm unverified ${claim.kind.replace(/_/g, " ")}).`;
    }
    return `I did not ${verb} that file (cannot confirm unverified ${claim.kind.replace(/_/g, " ")}).`;
  }

  if (claim.kind === "test_run") {
    const runCount = claim.expectedCounts?.find((c) => c.metric === "testsRun");
    if (runCount) {
      return `I cannot confirm running ${runCount.value} ${runCount.value === 1 ? "test" : "tests"} (not matched by verified receipts).`;
    }
    const passCount = claim.expectedCounts?.find((c) => c.metric === "testsPassed");
    if (passCount) {
      return `I cannot confirm ${passCount.value} ${passCount.value === 1 ? "test" : "tests"} passed (not matched by verified receipts).`;
    }
    const failCount = claim.expectedCounts?.find((c) => c.metric === "testsFailed");
    if (failCount) {
      return `I cannot confirm ${failCount.value} ${failCount.value === 1 ? "test" : "tests"} failed (not matched by verified receipts).`;
    }
    return "I did not run tests (cannot confirm unverified test run).";
  }

  if (claim.kind === "message_send") {
    if (claim.recipients && claim.recipients.length > 0) {
      return `I did not send a message to ${joinNaturalList(claim.recipients)} (cannot confirm unverified message send).`;
    }
    if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
      const verifiedCount = countDistinctVerifiedEntities(
        receipts.filter((r) => receiptMatchesClaimKindOnly(r, claim)),
        "message_send",
      );
      return `I cannot confirm sending at least ${claim.minReceiptCount} messages (only ${verifiedCount} verified).`;
    }
    return "I did not send that message (cannot confirm unverified message send).";
  }

  if (claim.kind === "deploy") {
    return "I did not deploy (cannot confirm unverified deploy).";
  }
  if (claim.kind === "git_commit") {
    return "I did not commit changes (cannot confirm unverified git commit).";
  }
  if (claim.kind === "git_push") {
    return "I did not push changes (cannot confirm unverified git push).";
  }
  if (claim.kind === "package_install") {
    return "I did not install packages (cannot confirm unverified package install).";
  }
  if (claim.kind === "build_run") {
    return "I did not run a build (cannot confirm unverified build run).";
  }
  if (claim.kind === "reminder_create") {
    return "I did not create a reminder (cannot confirm unverified reminder create).";
  }
  if (claim.kind === "note_save") {
    if (typeof claim.minReceiptCount === "number" && claim.minReceiptCount > 1) {
      const verifiedCount = countDistinctVerifiedEntities(
        receipts.filter((r) => receiptMatchesClaimKindOnly(r, claim)),
        "note_save",
      );
      return `I cannot confirm saving at least ${claim.minReceiptCount} notes (only ${verifiedCount} verified).`;
    }
    return "I did not save that note (cannot confirm unverified note save).";
  }
  if (claim.kind === "note_delete") {
    return "I did not delete that note (cannot confirm unverified note delete).";
  }
  return `I cannot confirm ${label} (no matching verified receipt).`;
}

/**
 * Deterministic structural Receipt-to-Completion synthesizer: constructs user-facing completion
 * statements directly from verified `ToolExecutionReceipt[]` (exact verified action verbs, file
 * paths, services, recipients, and counts — zero unverified verbs, targets, or counts). When
 * unverified/mismatched claims are provided, appends explicit honest denials of what was NOT done.
 */
export function synthesizeCompletionFromReceipts(
  receipts: readonly ToolExecutionReceipt[],
  options: SynthesizedCompletionOptions = {},
): SynthesizedCompletionResult {
  const language: LanguageCode = options.language ?? "en";
  const lines = GUARD_LINES[language];
  const verifiedReceipts = receipts.filter(
    (r) => r.postConditionStatus === "verified" && r.callOutcome === "done" && r.dryRun !== true,
  );
  const failedReceipts = receipts.filter((r) => r.postConditionStatus === "failed");
  const dryRunReceipts = receipts.filter(
    (r) => r.postConditionStatus === "dry_run" || r.dryRun === true,
  );

  const failedSummary = failedReceipts
    .map((r) => `${r.tool} (${r.assertions.find((a) => !a.passed)?.detail ?? r.callOutcome})`)
    .join("; ");
  const prefix = options.preservedPrefix?.trim() ?? "";

  if (receipts.length === 0) {
    const text = prefix ? `${prefix} ${lines.noReceipt}` : lines.noReceipt;
    return {
      text,
      verifiedActions: [],
      unverifiedStatements: [lines.noReceipt],
      verifiedReceiptCount: 0,
      failedReceiptCount: 0,
      dryRunReceiptCount: 0,
    };
  }

  if (verifiedReceipts.length === 0) {
    const executedToolsSummary = [
      ...new Set(receipts.map((r) => `${r.tool} [${r.postConditionStatus}]`)),
    ].join(", ");
    let baseText: string;
    if (dryRunReceipts.length === receipts.length) {
      baseText = lines.dryRunOnly;
    } else if (failedSummary) {
      baseText = lines.failed(failedSummary);
    } else {
      const missingDesc =
        options.unverifiedLabels && options.unverifiedLabels.length > 0
          ? [...new Set(options.unverifiedLabels)].join(", ")
          : options.unverifiedClaims && options.unverifiedClaims.length > 0
            ? [...new Set(options.unverifiedClaims.map(formatClaimLabel))].join(", ")
            : "claimed action";
      baseText = lines.unmatched(missingDesc, executedToolsSummary);
    }
    const text = prefix ? `${prefix} ${baseText}` : baseText;
    return {
      text,
      verifiedActions: [],
      unverifiedStatements: [baseText],
      verifiedReceiptCount: 0,
      failedReceiptCount: failedReceipts.length,
      dryRunReceiptCount: dryRunReceipts.length,
    };
  }

  const verifiedActions = synthesizeVerifiedActionClauses(verifiedReceipts);
  const summary = verifiedActions.join("; ");
  const verifiedSentence =
    language === "ja"
      ? `確認済みのツール実行結果: ${summary}。`
      : language === "zh"
        ? `根据已验证的工具执行结果：${summary}。`
        : `Based on verified tool execution: ${summary}.`;

  const unverifiedStatements: string[] = [];
  if (failedSummary) {
    const failedLine =
      language === "ja"
        ? `失敗したツール確認: ${failedSummary}。`
        : language === "zh"
          ? `失败的工具检查：${failedSummary}。`
          : `Failed tool check: ${failedSummary}.`;
    unverifiedStatements.push(failedLine);
  }
  if (options.unverifiedClaims && options.unverifiedClaims.length > 0) {
    for (const claim of options.unverifiedClaims) {
      const denial = formatSingleUnverifiedClaimDenial(claim, receipts, language);
      if (!unverifiedStatements.includes(denial)) {
        unverifiedStatements.push(denial);
      }
    }
  } else if (options.unverifiedLabels && options.unverifiedLabels.length > 0) {
    const labelStr = [...new Set(options.unverifiedLabels)].join(", ");
    const fallbackDenial =
      language === "ja"
        ? `未確認の操作（${labelStr}）は実行されたとは確認できません。`
        : language === "zh"
          ? `我无法确认未验证的操作（${labelStr}）已完成。`
          : `I cannot confirm ${labelStr} (no matching verified receipt).`;
    unverifiedStatements.push(fallbackDenial);
  }

  const parts = [prefix, verifiedSentence, ...unverifiedStatements].filter(Boolean);
  return {
    text: parts.join(" "),
    verifiedActions,
    unverifiedStatements,
    verifiedReceiptCount: verifiedReceipts.length,
    failedReceiptCount: failedReceipts.length,
    dryRunReceiptCount: dryRunReceipts.length,
  };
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
  const sourceLower = normalizeProvenanceText(verbatimSourceTurn, { keepBreaks: true }).toLowerCase();
  const normalizedCandidate = normalizeProvenanceText(candidateValue, { keepBreaks: true });
  const candidate = options.today
    ? withoutTodaysDate(normalizedCandidate, options.today)
    : normalizedCandidate;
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
