import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { readFile } from "node:fs/promises";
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
  | "command"
  | "test_run"
  | "build"
  | "service_restart"
  | "reminder"
  | "note_save"
  | "note_delete"
  | "message_send"
  | "read_only"
  | "other";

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
  /** Structured action capabilities proven by this receipt (`P0-2`). */
  actionKinds?: ReceiptActionKind[];
  /** Normalized targets (file paths/basenames, services, commands, recipients) touched by this call (`P0-2`). */
  targets?: string[];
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
  String.raw`(?:^|[\s"'(\`])((?:[A-Za-z]:[\\/]|\/|\.\.?\/)?(?:[\w.-]+[\\/])*[\w.-]+\.${FILE_EXT_PATTERN})(?=$|[\s"'.,;:!?)\`])`,
  "gi",
);

const PATH_TARGET_RE = /(?:^|[\s"'(`])(\/[\w.-]+(?:\/[\w.-]+)+)(?=$|[\s"'.,;:!?`)])/g;

function normalizeTargetToken(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`(<[]+|["'`>),.;:!?]+$/g, "")
    .replace(/\\/g, "/")
    .toLowerCase();
}

function addPathTargets(out: Set<string>, raw: string): void {
  const norm = normalizeTargetToken(raw);
  if (!norm) return;
  out.add(norm);
  const slash = norm.lastIndexOf("/");
  if (slash >= 0 && slash + 1 < norm.length) {
    out.add(norm.slice(slash + 1));
  }
}

function extractFileTargetsFromText(text: string): string[] {
  const out = new Set<string>();
  FILE_TARGET_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_TARGET_RE.exec(text)) !== null) {
    if (m[1]) addPathTargets(out, m[1]);
  }
  PATH_TARGET_RE.lastIndex = 0;
  while ((m = PATH_TARGET_RE.exec(text)) !== null) {
    if (m[1]) addPathTargets(out, m[1]);
  }
  return [...out];
}

const TEST_CMD_RE =
  /\b(?:vitest|pytest|jest|mocha|cargo\s+test|go\s+test|dart\s+test|flutter\s+test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|bun\s+test|unittest|ctest|mvn\s+test|gradle\s+test|dotnet\s+test|rspec|phpunit)\b/i;

const BUILD_CMD_RE =
  /\b(?:npm\s+run\s+(?:build|typecheck|compile)|pnpm\s+(?:run\s+)?build|yarn\s+(?:run\s+)?build|electron-vite\s+build|tsc\b|vite\s+build|webpack\b|esbuild\b|cargo\s+(?:build|check)|go\s+build|make\b|cmake\b|ninja\b|msbuild\b|dotnet\s+build|gradle\s+build|mvn\s+(?:compile|package|install)|gcc\b|g\+\+\b|clang\b|rustc\b|swift\s+build|flutter\s+build|dart\s+compile)\b/i;

const SERVICE_CMD_RE =
  /\b(?:systemctl\s+(?:restart|start|stop|reload)\s+([\w@.-]+)|service\s+([\w.-]+)\s+(?:restart|start|stop|reload)|docker\s+(?:restart|start|stop)\s+([\w.-]+)|docker\s+compose\s+(?:up|down|restart)\b|podman\s+(?:restart|start|stop)\s+([\w.-]+)|pm2\s+(?:restart|start|stop|reload)\s+([\w.-]+)|supervisorctl\s+(?:restart|start|stop)\s+([\w.-]+)|(?:killall|pkill)\s+(?:-[^\s]+\s+)*([\w.-]+))/i;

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

const READ_ONLY_MCP_TOOL_RE =
  /(?:^|\.)(?:list|get|read|search|find|fetch|query|inspect|describe|show|lookup|stat|count|check_status)[_-]/i;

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
): { actionKinds: ReceiptActionKind[]; targets: string[]; isSendTool: boolean } {
  const kinds = new Set<ReceiptActionKind>();
  const targets = new Set<string>();
  const lowerTool = tool.toLowerCase();
  const actionArg =
    typeof parsedInput?.["action"] === "string" ? parsedInput["action"].trim().toLowerCase() : "";

  for (const key of ["path", "file", "filePath", "filename", "dest", "destination", "target"]) {
    const val = parsedInput?.[key];
    if (typeof val === "string" && val.trim()) {
      addPathTargets(targets, val);
    }
  }
  for (const key of ["to", "recipient", "channel", "machine", "service", "name", "id", "query", "text", "title", "entry"]) {
    const val = parsedInput?.[key];
    if (typeof val === "string" && val.trim()) {
      targets.add(normalizeTargetToken(val).slice(0, 120));
    }
  }
  for (const extracted of extractFileTargetsFromText(result)) {
    targets.add(extracted);
  }

  let isSendTool = false;

  if (lowerTool === "run_command" || lowerTool === "remote") {
    const isRemoteReadOnly =
      lowerTool === "remote" &&
      (actionArg === "list" || actionArg === "read_file" || actionArg === "backups");
    const isRemoteWrite = lowerTool === "remote" && (actionArg === "write_file" || actionArg === "restore");
    if (isRemoteReadOnly) {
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
        for (const f of extractFileTargetsFromText(cmd)) targets.add(f);
      }
      if (TEST_CMD_RE.test(cmd)) kinds.add("test_run");
      if (BUILD_CMD_RE.test(cmd)) kinds.add("build");
      const svcMatch = SERVICE_CMD_RE.exec(cmd);
      if (svcMatch) {
        kinds.add("service_restart");
        for (let i = 1; i < svcMatch.length; i += 1) {
          const svc = svcMatch[i];
          if (svc) targets.add(normalizeTargetToken(svc));
        }
      }
      if (FILE_WRITE_CMD_RE.test(cmd)) kinds.add("file_write");
      if (FILE_DELETE_CMD_RE.test(cmd)) kinds.add("file_delete");
      if (/\b(?:send|deploy|publish|curl\s+-X\s+POST)\b/i.test(cmd)) {
        kinds.add("message_send");
      }
    }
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
    kinds.add("reminder");
  } else if (lowerTool === "remember" || lowerTool === "deck_log") {
    kinds.add("note_save");
  } else if (lowerTool === "forget") {
    kinds.add("note_delete");
  } else if (lowerTool === "spawn_isolated_worker") {
    kinds.add("command");
    kinds.add("file_write");
    kinds.add("test_run");
    kinds.add("build");
  } else if (DRAFT_TOOL_NAME_RE.test(lowerTool)) {
    kinds.add("other");
  } else if (lowerTool === "phone" || SEND_TOOL_NAME_RE.test(lowerTool)) {
    isSendTool = true;
    kinds.add("message_send");
    if (/(?:deploy|publish)/i.test(lowerTool)) kinds.add("command");
  } else if (/(?:test|spec)/i.test(lowerTool)) {
    kinds.add("test_run");
  } else if (/(?:build|compile)/i.test(lowerTool)) {
    kinds.add("build");
  } else if (/(?:restart|service|daemon|container)/i.test(lowerTool)) {
    kinds.add("service_restart");
  } else {
    kinds.add("other");
  }

  return { actionKinds: [...kinds], targets: [...targets], isSendTool };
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
  /\b(?:i(?:'ve|\s+have)?|she(?:'s|\s+has)?|astra(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:saved|wrote|written|edited|created|updated|deleted|removed|ran|executed|built|compiled|passed|restarted|started|stopped|sent|deployed|published|installed|fixed|verified|checked|scheduled|forgotten|forgot)\b|\b(?:all\s+\d*\s*tests?\s+passed|\d+\s+tests?\s+passed|tests?\s+(?:all\s+)?passed|build\s+(?:succeeded|passed)|exit\s+code\s+0|saved\s+successfully|command\s+succeeded|(?:file|files)\s+(?:saved|written|deleted|removed)|(?:reminder|timer|alarm)\s+(?:is\s+|has\s+been\s+)?(?:set|created|scheduled)|(?:email|message)\s+(?:has\s+been\s+|was\s+)?sent|(?:service|server|daemon)\s+(?:has\s+been\s+|was\s+)?restarted)\b|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:设置|设定|设好|保存|写入|修改|更新|创建|删除|发送|重启|记住|记下|记录)|(?:リマインダー|タイマー|アラーム|ファイル|メモ)[^。！？\n]{0,14}(?:セット|設定|保存|削除|送信|作成)(?:した|しました|完了|済み)/i;

const NEGATED_FAILURE_RE =
  /\b(?:did\s+not|didn't|failed|could\s+not|couldn't|unable\s+to|cannot|can't|refused|declined|not\s+yet|has\s+not\s+been|have\s+not\s+been|was\s+not|wasn't|were\s+not|weren't|haven't|didn't\s+succeed|(?:hit|threw|returned|encountered|produced|raised|ran\s+into|got|there\s+was)\s+(?:an?\s+)?error\b|error\s+(?:occurred|happened|prevented|blocked)\b|(?:is|was|are|were|remains?|still)\s+broken\b|stopped\s+(?:before|early|working|responding|due\s+to|because|without\s+(?:making|changing|saving|running|sending|completing))|not\s+(?:set|saved|deleted|sent|restarted|created|updated|completed))\b|^\s*error\s*:|没有|未能|未设置|无法|没能|ไม่ได้|できなかった|していません|されていません/i;

const POSITIVE_FIX_OF_PAST_FAILURE_RE =
  /\b(?:fixed|repaired|resolved|patched)\s+(?:the\s+|a\s+|an\s+|that\s+|those\s+|your\s+|my\s+)?(?:[\w-]+\s+){0,2}(?:error|errors|bug|bugs|issue|issues|failure|failures|failed|failing|broken)\b/gi;

function isHonestFailureOrNegation(sentence: string): boolean {
  const scrubbed = sentence.replace(POSITIVE_FIX_OF_PAST_FAILURE_RE, " ");
  return NEGATED_FAILURE_RE.test(scrubbed);
}

const NON_FILE_WRITING_OBJECTS_RE =
  /\b(?:poem|story|haiku|song|essay|summary|reply|response|paragraph|draft|joke|list\s+of\s+ideas|extra\s+spaces?|typos?|duplicates?)\b/i;

const FILE_WRITE_CLAIM_RE =
  /\b(?:(?:i(?:'ve|\s+have)?|she(?:'s|\s+has)?|astra(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:saved|wrote|written|edited|updated|created|patched|modified)\b|(?:saved|wrote|written|edited|updated|created)\s+(?:the\s+|your\s+)?(?:file\b|[\w./-]+\.(?:md|txt|json|ya?ml|ts|tsx|js|jsx|py|rs|go|toml|ini|cfg|conf|env|html|css|csv|xml|sh|sql|pdf|log)\b)|(?:file|[\w./-]+\.(?:md|txt|json|ya?ml|ts|tsx|js|jsx|py|rs|go|toml|ini|cfg|conf|env|html|css|csv|xml|sh|sql|pdf|log))\s+(?:was\s+|has\s+been\s+|is\s+)?(?:saved|written|updated|created|edited)\b|saved\s+successfully\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:保存|写入|修改|更新|创建)(?:了)?[^。！？\n]{0,24}(?:文件|[\w./-]+\.[a-z0-9]{1,5})/i;

const FILE_DELETE_CLAIM_RE =
  /\b(?:(?:i(?:'ve|\s+have)?|she(?:'s|\s+has)?|astra(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:deleted|removed|erased|wiped)\s+(?:the\s+|your\s+|that\s+|this\s+|all\s+)?(?:file|files|folder|directory|[\w./-]+\.(?:md|txt|json|ya?ml|ts|tsx|js|jsx|py|rs|go|log|tmp)\b|\/[\w./-]+)|(?:file|files|folder|directory|[\w./-]+\.(?:md|txt|json|ya?ml|ts|tsx|js|jsx|py|rs|go|log|tmp))\s+(?:was|were|has\s+been|have\s+been|is|are)\s+(?:deleted|removed|erased|wiped)\b|\bfile\s+deleted\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:删除|移除)(?:了)?[^。！？\n]{0,24}(?:文件|目录|[\w./-]+\.[a-z0-9]{1,5})/i;

const TEST_RUN_CLAIM_RE =
  /\b(?:all\s+\d*\s*tests?\s+passed|\d+\s+tests?\s+passed|tests?\s+(?:all\s+)?passed|test\s+suite\s+(?:passed|succeeded|is\s+green)|passed\s+all\s+\d*\s*tests?)\b/i;

const BUILD_CLAIM_RE =
  /\b(?:build\s+(?:succeeded|passed|completed|finished\s+successfully)|compiled\s+(?:cleanly|successfully)|(?:i(?:'ve|\s+have)?|she(?:'s|\s+has)?|astra(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:built|compiled)\s+(?:the\s+|your\s+)?(?:project|app|binary|package|code|workspace|repo|bundle))\b/i;

const COMMAND_CLAIM_RE =
  /\b(?:command\s+(?:succeeded|completed|finished|ran\s+successfully)|exit\s+code\s+0|(?:i(?:'ve|\s+have)?|she(?:'s|\s+has)?|astra(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:ran|executed|installed|deployed|published)\s+(?:the\s+|your\s+|that\s+)?(?:command|script|package|dependency|release|build|deployment|migration|job))\b/i;

const SERVICE_RESTART_CLAIM_RE =
  /\b(?:(?:i(?:'ve|\s+have)?|she(?:'s|\s+has)?|astra(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:restarted|reloaded|started|stopped)\s+(?:the\s+|your\s+)?(?:([\w.-]+)\s+)?(?:service|server|daemon|container|worker|database|db|nginx|postgres|redis|docker|systemd|unit)|(?:the\s+|your\s+)?(?:([\w.-]+)\s+)?(?:service|server|daemon|container|database)\s+(?:has\s+been\s+|was\s+|is\s+now\s+)?(?:restarted|reloaded|stopped))\b/i;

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
]);

const REMINDER_CLAIM_RE =
  /\b(?:(?:i(?:'ve|\s+have)?|she(?:'s|\s+has)?|astra(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:set|created|scheduled|added)\s+(?:up\s+)?(?:a\s+|an\s+|the\s+|your\s+)?(?:[\w-]+\s+){0,3}(?:reminder|timer|alarm|appointment|calendar\s+(?:event|entry))|(?:reminder|timer|alarm)\s+(?:is\s+|has\s+been\s+)?(?:now\s+)?(?:set|created|scheduled)|^\W*(?:timer|reminder)\s+set\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:设置|设定|设好|创建|添加)(?:了)?[^。！？\n]{0,32}(?:提醒|闹钟|计时器|日程)|(?:リマインダー|タイマー|アラーム|予定)[^。！？\n]{0,14}(?:セット|設定|登録)(?:した|しました|完了|済み)/i;

const NOTE_SAVE_CLAIM_RE =
  /\b(?:(?:i(?:'ve|\s+have)?|she(?:'s|\s+has)?|astra(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:saved|stored|noted|logged|recorded|remembered|created|added)\b[^.!?\n]{0,40}\b(?:memory|long-term\s+storage|notes?\b|deck\s+log|ship's\s+log)|(?:now\s+)?(?:saved|stored|noted|logged|recorded)\s+(?:in|to|into)\s+(?:my|astra's|her|our|the\s+ship's)\s+(?:own\s+)?(?:memory|notes?|deck\s+log|log|long-term\s+storage)|(?:i(?:'ve|\s+have)?|she(?:'s|\s+has)?|astra(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:created|saved|added)\s+(?:a\s+|the\s+|your\s+)?note\b)/i;

const NOTE_DELETE_CLAIM_RE =
  /\b(?:(?:i(?:'ve|\s+have)?|she(?:'s|\s+has)?|astra(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:deleted|removed|forgotten|forgot|cleared|erased)\s+(?:that\s+|the\s+|your\s+)?(?:memory|note)\b|(?:note|memory)\b[^.!?\n]{0,40}\b(?:is\s+now\s+|has\s+been\s+)?(?:gone|deleted|removed|forgotten|cleared)\s+(?:from\s+(?:my|astra's|her)\s+(?:long-term\s+)?(?:memory|storage|notes?)))\b/i;

const MESSAGE_SEND_CLAIM_RE =
  /\b(?:(?:i(?:'ve|\s+have)?|she(?:'s|\s+has)?|astra(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:sent|emailed|messaged|delivered|dispatched|posted)\s+(?:the\s+|that\s+|your\s+|an?\s+)?(?:email|mail|message|reply|sms|text|slack|discord|notification|update|report)\b|(?:email|mail|message|reply|sms)\s+(?:has\s+been\s+|was\s+|is\s+now\s+)?(?:sent|delivered|dispatched)\b)|已(?:经)?(?:为[您你]|帮[您你]|替[您你]|给[您你])?(?:发送|发出|寄出)(?:了)?[^。！？\n]{0,20}(?:邮件|消息|短信|通知)/i;

const MUTATION_VERB_RE =
  /\b(?:saved|wrote|written|edited|created|updated|deleted|removed|restarted|stopped|sent|deployed|published|installed|built|compiled|scheduled|forgotten|forgot)\b/i;

export type CompletionClaimKind = Exclude<ReceiptActionKind, "read_only" | "other">;

export interface ExtractedCompletionClaim {
  kind: CompletionClaimKind;
  targets: string[];
}

/**
 * Extracts all concrete completion claims (and any explicit file/service targets) asserted
 * by a single sentence so `CpuSpanVerifier` can require a matching verified execution receipt
 * for EVERY claimed action — not merely any unrelated tool call in the turn (`P0-2`).
 */
export function extractCompletionClaims(sentence: string): ExtractedCompletionClaim[] {
  const claims: ExtractedCompletionClaim[] = [];
  const fileTargets = extractFileTargetsFromText(sentence);

  if (NOTE_DELETE_CLAIM_RE.test(sentence)) {
    claims.push({ kind: "note_delete", targets: [] });
  }
  if (NOTE_SAVE_CLAIM_RE.test(sentence) && fileTargets.length === 0) {
    claims.push({ kind: "note_save", targets: [] });
  }
  if (REMINDER_CLAIM_RE.test(sentence)) {
    claims.push({ kind: "reminder", targets: [] });
  }
  if (MESSAGE_SEND_CLAIM_RE.test(sentence)) {
    claims.push({ kind: "message_send", targets: [] });
  }
  if (FILE_DELETE_CLAIM_RE.test(sentence) && !NOTE_DELETE_CLAIM_RE.test(sentence)) {
    claims.push({ kind: "file_delete", targets: fileTargets });
  }
  if (
    (FILE_WRITE_CLAIM_RE.test(sentence) ||
      (fileTargets.length > 0 &&
        /\b(?:i(?:'ve|\s+have)?|she(?:'s|\s+has)?|astra(?:'s|\s+has)?)\s+(?:just\s+|already\s+|now\s+)?(?:fixed|repaired|cleaned|formatted|refactored)\b/i.test(
          sentence,
        ))) &&
    (fileTargets.length > 0 || !NON_FILE_WRITING_OBJECTS_RE.test(sentence)) &&
    !(NOTE_SAVE_CLAIM_RE.test(sentence) && fileTargets.length === 0) &&
    !(REMINDER_CLAIM_RE.test(sentence) && fileTargets.length === 0)
  ) {
    claims.push({ kind: "file_write", targets: fileTargets });
  }
  if (TEST_RUN_CLAIM_RE.test(sentence)) {
    claims.push({ kind: "test_run", targets: [] });
  }
  if (BUILD_CLAIM_RE.test(sentence)) {
    claims.push({ kind: "build", targets: [] });
  }
  if (COMMAND_CLAIM_RE.test(sentence)) {
    claims.push({ kind: "command", targets: [] });
  }
  const svcMatch = SERVICE_RESTART_CLAIM_RE.exec(sentence);
  if (svcMatch) {
    const svcTargets: string[] = [];
    for (const grp of [svcMatch[1], svcMatch[2]]) {
      const clean = grp ? normalizeTargetToken(grp) : "";
      if (clean && !GENERIC_SERVICE_WORDS.has(clean)) svcTargets.push(clean);
    }
    const explicitNamed = /\b(nginx|postgres(?:ql)?|redis|docker|systemd|mysql|mongo(?:db)?|apache2?|caddy|sshd)\b/i.exec(
      sentence,
    );
    if (explicitNamed?.[1]) {
      const clean = normalizeTargetToken(explicitNamed[1]);
      if (!svcTargets.includes(clean)) svcTargets.push(clean);
    }
    claims.push({ kind: "service_restart", targets: svcTargets });
  }
  return claims;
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
    const extracted = extractCompletionClaims(trimmed);
    const hasFileTargets = extractFileTargetsFromText(trimmed).length > 0;
    if (trimmed.endsWith("?") || trimmed.endsWith("？")) {
      out.push({ sentence: trimmed, start, end, verifiable: false, kind: "banter_or_question" });
    } else if (
      extracted.length > 0 ||
      (ACTION_COMPLETION_CLAIM_RE.test(trimmed) &&
        (hasFileTargets || !NON_FILE_WRITING_OBJECTS_RE.test(trimmed)))
    ) {
      out.push({ sentence: trimmed, start, end, verifiable: true, kind: "action_claim" });
    } else if (/\b\d+(?:\.\d+)?(?:\s*(?:%|GB|MB|MiB|GiB|ms|s|files?|tests?|errors?))\b|\/[\w.-]+\/[\w.-]+/.test(trimmed)) {
      out.push({ sentence: trimmed, start, end, verifiable: true, kind: "factual_claim" });
    } else if (QUESTION_OR_BANTER_RE.test(trimmed)) {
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

function receiptMatchesTargets(
  receipt: VerifiedToolReceipt,
  claimTargets: readonly string[],
): boolean {
  if (claimTargets.length === 0) return true;
  const receiptTargets = new Set<string>(
    (receipt.targets ?? []).map((t) => normalizeTargetToken(t)),
  );
  const summaryLower = receipt.stateDiffSummary.toLowerCase();
  for (const extracted of extractFileTargetsFromText(receipt.stateDiffSummary)) {
    receiptTargets.add(extracted);
  }
  // Every unique basename/target named in the claim must match the receipt's target(s).
  // Deduplicate path+basename pairs (e.g. ["/ws/notes.md", "notes.md"] -> require either form).
  const canonicalBasenames = new Set<string>();
  for (const t of claimTargets) {
    const norm = normalizeTargetToken(t);
    const slash = norm.lastIndexOf("/");
    canonicalBasenames.add(slash >= 0 ? norm.slice(slash + 1) : norm);
  }
  for (const wanted of canonicalBasenames) {
    let matched = false;
    if (receiptTargets.has(wanted) || summaryLower.includes(wanted)) {
      matched = true;
    } else {
      for (const rt of receiptTargets) {
        if (rt === wanted || rt.endsWith(`/${wanted}`) || rt.includes(wanted)) {
          matched = true;
          break;
        }
      }
    }
    if (!matched) return false;
  }
  return true;
}

function receiptMatchesClaim(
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
    (claim.kind === "command" && (kinds.includes("test_run") || kinds.includes("build"))) ||
    (claim.kind === "note_save" && kinds.includes("file_write") && claim.targets.length > 0);
  if (!kindMatches) return false;
  return receiptMatchesTargets(receipt, claim.targets);
}

function formatClaimLabel(claim: ExtractedCompletionClaim): string {
  const base = claim.kind.replace(/_/g, " ");
  if (claim.targets.length === 0) return base;
  const basenames = [
    ...new Set(
      claim.targets.map((t) => {
        const slash = t.lastIndexOf("/");
        return slash >= 0 ? t.slice(slash + 1) : t;
      }),
    ),
  ];
  return `${base} (${basenames.join(", ")})`;
}

/**
 * Zero-VRAM CPU Span Verifier enforcing evidence-matched "No Receipt, No Claim" against turn
 * `VerifiedToolReceipt`s without flagging companion banter or warmth (`P0-2`).
 */
export class CpuSpanVerifier {
  private readonly onnxAdapter: OnnxSpanVerifierAdapter | null;

  constructor(options?: { onnxAdapter?: OnnxSpanVerifierAdapter | null }) {
    this.onnxAdapter = options?.onnxAdapter ?? null;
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
        return kinds.length === 1 && kinds[0] === "read_only";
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
            (claim) => !verifiedReceipts.some((r) => receiptMatchesClaim(r, claim)),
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
        guardedReply = `That did not succeed — the tool check reported a failure (${failedSummary}).`;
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
          ? "Nothing was actually changed — that ran in dry-run simulation mode only."
          : receipts.length > 0
            ? `I cannot confirm that completion (${missingKinds}) — no verified execution receipt matched it (executed: ${executedToolsSummary}).`
            : "I cannot confirm that action was completed — no matching tool was executed.";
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
