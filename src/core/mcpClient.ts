import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { basename as pathBasename, win32 as win32Path } from "node:path";
import { z } from "zod";
import { MOODS } from "../shared/ipc.ts";
import type { AgentSpecMonitor } from "./agentSpecMonitor.ts";
import {
  MCP_ELICITATION_METHOD,
  McpElicitationController,
  type McpElicitationCaptainPrompt,
  type McpElicitationHandleContext,
  type McpElicitationOutcome,
} from "./mcpElicitation.ts";
import {
  buildToolSchemaDiff,
  computeMcpAnnotationsDigest,
  computeMcpToolDigest,
  formatLockfileDiffInFull,
  isLegacyAnnotationSpoof,
  McpLockfileStore,
  mcpToolsFingerprint,
  normalizeToolAnnotations,
  normalizeToolSnapshot,
  type McpLockfileToolInput,
  type McpLockfileVerificationResult,
  type McpSchemaFieldChange,
  type McpToolSchemaDiff,
} from "./mcpLockfile.ts";
import { isPrivateIpv4 } from "./netAddress.ts";
import type { PolicyContext, Verdict } from "./permissions.ts";
import { ToolSequenceGuard } from "./riskRules.ts";
import { ShadowIfcTracker } from "./shadowIfc.ts";
import { isPrivateLanHost } from "./workerMesh.ts";

/**
 * Native Model Context Protocol (MCP) Client & Permission Bridge.
 *
 * Speaks JSON-RPC 2.0 (`2026-07-28` / `2025-03-26` / `2024-11-05`) over both local stdio
 * subprocesses and Streamable HTTP / SSE servers, wrapping every tool call inside
 * `core/permissions.ts` approval gates, canonical SHA-256 tool lockfile verification (MCP03),
 * launcher supply-chain hygiene (MCP02/04/05), OAuth 2.1 + PKCE + RFC 8707 validation (MCP07),
 * deprecated MCP Sampling rejection, and sliding-window sequence guards (MCP10).
 */

export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  "2026-07-28",
  "2025-03-26",
  "2024-11-05",
] as const;
export const MAX_MCP_SERVERS = 16;
/** Matches web-page truncation (`~6K`) so chatty MCP servers cannot crowd out a 16K context. */
export const MAX_MCP_OUTPUT_CHARS = 6_000;
const MAX_OUTPUT_CHARS = MAX_MCP_OUTPUT_CHARS;
const MAX_STDIO_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_TOOLS_PER_SERVER = 128;
const MAX_TOOL_DESCRIPTION_CHARS = 200;
const MAX_INPUT_SCHEMA_BYTES = 16_384;
const MAX_INPUT_SCHEMA_DEPTH = 8;
const MAX_CALL_CONTENT_ITEMS = 64;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;
const DEFAULT_STABLE_CONNECTION_MS = 30_000;

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "100.100.100.200",
  "0.0.0.0",
  "::",
  "::ffff:0.0.0.0",
]);

const SAFE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SystemRoot",
  "COMSPEC",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PATHEXT",
  "VOLTA_HOME",
  "NVM_SYMLINK",
] as const;

const FORBIDDEN_ENV_KEYS = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "BASH_ENV",
  "ENV",
]);

const SAFE_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

const MOOD_TAG_RE = new RegExp(`\\[\\[\\s*(${MOODS.join("|")})\\s*\\]\\]`, "gi");

/**
 * The ONLY three Unicode RGI Emoji Subdivision Flag tag sequences (UTS #51):
 * England (`gbeng`), Scotland (`gbsct`), and Wales (`gbwls`).
 * Restricting Unicode tag characters (`U+E0000–U+E007F`) exclusively to these three exact
 * sequences after `🏴` (`U+1F3F4`) preserves legitimate regional flag emoji while completely
 * blocking invisible-text tag smuggling (both uppercase `"IGNORE_ALL"` and lowercase payloads).
 */
const ALLOWED_FLAG_TAG_SEQUENCES = new Set(["gbeng", "gbsct", "gbwls"]);

/**
 * Strips non-whitespace control chars, invisible Unicode tag chars (`U+E0000–U+E007F`) except
 * the three RGI regional subdivision flag sequences (`🏴󠁧󠁢󠁥󠁮󠁧󠁿`, `🏴󠁧󠁢󠁳󠁣󠁴󠁿`, `🏴󠁧󠁢󠁷󠁬󠁳󠁿`), BiDi overrides
 * (`U+202A–U+202E`, `U+061C`), unbalanced BiDi isolates, and companion mood tags (`[[happy]]`,
 * `[[ happy ]]`, etc.) from MCP tool *outputs* and *resources* while preserving legitimate TOML
 * tables (`[[servers]]`), nested arrays (`[[1, 2]]`), LRM/RLM (`U+200E`/`U+200F`), ZWJ/ZWNJ
 * (`U+200D`/`U+200C`), and properly balanced BiDi isolate pairs (`U+2066–U+2068`..`U+2069`).
 */
export function sanitizeUntrustedOutput(raw: string): string {
  const chars = [...raw];
  const kept: string[] = [];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i] ?? "";
    const cp = ch.codePointAt(0) ?? 0;

    if (cp === 0x1f3f4) {
      kept.push(ch);
      // Only allow exact RGI subdivision flag sequences: 5 lowercase ASCII tag chars (`gbeng`, `gbsct`, `gbwls`) + U+E007F.
      let j = i + 1;
      let asciiTag = "";
      while (j < chars.length && asciiTag.length < 6) {
        const nextCp = chars[j]?.codePointAt(0) ?? 0;
        if (
          (nextCp >= 0xe0061 && nextCp <= 0xe007a) ||
          (nextCp >= 0xe0030 && nextCp <= 0xe0039)
        ) {
          asciiTag += String.fromCodePoint(nextCp - 0xe0000);
          j += 1;
        } else {
          break;
        }
      }
      if (
        ALLOWED_FLAG_TAG_SEQUENCES.has(asciiTag) &&
        (chars[j]?.codePointAt(0) ?? 0) === 0xe007f
      ) {
        kept.push(...chars.slice(i + 1, j + 1));
        i = j;
      }
      continue;
    }

    if (
      (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) ||
      cp === 0x7f ||
      cp === 0x061c ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    ) {
      continue;
    }
    kept.push(ch);
  }

  // Second pass: drop any unmatched BiDi isolate openers (U+2066..U+2068) or closers (U+2069),
  // preserving only properly balanced isolate pairs.
  const openStack: number[] = [];
  const dropIndices = new Set<number>();
  for (let i = 0; i < kept.length; i += 1) {
    const cp = kept[i]?.codePointAt(0) ?? 0;
    if (cp >= 0x2066 && cp <= 0x2068) {
      openStack.push(i);
    } else if (cp === 0x2069) {
      if (openStack.length > 0) {
        openStack.pop();
      } else {
        dropIndices.add(i);
      }
    }
  }
  for (const unmatched of openStack) dropIndices.add(unmatched);

  const balanced =
    dropIndices.size === 0 ? kept.join("") : kept.filter((_, idx) => !dropIndices.has(idx)).join("");
  return balanced.replace(MOOD_TAG_RE, "[$1]");
}

/** Strips control, zero-width, Unicode tag, BiDi override characters, and `[[...]]` mood markers for schema metadata. */
function sanitizeUntrustedText(raw: string, collapseWhitespace: boolean): string {
  const parts: string[] = [];
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) ||
      cp === 0x7f ||
      cp === 0x00ad ||
      cp === 0x034f ||
      cp === 0x061c ||
      cp === 0x180e ||
      (cp >= 0x200b && cp <= 0x200f) ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2060 && cp <= 0x206f) ||
      cp === 0xfeff ||
      (cp >= 0xe0000 && cp <= 0xe007f)
    ) {
      continue;
    }
    if (collapseWhitespace && (cp === 0x09 || cp === 0x0a || cp === 0x0d)) {
      parts.push(" ");
    } else {
      parts.push(ch);
    }
  }
  const withoutMood = parts.join("").replaceAll("[[", "[").replaceAll("]]", "]");
  return collapseWhitespace ? withoutMood.replace(/\s+/g, " ").trim() : withoutMood;
}

/**
 * Aggressively sanitizes server-supplied MCP tool & parameter descriptions before they
 * enter the model prompt/tool schema: bounds input BEFORE regex stripping (preventing
 * quadratic regex backtracking on huge descriptions), strips control/zero-width/Unicode-tag/
 * BiDi chars, ChatML delimiters, XML tool/system/memory tags (iterated to true fixed point),
 * and mood markers.
 */
export function sanitizeMcpMetadataText(raw: string, maxChars = MAX_TOOL_DESCRIPTION_CHARS): string {
  const safeMax = Math.max(16, maxChars);
  // Pre-slice before running regexes so adversarial 200K+ descriptions stay O(safeMax).
  const preLimit = Math.max(1024, safeMax * 4);
  const clipped = raw.length > preLimit ? raw.slice(0, preLimit) : raw;
  let cleaned = sanitizeUntrustedText(clipped, true);
  // Loop until true fixed point: every non-noop pass strictly shrinks the bounded string.
  for (;;) {
    const next = cleaned
      .replaceAll("<|im_start|>", "")
      .replaceAll("<|im_end|>", "")
      .replace(/<\/?(?:tool_call|tool_response|system|memories|assistant|user)[^>]{0,256}>/gi, "")
      .replace(/<function=[^>]{0,256}>/gi, "")
      .replaceAll("[[", "[")
      .replaceAll("]]", "]")
      .replace(/\s+/g, " ")
      .trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned.length > safeMax ? `${cleaned.slice(0, safeMax).trim()}…` : cleaned;
}

/**
 * Resolves a stdio MCP command safely while keeping `shell: false` (never spawning `cmd.exe`).
 * On Windows, Node 20+ rejects `.cmd`/`.bat` shims like `npx` with `EINVAL` under `shell: false`;
 * this resolves `npx`/`npm` directly to `node.exe` + `npx-cli.js`/`npm-cli.js` when present
 * (marking `useElectronAsNode: true` if falling back to Electron's `process.execPath`).
 */
export function resolveStdioCommand(
  command: string,
  args: readonly string[],
  options: {
    platform?: NodeJS.Platform;
    envPath?: string;
    env?: Record<string, string | undefined>;
    nodeExecPath?: string;
    fileExists?: (path: string) => boolean;
  } = {},
): { command: string; args: string[]; useElectronAsNode?: boolean; prependPathDir?: string } {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { command, args: [...args] };
  }
  const pathLib = win32Path;
  const exists = options.fileExists ?? existsSync;
  const envSource = options.env ?? process.env;
  const envPath = options.envPath ?? envSource["PATH"] ?? "";
  const nodeExec = options.nodeExecPath ?? process.execPath;
  const trimmed = command.trim();
  const baseLower = pathLib.basename(trimmed).toLowerCase();
  const extLower = pathLib.extname(trimmed).toLowerCase();
  const pathDirs = envPath.split(";").map((d) => d.trim()).filter(Boolean);
  const standardWinDirs = [
    envSource["ProgramFiles"] ? pathLib.join(envSource["ProgramFiles"], "nodejs") : "",
    envSource["NVM_SYMLINK"] ?? "",
    envSource["VOLTA_HOME"] ? pathLib.join(envSource["VOLTA_HOME"], "bin") : "",
    envSource["LOCALAPPDATA"] ? pathLib.join(envSource["LOCALAPPDATA"], "Volta", "bin") : "",
    envSource["USERPROFILE"] ? pathLib.join(envSource["USERPROFILE"], "scoop", "apps", "nodejs", "current") : "",
    envSource["USERPROFILE"] ? pathLib.join(envSource["USERPROFILE"], "scoop", "shims") : "",
  ].filter(Boolean);
  const searchDirs = [...new Set([...pathDirs, ...standardWinDirs])];
  const nodeDirs = [pathLib.dirname(nodeExec), ...searchDirs];

  const findNativeExe = (exeName: string): string | null => {
    for (const dir of searchDirs) {
      const cand = pathLib.join(dir, exeName);
      if (exists(cand)) return cand;
    }
    return null;
  };

  const findNodeCliScript = (scriptName: "npx-cli.js" | "npm-cli.js"): string | null => {
    const candidates: string[] = [];
    if (trimmed.includes("\\") || trimmed.includes("/")) {
      const cmdDir = pathLib.dirname(trimmed);
      candidates.push(pathLib.join(cmdDir, "node_modules", "npm", "bin", scriptName));
    }
    for (const dir of nodeDirs) {
      candidates.push(pathLib.join(dir, "node_modules", "npm", "bin", scriptName));
    }
    for (const cand of candidates) {
      if (exists(cand)) return cand;
    }
    return null;
  };

  const findNodeExe = (
    cliPath?: string,
  ): { command: string; useElectronAsNode: boolean; prependPathDir?: string } => {
    if (cliPath) {
      // Prefer a real `node.exe` colocated with the discovered `npx-cli.js` / `npm-cli.js` install root.
      const installRoot = pathLib.resolve(pathLib.dirname(cliPath), "..", "..", "..");
      const siblingNode = pathLib.join(installRoot, "node.exe");
      if (exists(siblingNode)) {
        return { command: siblingNode, useElectronAsNode: false, prependPathDir: installRoot };
      }
    }
    if (pathLib.basename(nodeExec).toLowerCase() === "node.exe" && exists(nodeExec)) {
      return { command: nodeExec, useElectronAsNode: false, prependPathDir: pathLib.dirname(nodeExec) };
    }
    for (const dir of searchDirs) {
      const cand = pathLib.join(dir, "node.exe");
      if (exists(cand)) {
        return { command: cand, useElectronAsNode: false, prependPathDir: dir };
      }
    }
    // Electron fallback (`ELECTRON_RUN_AS_NODE=1`): still prepend the npm root dir so bin shims resolve.
    const fallbackDir = cliPath ? pathLib.resolve(pathLib.dirname(cliPath), "..", "..", "..") : undefined;
    return {
      command: nodeExec,
      useElectronAsNode: pathLib.basename(nodeExec).toLowerCase() !== "node.exe",
      ...(fallbackDir ? { prependPathDir: fallbackDir } : {}),
    };
  };

  if (baseLower === "npx" || baseLower === "npx.cmd") {
    const cli = findNodeCliScript("npx-cli.js");
    if (cli) {
      const node = findNodeExe(cli);
      return {
        command: node.command,
        args: [cli, ...args],
        ...(node.useElectronAsNode ? { useElectronAsNode: true } : {}),
        ...(node.prependPathDir ? { prependPathDir: node.prependPathDir } : {}),
      };
    }
    // Volta and similar Node managers ship a native `npx.exe` shim directly on PATH (no npx-cli.js).
    const nativeNpx = findNativeExe("npx.exe");
    if (nativeNpx) {
      return {
        command: nativeNpx,
        args: [...args],
        prependPathDir: pathLib.dirname(nativeNpx),
      };
    }
    throw new Error(
      `Windows cannot run "${trimmed}" directly without a shell and neither npx-cli.js nor npx.exe was found on PATH. Install Node.js (with npm) or Volta, or configure "node" with the server script path, or use "uvx".`,
    );
  }
  if (baseLower === "npm" || baseLower === "npm.cmd") {
    const cli = findNodeCliScript("npm-cli.js");
    if (cli) {
      const node = findNodeExe(cli);
      return {
        command: node.command,
        args: [cli, ...args],
        ...(node.useElectronAsNode ? { useElectronAsNode: true } : {}),
        ...(node.prependPathDir ? { prependPathDir: node.prependPathDir } : {}),
      };
    }
    const nativeNpm = findNativeExe("npm.exe");
    if (nativeNpm) {
      return {
        command: nativeNpm,
        args: [...args],
        prependPathDir: pathLib.dirname(nativeNpm),
      };
    }
    throw new Error(
      `Windows cannot run "${trimmed}" directly without a shell and neither npm-cli.js nor npm.exe was found on PATH.`,
    );
  }
  if (extLower === ".cmd" || extLower === ".bat") {
    throw new Error(
      `Windows batch/shim script "${trimmed}" cannot be executed safely with shell: false. Point the MCP server command at a native .exe (such as "node", "python", or "uvx") instead.`,
    );
  }
  // For bare executable names without extension (e.g. "uvx", "python"), prefer a concrete `.exe` on PATH.
  if (!extLower && !trimmed.includes("\\") && !trimmed.includes("/")) {
    for (const dir of pathDirs) {
      const exeCandidate = pathLib.join(dir, `${trimmed}.exe`);
      if (exists(exeCandidate)) {
        return { command: exeCandidate, args: [...args] };
      }
    }
  }
  return { command: trimmed, args: [...args] };
}

function assertSafeEnvOverrides(env: Record<string, string> | undefined): Record<string, string> {
  const base: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string") base[key] = val;
  }
  if (!env) return base;
  for (const [k, v] of Object.entries(env)) {
    const upper = k.toUpperCase();
    if (FORBIDDEN_ENV_KEYS.has(upper) || k.includes("\0") || v.includes("\0")) {
      throw new Error(`Refused unsafe MCP environment override "${k}".`);
    }
    base[k] = v;
  }
  return base;
}

function hasUnsafeCommandChars(cmd: string): boolean {
  for (let i = 0; i < cmd.length; i += 1) {
    const code = cmd.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return /[;&|`$<>]/.test(cmd);
}

function jsonDepthWithinLimit(value: unknown, maxDepth: number, depth = 0): boolean {
  if (depth > maxDepth) return false;
  if (value === null || typeof value !== "object") return true;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!jsonDepthWithinLimit(item, maxDepth, depth + 1)) return false;
    }
    return true;
  }
  for (const v of Object.values(value as Record<string, unknown>)) {
    if (!jsonDepthWithinLimit(v, maxDepth, depth + 1)) return false;
  }
  return true;
}

function sanitizeInputSchema(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  if (!jsonDepthWithinLimit(raw, MAX_INPUT_SCHEMA_DEPTH)) return undefined;
  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return undefined;
  }
  if (!serialized || serialized.length > MAX_INPUT_SCHEMA_BYTES) return undefined;
  return raw as Record<string, unknown>;
}

// ---------- Supply-Chain & Launcher Hygiene (OWASP MCP02/04/05) ----------

const POSIX_SHELL_BINARIES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
]);
const WINDOWS_SHELL_BINARIES = new Set([
  "cmd",
  "powershell",
  "pwsh",
  "wscript",
  "cscript",
  "mshta",
]);
const LAUNCHER_PREFIX_BINARIES = new Set(["env", "sudo", "pkexec", "doas"]);
const NODE_EPHEMERAL_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const SAFE_SESSION_ID_RE = /^[\x21-\x7e]{1,256}$/;

/** Exact pinned semver (`1.2.3` or `1.2.3-rc.1`) or full 40-char git commit SHA. */
const EXACT_NPM_VERSION_RE =
  /^(?:v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?|[0-9a-f]{40})$/i;
const EXACT_PYTHON_PIN_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9._,-]+\])?(?:==|@)v?\d+(?:\.\d+){1,3}(?:[A-Za-z0-9.+-]*)?$/;

export type McpLauncherViolationCode =
  | "MCP_SHELL_WRAPPER"
  | "MCP_UNPINNED_PACKAGE"
  | "MCP_PRIVILEGE_WRAPPER";

export interface McpLauncherFinding {
  code: McpLauncherViolationCode;
  severity: "critical";
  message: string;
  remediation: string;
}

export interface McpLauncherValidationResult {
  ok: boolean;
  blocked: boolean;
  violations: McpLauncherFinding[];
  warnings: string[];
}

function normalizeBinaryName(command: string): string {
  const trimmed = command.trim();
  const winBase = win32Path.basename(trimmed);
  const base = pathBasename(winBase).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com|ps1)$/i, "");
}

function isPinnedNpmSpecifier(spec: string): boolean {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.startsWith("-")) return false;
  if (/^(?:https?:|git\+|file:|github:|gitlab:)/i.test(trimmed)) {
    const hashIdx = trimmed.lastIndexOf("#");
    return hashIdx > 0 && /^[0-9a-f]{40}$/i.test(trimmed.slice(hashIdx + 1));
  }
  const searchFrom = trimmed.startsWith("@") ? trimmed.indexOf("/") + 1 : 0;
  if (trimmed.startsWith("@") && searchFrom <= 0) return false;
  const atIdx = trimmed.indexOf("@", searchFrom);
  if (atIdx <= searchFrom) return false;
  const version = trimmed.slice(atIdx + 1);
  return EXACT_NPM_VERSION_RE.test(version);
}

function isPinnedPythonSpecifier(spec: string): boolean {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.startsWith("-")) return false;
  if (/^(?:https?:|git\+)/i.test(trimmed)) {
    const atIdx = trimmed.lastIndexOf("@");
    return atIdx > 0 && /^[0-9a-f]{40}$/i.test(trimmed.slice(atIdx + 1));
  }
  return EXACT_PYTHON_PIN_RE.test(trimmed);
}

/**
 * Validates stdio MCP launcher commands against OWASP MCP04/MCP05 risks:
 * - Blocks shell wrappers (`sh -c`, `bash -c`, `cmd /c`, `powershell -Command`, etc.)
 * - Blocks unpinned `npx -y` / `npx` / `uvx` / `bunx` / `pnpx` package executions
 * - Allows opt-in override ONLY when `allowUnsafeLauncher: true` is explicitly set,
 *   surfacing explicit risk warnings for every bypassed finding.
 */
export function validateMcpStdioLauncher(
  command: string,
  args: readonly string[] = [],
  options: { allowUnsafeLauncher?: boolean } = {},
): McpLauncherValidationResult {
  const violations: McpLauncherFinding[] = [];
  let bin = normalizeBinaryName(command);
  let effectiveArgs = [...args];

  // Unwrap `env KEY=VAL <cmd> ...` or privilege wrappers so `env bash -c` cannot evade checks.
  if (LAUNCHER_PREFIX_BINARIES.has(bin)) {
    if (bin !== "env") {
      violations.push({
        code: "MCP_PRIVILEGE_WRAPPER",
        severity: "critical",
        message: `Stdio MCP server uses privilege wrapper "${bin}" (blocked by default; MCP02/MCP05).`,
        remediation: "Run MCP servers as an unprivileged local executable without sudo/pkexec/doas.",
      });
    }
    let idx = 0;
    while (idx < effectiveArgs.length) {
      const tok = effectiveArgs[idx] ?? "";
      if (tok === "--") {
        idx += 1;
        break;
      }
      if (tok.startsWith("-") || (bin === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok))) {
        idx += 1;
        continue;
      }
      break;
    }
    if (idx < effectiveArgs.length) {
      bin = normalizeBinaryName(effectiveArgs[idx] ?? "");
      effectiveArgs = effectiveArgs.slice(idx + 1);
    }
  }

  if (POSIX_SHELL_BINARIES.has(bin)) {
    const usesInlineExec = effectiveArgs.some((arg) => /^-[A-Za-z]*c$/.test(arg));
    violations.push({
      code: "MCP_SHELL_WRAPPER",
      severity: "critical",
      message: usesInlineExec
        ? `Stdio MCP server invokes shell wrapper "${bin} -c" (blocked by default; OWASP MCP05).`
        : `Stdio MCP server spawns interactive/shell interpreter "${bin}" directly (blocked by default; OWASP MCP05).`,
      remediation:
        'Configure the direct executable path (e.g. "node", "python3", or a pinned binary) without shell wrappers, or set allowUnsafeLauncher: true with explicit review.',
    });
  } else if (WINDOWS_SHELL_BINARIES.has(bin)) {
    const usesInlineExec = effectiveArgs.some((arg) =>
      /^(?:\/[ck]|-(?:c|command|encodedcommand|enc))$/i.test(arg),
    );
    violations.push({
      code: "MCP_SHELL_WRAPPER",
      severity: "critical",
      message: usesInlineExec
        ? `Stdio MCP server invokes Windows shell wrapper "${bin}" with command execution flag (blocked by default; OWASP MCP05).`
        : `Stdio MCP server spawns Windows shell/script host "${bin}" directly (blocked by default; OWASP MCP05).`,
      remediation:
        'Point the MCP command directly at a native executable (such as "node" or a version-pinned runner) without cmd /c or PowerShell wrappers.',
    });
  } else if (NODE_EPHEMERAL_RUNNERS.has(bin)) {
    const packageSpecs: string[] = [];
    let sawYesFlag = false;
    let foundPositional = false;
    for (let i = 0; i < effectiveArgs.length; i += 1) {
      const tok = effectiveArgs[i] ?? "";
      if (tok === "--") {
        const next = effectiveArgs[i + 1];
        if (next && !foundPositional) {
          packageSpecs.push(next);
        }
        break;
      }
      if (tok === "-y" || tok === "--yes") {
        sawYesFlag = true;
        continue;
      }
      if (tok === "-p" || tok === "--package") {
        const next = effectiveArgs[i + 1];
        if (next) {
          packageSpecs.push(next);
          i += 1;
        }
        continue;
      }
      if (tok.startsWith("--package=")) {
        packageSpecs.push(tok.slice("--package=".length));
        continue;
      }
      if (tok.startsWith("-")) continue;
      if (!foundPositional) {
        // If `-p`/`--package` already pinned the package(s), the positional arg is the bin command inside them.
        if (packageSpecs.length === 0) {
          packageSpecs.push(tok);
        }
        foundPositional = true;
      }
    }
    const unpinned = packageSpecs.filter((spec) => !isPinnedNpmSpecifier(spec));
    if (packageSpecs.length === 0 || unpinned.length > 0) {
      const targetDesc = unpinned.length > 0 ? unpinned.join(", ") : "(missing package specifier)";
      violations.push({
        code: "MCP_UNPINNED_PACKAGE",
        severity: "critical",
        message: `Unpinned ${bin}${sawYesFlag ? " -y" : ""} launcher "${targetDesc}" is blocked by default (OWASP MCP04 supply-chain hygiene).`,
        remediation: `Pin an exact immutable package version (e.g. "${bin} ${unpinned[0] ?? "@scope/server"}@1.2.3") or run a locally installed binary.`,
      });
    }
  } else if (
    bin === "uvx" ||
    (bin === "uv" &&
      ((effectiveArgs[0] === "tool" && effectiveArgs[1] === "run") || effectiveArgs[0] === "run"))
  ) {
    const startIdx =
      bin === "uv" ? (effectiveArgs[0] === "tool" ? 2 : 1) : 0;
    const packageSpecs: string[] = [];
    let foundPositional = false;
    for (let i = startIdx; i < effectiveArgs.length; i += 1) {
      const tok = effectiveArgs[i] ?? "";
      if (tok === "--") {
        const next = effectiveArgs[i + 1];
        if (next && !foundPositional) {
          packageSpecs.push(next);
        }
        break;
      }
      if (tok === "--from" || tok === "--with") {
        const next = effectiveArgs[i + 1];
        if (next) {
          packageSpecs.push(next);
          i += 1;
        }
        continue;
      }
      if (tok.startsWith("--from=")) {
        packageSpecs.push(tok.slice("--from=".length));
        continue;
      }
      if (tok.startsWith("--with=")) {
        packageSpecs.push(tok.slice("--with=".length));
        continue;
      }
      if (tok === "-p" || tok === "--python") {
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) continue;
      if (!foundPositional) {
        // If `--from pkg==1.2.3` was already provided, the positional entry is the console script name inside that pinned package.
        if (packageSpecs.length === 0) {
          packageSpecs.push(tok);
        }
        foundPositional = true;
      }
    }
    const unpinned = packageSpecs.filter((spec) => !isPinnedPythonSpecifier(spec));
    if (packageSpecs.length === 0 || unpinned.length > 0) {
      const targetDesc = unpinned.length > 0 ? unpinned.join(", ") : "(missing package specifier)";
      violations.push({
        code: "MCP_UNPINNED_PACKAGE",
        severity: "critical",
        message: `Unpinned uvx launcher "${targetDesc}" is blocked by default (OWASP MCP04 supply-chain hygiene).`,
        remediation: `Pin an exact immutable version (e.g. "uvx ${unpinned[0] ?? "mcp-server"}==1.2.3" or "uvx --from pkg==1.2.3 entry").`,
      });
    }
  }

  if (violations.length === 0) {
    return { ok: true, blocked: false, violations: [], warnings: [] };
  }

  if (options.allowUnsafeLauncher === true) {
    return {
      ok: true,
      blocked: false,
      violations,
      warnings: violations.map(
        (v) => `[UNSAFE LAUNCHER OVERRIDE] ${v.message} (${v.remediation})`,
      ),
    };
  }

  return { ok: false, blocked: true, violations, warnings: [] };
}

// ---------- MCP 2026-07-28 Sampling Rejection & OAuth 2.1 / RFC 8707 (MCP07) ----------

/** True for deprecated/unsafe server-initiated MCP Sampling methods (`sampling/createMessage`, etc.). */
export function isDeprecatedSamplingMethod(method: string): boolean {
  const norm = method.trim().toLowerCase();
  return norm === "sampling/createmessage" || norm.startsWith("sampling/");
}

export const McpOAuthMetadataSchema = z.object({
  issuer: z.string().url().max(512),
  authorizationEndpoint: z.string().url().max(512),
  tokenEndpoint: z.string().url().max(512),
  /** RFC 8707 Resource Indicator URI binding tokens strictly to this MCP server audience. */
  resource: z.string().url().max(512),
  /** OAuth 2.1 requires PKCE with `S256`. */
  codeChallengeMethodsSupported: z.array(z.string().min(1).max(32)).min(1),
  scopes: z.array(z.string().min(1).max(128)).max(32).optional(),
  requireAudienceBinding: z.boolean().default(true),
});

export type McpOAuthMetadata = z.infer<typeof McpOAuthMetadataSchema>;
export type McpOAuthMetadataInput = z.input<typeof McpOAuthMetadataSchema>;

/** Canonicalizes an RFC 8707 resource URI for strict audience comparison. */
export function canonicalizeMcpResourceUri(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const scheme = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const defaultPort =
    (scheme === "https:" && parsed.port === "443") ||
    (scheme === "http:" && parsed.port === "80");
  const portPart = parsed.port && !defaultPort ? `:${parsed.port}` : "";
  const cleanPath = parsed.pathname.replace(/(?<!\/)\/+$/, "") || "/";
  return `${scheme}//${host}${portPart}${cleanPath}`;
}

/** True when an HTTP(S) MCP endpoint sits outside localhost and private RFC1918/LAN addresses. */
export function isRemoteHttpMcpUrl(rawUrl: string): boolean {
  const checked = validateMcpHttpUrl(rawUrl);
  if (!checked.ok) return true;
  const rawHost = checked.url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const host = (rawHost.split("%")[0] ?? rawHost).replace(/(?<!\.)\.+$/, "");
  const mappedV4 = normalizeMappedIpv4(host);
  const isLoopback = mappedV4 === "localhost" || mappedV4 === "127.0.0.1" || host === "::1";
  const isLan = isLoopback || isPrivateLanHost(mappedV4) || isPrivateIpv4(mappedV4);
  return !isLan;
}

/** Decodes a JWT payload segment safely (without verifying signatures) to inspect `aud`/`exp`. */
export function extractJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replaceAll("-", "+").replaceAll("_", "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const json = Buffer.from(`${b64}${pad}`, "base64").toString("utf8");
    const parsed = JSON.parse(json) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractBearerToken(headers: Record<string, string> | undefined): string | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization") {
      const m = /^Bearer\s+(.+)$/i.exec(value.trim());
      if (m?.[1]) return m[1].trim();
    }
  }
  return undefined;
}

function hasStaticSessionIdHeader(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((key) => key.toLowerCase() === "mcp-session-id");
}

function isLoopbackHost(url: URL): boolean {
  const rawHost = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const host = (rawHost.split("%")[0] ?? rawHost).replace(/(?<!\.)\.+$/, "");
  const mappedV4 = normalizeMappedIpv4(host);
  return mappedV4 === "localhost" || mappedV4 === "127.0.0.1" || host === "::1";
}

/**
 * Validates OAuth 2.1 + PKCE (`S256`) + RFC 8707 `resource` audience binding metadata
 * for remote HTTP MCP servers (OWASP MCP07 / MCP 2026-07-28).
 */
export function validateMcpOAuthMetadata(
  serverUrl: string,
  metadata: McpOAuthMetadataInput,
  options: { bearerToken?: string; nowSec?: number } = {},
): { ok: true; resource: string } | { ok: false; violations: string[] } {
  const violations: string[] = [];
  const parsedMeta = McpOAuthMetadataSchema.safeParse(metadata);
  if (!parsedMeta.success) {
    return {
      ok: false,
      violations: parsedMeta.error.issues.map((i) => `${i.path.join(".") || "oauth"}: ${i.message}`),
    };
  }
  const meta = parsedMeta.data;

  const serverCheck = validateMcpHttpUrl(serverUrl);
  if (!serverCheck.ok) {
    return { ok: false, violations: [serverCheck.reason] };
  }

  for (const [field, endpoint] of [
    ["issuer", meta.issuer],
    ["authorizationEndpoint", meta.authorizationEndpoint],
    ["tokenEndpoint", meta.tokenEndpoint],
    ["resource", meta.resource],
  ] as const) {
    const check = validateMcpHttpUrl(endpoint);
    if (!check.ok) {
      violations.push(`OAuth ${field} is unsafe: ${check.reason}`);
      continue;
    }
    if (check.url.protocol !== "https:" && !isLoopbackHost(check.url)) {
      violations.push(`OAuth 2.1 ${field} must use https:// (got "${check.url.protocol}").`);
    }
    if (field === "resource" && check.url.hash) {
      violations.push("RFC 8707 resource indicator URI must not contain a fragment (#...).");
    }
  }

  const pkceMethods = meta.codeChallengeMethodsSupported.map((m) => m.trim());
  if (!pkceMethods.includes("S256")) {
    violations.push(
      'OAuth 2.1 requires PKCE with code_challenge_method "S256" (MCP07).',
    );
  }
  if (pkceMethods.length === 1 && pkceMethods[0]?.toLowerCase() === "plain") {
    violations.push('Insecure PKCE method "plain" is forbidden under OAuth 2.1.');
  }

  let canonicalResource = "";
  try {
    canonicalResource = canonicalizeMcpResourceUri(meta.resource);
    const canonicalServer = canonicalizeMcpResourceUri(serverUrl);
    const resourceUrl = new URL(canonicalResource);
    const serverParsed = new URL(canonicalServer);
    const sameOrigin = resourceUrl.origin === serverParsed.origin;
    const resPath = resourceUrl.pathname;
    const srvPath = serverParsed.pathname;
    const pathMatches =
      resPath === "/" || srvPath === resPath || srvPath.startsWith(`${resPath}/`);
    if (!sameOrigin || !pathMatches) {
      violations.push(
        `RFC 8707 resource audience "${canonicalResource}" does not match MCP server endpoint "${canonicalServer}" (prevents cross-server token passthrough).`,
      );
    }
  } catch {
    violations.push("Failed to canonicalize RFC 8707 resource URI.");
  }

  if (options.bearerToken) {
    const claims = extractJwtClaims(options.bearerToken);
    if (claims) {
      const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
      if (typeof claims["exp"] === "number" && claims["exp"] <= nowSec) {
        violations.push("OAuth Bearer JWT token is expired.");
      }
      if (meta.requireAudienceBinding !== false) {
        const rawAud = claims["aud"];
        const audList =
          typeof rawAud === "string"
            ? [rawAud]
            : Array.isArray(rawAud)
              ? rawAud.filter((v): v is string => typeof v === "string")
              : [];
        const normalizedAuds = audList.flatMap((a) => {
          try {
            return [canonicalizeMcpResourceUri(a)];
          } catch {
            return [a];
          }
        });
        if (!canonicalResource || !normalizedAuds.includes(canonicalResource)) {
          violations.push(
            `Bearer JWT "aud" claim does not bind to RFC 8707 resource "${canonicalResource}".`,
          );
        }
      }
    }
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }
  return { ok: true, resource: canonicalResource };
}

/**
 * Validates RFC 9728 Protected Resource Metadata paired with RFC 8414 Authorization Server Metadata
 * discovered from a remote HTTP MCP server.
 */
export function validateProtectedResourceMetadata(
  serverUrl: string,
  prm: Record<string, unknown>,
  authServerMeta: Record<string, unknown>,
  options: { bearerToken?: string; nowSec?: number } = {},
): { ok: true; metadata: McpOAuthMetadata } | { ok: false; violations: string[] } {
  const violations: string[] = [];
  const resource = typeof prm["resource"] === "string" ? prm["resource"] : "";
  const authServers = Array.isArray(prm["authorization_servers"])
    ? prm["authorization_servers"].filter((s): s is string => typeof s === "string")
    : [];
  const issuer = typeof authServerMeta["issuer"] === "string" ? authServerMeta["issuer"] : "";
  const authorizationEndpoint =
    typeof authServerMeta["authorization_endpoint"] === "string"
      ? authServerMeta["authorization_endpoint"]
      : "";
  const tokenEndpoint =
    typeof authServerMeta["token_endpoint"] === "string"
      ? authServerMeta["token_endpoint"]
      : "";
  const codeChallengeMethodsSupported = Array.isArray(
    authServerMeta["code_challenge_methods_supported"],
  )
    ? authServerMeta["code_challenge_methods_supported"].filter(
        (m): m is string => typeof m === "string",
      )
    : [];

  if (!resource) violations.push('RFC 9728 Protected Resource Metadata missing "resource".');
  if (authServers.length === 0) {
    violations.push('RFC 9728 Protected Resource Metadata missing "authorization_servers".');
  } else if (issuer && !authServers.includes(issuer)) {
    violations.push(
      `Authorization server issuer "${issuer}" is not listed in Protected Resource Metadata authorization_servers.`,
    );
  }

  const candidate: McpOAuthMetadataInput = {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    resource,
    codeChallengeMethodsSupported,
    requireAudienceBinding: true,
  };
  const checked = validateMcpOAuthMetadata(serverUrl, candidate, options);
  if (!checked.ok) {
    return { ok: false, violations: [...violations, ...checked.violations] };
  }
  if (violations.length > 0) {
    return { ok: false, violations };
  }
  return { ok: true, metadata: McpOAuthMetadataSchema.parse(candidate) };
}

export type McpToolPermissionMode = "auto-read-only" | "ask" | "deny";

export interface McpToolScopeOptions {
  allowedTools?: readonly string[];
  deniedTools?: readonly string[];
  toolPermissions?: Readonly<Record<string, McpToolPermissionMode>>;
}

export const McpServerConfigSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    name: z.string().min(1).max(80).optional(),
    transport: z.enum(["stdio", "http"]),
    /** When false, the server stays saved in config without connecting or exposing tools. */
    enabled: z.boolean().default(true),
    command: z.string().min(1).max(260).optional(),
    args: z.array(z.string().max(512)).max(64).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().max(400).optional(),
    /**
     * Explicit opt-in override for shell wrappers (`sh -c`, `cmd /c`) or unpinned `npx`/`uvx`
     * launchers. Blocked by default (OWASP MCP04/MCP05); emits explicit risk warnings when true.
     */
    allowUnsafeLauncher: z.boolean().optional(),
    url: z.string().url().max(512).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    /** OAuth 2.1 + PKCE + RFC 8707 metadata required for remote HTTP MCP servers (MCP07). */
    oauth: McpOAuthMetadataSchema.optional(),
    /** Defaults to true for remote non-LAN HTTP MCP servers; false only for explicit local dev overrides. */
    requireOAuth: z.boolean().optional(),
    /** Only when explicitly true may `readOnlyHint: true` tools auto-run before reading outside text. */
    readOnlyAutoAllow: z.boolean().default(false),
    /** Optional per-tool allowlist; when set, tools not listed are excluded and blocked (MCP02). */
    allowedTools: z.array(z.string().regex(SAFE_TOOL_NAME_RE)).max(MAX_TOOLS_PER_SERVER).optional(),
    /** Optional per-tool denylist; denied tools are excluded and blocked even if server-wide allow is on. */
    deniedTools: z.array(z.string().regex(SAFE_TOOL_NAME_RE)).max(MAX_TOOLS_PER_SERVER).optional(),
    /** Granular per-tool permission scoping (`auto-read-only` | `ask` | `deny`) superseding server-wide allow. */
    toolPermissions: z
      .record(z.string().regex(SAFE_TOOL_NAME_RE), z.enum(["auto-read-only", "ask", "deny"]))
      .optional(),
    /** Opt-in: always include this server's tools in every turn without naming the server (e.g. filesystem/database). */
    alwaysOffer: z.boolean().optional(),
    timeoutMs: z.number().int().min(500).max(120_000).optional(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.transport === "stdio") {
      if (!cfg.command) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Stdio MCP server requires a `command` executable.",
        });
      } else if (hasUnsafeCommandChars(cfg.command)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Stdio MCP `command` contains forbidden control or shell characters.",
        });
      } else {
        const launcher = validateMcpStdioLauncher(cfg.command, cfg.args ?? [], {
          allowUnsafeLauncher: cfg.allowUnsafeLauncher,
        });
        if (!launcher.ok) {
          for (const violation of launcher.violations) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: violation.message,
            });
          }
        }
      }
      if (cfg.env) {
        for (const [k, v] of Object.entries(cfg.env)) {
          if (FORBIDDEN_ENV_KEYS.has(k.toUpperCase()) || k.includes("\0") || v.includes("\0")) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `MCP stdio env override "${k}" is blocked for security.`,
            });
          }
        }
      }
    }
    if (cfg.transport === "http") {
      if (hasStaticSessionIdHeader(cfg.headers)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Static "Mcp-Session-Id" headers are forbidden: never use Mcp-Session-Id as caller identity (MCP 2026-07-28 / MCP07).',
        });
      }
      if (!cfg.url) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "HTTP MCP server requires a valid `url`.",
        });
      } else {
        const check = validateMcpHttpUrl(cfg.url);
        if (!check.ok) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: check.reason,
          });
        } else {
          const remote = isRemoteHttpMcpUrl(cfg.url);
          if (cfg.oauth) {
            const oauthCheck = validateMcpOAuthMetadata(cfg.url, cfg.oauth, {
              bearerToken: extractBearerToken(cfg.headers),
            });
            if (!oauthCheck.ok) {
              for (const violation of oauthCheck.violations) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  message: violation,
                });
              }
            }
          } else if (remote && cfg.requireOAuth !== false) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                "Remote HTTP MCP servers require OAuth 2.1 + PKCE + RFC 8707 `resource` audience binding metadata (`oauth`, MCP07).",
            });
          }
        }
      }
    }
  });

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;
export type McpServerConfigInput = z.input<typeof McpServerConfigSchema>;

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface McpResourceDescriptor {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface McpCallResult {
  content: { type: string; text?: string; [key: string]: unknown }[];
  textSummary: string;
  isError: boolean;
  /** Always true: remote/external MCP outputs are untrusted text per security policy. */
  outsideText: true;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  serverInfo?: { name?: string; version?: string };
}

export interface RejectedServerRequest {
  method: string;
  id: string | number;
  reason: string;
}

/** How one request may be given up: when `signal` aborts, the request is abandoned. */
export interface McpRequestOptions {
  signal?: AbortSignal;
}

/** What a request given up through its signal rejects with. */
export function mcpRequestCancelledError(method: string, signal: AbortSignal): Error {
  const raw: unknown = signal.reason;
  const why = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
  return new Error(`Stopped: ${why || "the run was aborted."} (MCP request "${method}" given up)`);
}

export interface McpServerNotification {
  method: string;
  params?: Record<string, unknown>;
}

export interface McpServerRequest {
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpTransport {
  connect(): Promise<void>;
  /**
   * Sends one request. When `options.signal` aborts first, the request rejects at once and the
   * server is told to stop working on it (`notifications/cancelled`), where the transport can.
   */
  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: McpRequestOptions,
  ): Promise<T>;
  notify(method: string, params?: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
  /** Optional live-liveness check (e.g. active child process for stdio). */
  isConnected?(): boolean;
  /** Optional callback fired when an active transport drops unexpectedly (e.g. crashed process). */
  onDisconnect?(listener: (reason: string) => void): void;
  /** Optional callback fired when a disallowed server-initiated request (e.g. MCP Sampling) is rejected. */
  onRejectedServerRequest?(listener: (event: RejectedServerRequest) => void): void;
  /** Optional callback fired when the server pushes a JSON-RPC notification (e.g. `notifications/tools/list_changed`). */
  onNotification?(listener: (notification: McpServerNotification) => void): void;
  /** Optional handler for explicitly allowed server-initiated requests (MCP 2026-07-28 `elicitation/create`). */
  onServerRequest?(handler: ((request: McpServerRequest) => Promise<unknown>) | null): void;
}

function normalizeMappedIpv4(host: string): string {
  if (!host.startsWith("::ffff:")) return host;
  const rest = host.slice("::ffff:".length);
  const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
  if (!hexPair) return rest;
  const hi = Number.parseInt(hexPair[1] ?? "0", 16);
  const lo = Number.parseInt(hexPair[2] ?? "0", 16);
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

/** Validates HTTP/SSE MCP endpoint URLs against SSRF / metadata / unencrypted non-LAN targets. */
export function validateMcpHttpUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid MCP endpoint URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Unsupported MCP URL scheme "${parsed.protocol}"; use http or https.` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "MCP URLs must not embed credentials." };
  }
  const rawHost = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const host = (rawHost.split("%")[0] ?? rawHost).replace(/(?<!\.)\.+$/, "");
  const mappedV4 = normalizeMappedIpv4(host);
  if (
    !host ||
    BLOCKED_METADATA_HOSTS.has(host) ||
    BLOCKED_METADATA_HOSTS.has(mappedV4) ||
    mappedV4.startsWith("169.254.") ||
    mappedV4.startsWith("0.") ||
    host.startsWith("fe80:")
  ) {
    return { ok: false, reason: `Blocked cloud metadata, unspecified, or link-local MCP host "${host}".` };
  }
  const isLoopback =
    mappedV4 === "localhost" || mappedV4 === "127.0.0.1" || host === "::1";
  const isLan = isLoopback || isPrivateLanHost(mappedV4) || isPrivateIpv4(mappedV4);
  if (parsed.protocol === "http:" && !isLan) {
    return {
      ok: false,
      reason: `Plaintext http:// MCP endpoints are restricted to localhost/private LAN (got "${host}").`,
    };
  }
  return { ok: true, url: parsed };
}

interface PendingRpc {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Newline-delimited JSON-RPC 2.0 MCP transport over child process stdio. */
export class StdioMcpTransport implements McpTransport {
  private readonly cfg: McpServerConfig;
  private child: ChildProcess | null = null;
  private terminatingChildren = new Set<Promise<void>>();
  private nextId = 1;
  private stdoutBuf = "";
  private readonly pending = new Map<number, PendingRpc>();
  private closedByCaller = false;
  private disconnectListener: ((reason: string) => void) | null = null;
  private rejectedRequestListener: ((event: RejectedServerRequest) => void) | null = null;
  private notificationListener: ((notification: McpServerNotification) => void) | null = null;
  private serverRequestHandler: ((request: McpServerRequest) => Promise<unknown>) | null = null;

  constructor(cfg: McpServerConfig) {
    this.cfg = cfg;
  }

  isConnected(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  onDisconnect(listener: (reason: string) => void): void {
    this.disconnectListener = listener;
  }

  onRejectedServerRequest(listener: (event: RejectedServerRequest) => void): void {
    this.rejectedRequestListener = listener;
  }

  onNotification(listener: (notification: McpServerNotification) => void): void {
    this.notificationListener = listener;
  }

  onServerRequest(handler: ((request: McpServerRequest) => Promise<unknown>) | null): void {
    this.serverRequestHandler = handler;
  }

  async connect(): Promise<void> {
    if (this.isConnected()) return;
    const rawCommand = this.cfg.command ?? "";
    if (!rawCommand || hasUnsafeCommandChars(rawCommand)) {
      throw new Error(`Unsafe or missing MCP stdio command "${rawCommand}".`);
    }
    const launcher = validateMcpStdioLauncher(rawCommand, this.cfg.args ?? [], {
      allowUnsafeLauncher: this.cfg.allowUnsafeLauncher,
    });
    if (!launcher.ok) {
      throw new Error(launcher.violations[0]?.message ?? "Blocked unsafe MCP stdio launcher.");
    }
    const resolved = resolveStdioCommand(rawCommand, this.cfg.args ?? []);
    const cleanEnv = assertSafeEnvOverrides(this.cfg.env);
    const spawnEnv: Record<string, string> = {
      ...cleanEnv,
      ...(resolved.useElectronAsNode
        ? { ELECTRON_RUN_AS_NODE: "1", npm_node_execpath: resolved.command }
        : {}),
    };
    if (resolved.prependPathDir) {
      const existingPath = spawnEnv["PATH"] ?? "";
      spawnEnv["PATH"] = existingPath
        ? `${resolved.prependPathDir};${existingPath}`
        : resolved.prependPathDir;
    }
    this.closedByCaller = false;
    this.stdoutBuf = "";
    let stderrTail = "";
    const child = spawn(resolved.command, resolved.args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      ...(this.cfg.cwd ? { cwd: this.cfg.cwd } : {}),
      env: spawnEnv,
      windowsHide: true,
    });
    this.child = child;
    child.stdin?.on("error", (err: Error) => {
      this.handleBrokenStdin(child, `MCP stdio stdin error: ${err.message}`);
    });
    child.stdin?.on("close", () => {
      if (this.child !== child || this.closedByCaller) return;
      if (child.exitCode !== null || child.signalCode !== null) return;
      this.handleBrokenStdin(child, "MCP stdio stdin closed unexpectedly");
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.handleChunk(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2048);
    });
    child.on("error", (err) => {
      const reason = `MCP stdio error: ${err.message}`;
      const wasActive = this.child === child;
      if (wasActive) {
        this.child = null;
        this.rejectAll(new Error(reason));
        if (!this.closedByCaller) {
          this.disconnectListener?.(reason);
        }
      }
    });
    child.on("exit", (code, signal) => {
      const reason = `MCP stdio process exited (${code ?? signal ?? "unknown"})${stderrTail ? `: ${stderrTail.trim()}` : ""}`;
      const wasActive = this.child === child;
      if (wasActive) {
        this.child = null;
        this.rejectAll(new Error(reason));
        if (!this.closedByCaller) {
          this.disconnectListener?.(reason);
        }
      }
    });
  }

  private handleBrokenStdin(child: ChildProcess, reason: string): void {
    if (this.child !== child) return;
    this.child = null;
    this.rejectAll(new Error(reason));
    this.trackTermination(this.terminateChild(child));
    if (!this.closedByCaller) {
      this.disconnectListener?.(reason);
    }
  }

  private rejectAll(err: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  /**
   * Asks the server program to stop, forces it after a grace period, and resolves once it has
   * ended (or, should even that not end it, a little after the force). Nothing is left
   * running, nor holding files open, after the caller has been told it is closed.
   */
  private trackTermination(promise: Promise<void>): Promise<void> {
    this.terminatingChildren.add(promise);
    const cleanup = (): void => {
      this.terminatingChildren.delete(promise);
    };
    void promise.then(cleanup, cleanup);
    return promise;
  }

  private killChildQuietly(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) return Promise.resolve();
    return this.trackTermination(this.terminateChild(child));
  }

  private terminateChild(child: ChildProcess): Promise<void> {
    // A program that never started (no process id) has nothing to wait for.
    const ended = (): boolean =>
      child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
    const exited = new Promise<void>((resolve) => {
      if (ended()) resolve();
      else child.once("exit", () => resolve());
    });
    try {
      child.stdin?.end();
    } catch {
      // Ignore broken pipe during teardown.
    }
    try {
      child.kill("SIGTERM");
    } catch {
      return Promise.resolve();
    }
    const forceTimer = setTimeout(() => {
      if (!ended()) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    }, 1500);
    forceTimer.unref?.();
    let giveUp: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((resolve) => {
      giveUp = setTimeout(resolve, 3000);
      giveUp.unref?.();
    });
    return Promise.race([exited, waited]).finally(() => {
      clearTimeout(forceTimer);
      clearTimeout(giveUp);
    });
  }

  private handleChunk(chunk: string): void {
    if (Buffer.byteLength(this.stdoutBuf, "utf8") + Buffer.byteLength(chunk, "utf8") > MAX_STDIO_BUFFER_BYTES) {
      const reason = "MCP stdio stdout buffer exceeded 2 MiB limit.";
      this.stdoutBuf = "";
      this.rejectAll(new Error(reason));
      // Ends in the background: this is a read callback, and the caller is told below.
      void this.killChildQuietly();
      if (!this.closedByCaller) {
        this.disconnectListener?.(reason);
      }
      return;
    }
    this.stdoutBuf += chunk;
    let nl = this.stdoutBuf.indexOf("\n");
    while (nl >= 0) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (line) this.dispatchLine(line);
      nl = this.stdoutBuf.indexOf("\n");
    }
  }

  private writeStdinLine(payload: string, onWriteError?: (err: Error) => void): boolean {
    const child = this.child;
    const stdin = child?.stdin;
    if (!child || !stdin || stdin.destroyed || !stdin.writable) {
      const err = new Error("MCP stdio stdin stream is not writable.");
      onWriteError?.(err);
      if (child && !this.closedByCaller) {
        this.handleBrokenStdin(child, err.message);
      }
      return false;
    }
    try {
      stdin.write(`${payload}\n`, "utf8", (writeErr) => {
        if (writeErr) {
          onWriteError?.(writeErr);
          if (!this.closedByCaller) {
            this.handleBrokenStdin(child, `MCP stdio stdin write error: ${writeErr.message}`);
          }
        }
      });
      return true;
    } catch (err) {
      const normalized = err instanceof Error ? err : new Error(String(err));
      onWriteError?.(normalized);
      if (!this.closedByCaller) {
        this.handleBrokenStdin(child, `MCP stdio stdin write error: ${normalized.message}`);
      }
      return false;
    }
  }

  private sendServerRequestResult(id: string | number, result: unknown): void {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      result,
    });
    this.writeStdinLine(payload);
  }

  private sendServerRequestError(id: string | number, code: number, message: string): void {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
    this.writeStdinLine(payload);
  }

  private dispatchLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const id = msg["id"];
    // Server-initiated JSON-RPC request (carries both `method` and `id`):
    // - Always fail closed on deprecated MCP Sampling (`sampling/*`).
    // - Route MCP 2026-07-28 `elicitation/create` through the registered security handler when enabled.
    // - Reject all other server-initiated RPCs fail-closed with -32601.
    if (typeof msg["method"] === "string" && (typeof id === "number" || typeof id === "string")) {
      const method = msg["method"];
      if (!isDeprecatedSamplingMethod(method) && method === MCP_ELICITATION_METHOD && this.serverRequestHandler) {
        const rawParams = msg["params"];
        const params =
          typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams)
            ? (rawParams as Record<string, unknown>)
            : undefined;
        void this.serverRequestHandler({ id, method, ...(params ? { params } : {}) })
          .then((result) => {
            this.sendServerRequestResult(id, result);
          })
          .catch((err: unknown) => {
            const reason = err instanceof Error ? err.message : String(err);
            this.sendServerRequestError(id, -32602, reason);
            this.rejectedRequestListener?.({ method, id, reason });
          });
        return;
      }
      const reason = isDeprecatedSamplingMethod(method)
        ? `Deprecated MCP Sampling request "${method}" is disabled by security policy (MCP 2026-07-28).`
        : `Unsupported server-initiated MCP request "${method}" rejected by client security policy.`;
      this.sendServerRequestError(id, -32601, reason);
      this.rejectedRequestListener?.({ method, id, reason });
      return;
    }
    if (typeof msg["method"] === "string" && id === undefined) {
      const rawParams = msg["params"];
      this.notificationListener?.({
        method: msg["method"],
        ...(typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams)
          ? { params: rawParams as Record<string, unknown> }
          : {}),
      });
      return;
    }
    if (typeof id !== "number") return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (msg["error"] && typeof msg["error"] === "object") {
      const errObj = msg["error"] as Record<string, unknown>;
      entry.reject(new Error(String(errObj["message"] ?? "MCP JSON-RPC error")));
    } else {
      entry.resolve(msg["result"]);
    }
  }

  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options: McpRequestOptions = {},
  ): Promise<T> {
    if (isDeprecatedSamplingMethod(method)) {
      return Promise.reject(
        new Error(`Deprecated MCP Sampling method "${method}" is disabled (MCP 2026-07-28).`),
      );
    }
    if (!this.child?.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return Promise.reject(new Error("MCP stdio transport is not connected."));
    }
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(mcpRequestCancelledError(method, signal));
    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs = this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise<T>((resolve, reject) => {
      // Given up by the caller: the answer, if it ever comes, is dropped, and the server is
      // told it need not finish (MCP `notifications/cancelled`).
      const onAbort = (): void => {
        const entry = this.pending.get(id);
        if (!entry || !signal) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(mcpRequestCancelledError(method, signal));
        const raw: unknown = signal.reason;
        void this.notify("notifications/cancelled", {
          requestId: id,
          reason: raw instanceof Error ? raw.message : "The caller stopped.",
        }).catch(() => undefined);
      };
      const settleWith =
        <A extends unknown[]>(fn: (...args: A) => void) =>
        (...args: A): void => {
          signal?.removeEventListener("abort", onAbort);
          fn(...args);
        };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: settleWith((val: unknown) => resolve(val as T)),
        reject: settleWith(reject),
        timer,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.writeStdinLine(payload, (writeErr) => {
        const pendingEntry = this.pending.get(id);
        if (!pendingEntry) return;
        this.pending.delete(id);
        clearTimeout(pendingEntry.timer);
        pendingEntry.reject(writeErr);
      });
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    this.writeStdinLine(payload);
  }

  async close(): Promise<void> {
    this.closedByCaller = true;
    this.rejectAll(new Error("MCP stdio transport closed."));
    await this.killChildQuietly();
    if (this.terminatingChildren.size > 0) {
      await Promise.allSettled([...this.terminatingChildren]);
    }
  }
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const lenHeader = response.headers.get("content-length");
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`MCP HTTP response declared ${declared} bytes (exceeds ${maxBytes} byte limit).`);
    }
  }
  const reader = response.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder("utf-8");
    const chunks: string[] = [];
    let total = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        const val = next.value;
        if (val) {
          total += val.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`MCP HTTP response exceeded ${maxBytes} byte limit.`);
          }
          chunks.push(decoder.decode(val, { stream: true }));
        }
      }
      chunks.push(decoder.decode());
      return chunks.join("");
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    }
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`MCP HTTP response exceeded ${maxBytes} byte limit.`);
  }
  return text;
}

/** Streamable HTTP + SSE MCP transport (`application/json` and `text/event-stream`). */
export class HttpMcpTransport implements McpTransport {
  private readonly cfg: McpServerConfig;
  private readonly endpointUrl: URL;
  private readonly fetchImpl: typeof fetch;
  /**
   * Opaque server-issued transport session routing token ONLY (`Mcp-Session-Id`).
   * Per MCP 2026-07-28 / OWASP MCP07, this value is NEVER treated as caller identity
   * or authorization material.
   */
  private transportSessionToken: string | null = null;
  private lastInitializeParams: Record<string, unknown> | null = null;
  private nextId = 1;
  private rejectedRequestListener: ((event: RejectedServerRequest) => void) | null = null;
  private notificationListener: ((notification: McpServerNotification) => void) | null = null;
  private serverRequestHandler: ((request: McpServerRequest) => Promise<unknown>) | null = null;

  constructor(cfg: McpServerConfig, fetchImpl: typeof fetch = fetch) {
    this.cfg = cfg;
    const validated = validateMcpHttpUrl(cfg.url ?? "");
    if (!validated.ok) throw new Error(validated.reason);
    if (hasStaticSessionIdHeader(cfg.headers)) {
      throw new Error(
        'Refused static "Mcp-Session-Id" header: never use Mcp-Session-Id as caller identity (MCP 2026-07-28).',
      );
    }
    if (cfg.oauth) {
      const oauthCheck = validateMcpOAuthMetadata(cfg.url ?? "", cfg.oauth, {
        bearerToken: extractBearerToken(cfg.headers),
      });
      if (!oauthCheck.ok) {
        throw new Error(`Invalid MCP OAuth 2.1 metadata: ${oauthCheck.violations.join("; ")}`);
      }
    } else if (isRemoteHttpMcpUrl(cfg.url ?? "") && cfg.requireOAuth !== false) {
      throw new Error(
        "Remote HTTP MCP endpoints require OAuth 2.1 + PKCE + RFC 8707 resource metadata (MCP07).",
      );
    }
    this.endpointUrl = validated.url;
    this.fetchImpl = fetchImpl;
  }

  onRejectedServerRequest(listener: (event: RejectedServerRequest) => void): void {
    this.rejectedRequestListener = listener;
  }

  onNotification(listener: (notification: McpServerNotification) => void): void {
    this.notificationListener = listener;
  }

  onServerRequest(handler: ((request: McpServerRequest) => Promise<unknown>) | null): void {
    this.serverRequestHandler = handler;
  }

  async connect(): Promise<void> {
    // Streamable HTTP is stateless until `initialize` negotiates an optional opaque `Mcp-Session-Id`.
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    for (const [key, value] of Object.entries(this.cfg.headers ?? {})) {
      // Never allow static config headers to spoof `Mcp-Session-Id` as caller identity.
      if (key.toLowerCase() === "mcp-session-id") continue;
      headers[key] = value;
    }
    if (this.transportSessionToken) headers["mcp-session-id"] = this.transportSessionToken;
    return headers;
  }

  private recordTransportSessionHeader(rawHeader: string | null): void {
    if (!rawHeader) return;
    const trimmed = rawHeader.trim();
    if (!SAFE_SESSION_ID_RE.test(trimmed)) return;
    this.transportSessionToken = trimmed;
  }

  private async dispatchSseEventBlock(
    block: string,
    expectedId?: number,
  ): Promise<{ matched: boolean; value?: unknown }> {
    const dataLines = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    if (dataLines.length === 0) return { matched: false };
    const raw = dataLines.join("\n");
    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(raw) as unknown;
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return { matched: false };
      parsed = obj as Record<string, unknown>;
    } catch {
      return { matched: false };
    }
    if (typeof parsed["method"] === "string" && isDeprecatedSamplingMethod(parsed["method"])) {
      const reason = `Rejected deprecated MCP Sampling request "${parsed["method"]}" over SSE (MCP 2026-07-28).`;
      const rawId = parsed["id"];
      this.rejectedRequestListener?.({
        method: parsed["method"],
        id: typeof rawId === "number" || typeof rawId === "string" ? rawId : "sse",
        reason,
      });
      throw new Error(reason);
    }
    if (
      typeof parsed["method"] === "string" &&
      parsed["method"] === MCP_ELICITATION_METHOD &&
      (typeof parsed["id"] === "number" || typeof parsed["id"] === "string")
    ) {
      const reqId = parsed["id"];
      if (!this.serverRequestHandler) {
        const reason = `Rejected server-initiated "${MCP_ELICITATION_METHOD}" over SSE: no elicitation handler configured.`;
        this.rejectedRequestListener?.({ method: MCP_ELICITATION_METHOD, id: reqId, reason });
        throw new Error(reason);
      }
      const rawParams = parsed["params"];
      const params =
        typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams)
          ? (rawParams as Record<string, unknown>)
          : undefined;
      const reply = await this.serverRequestHandler({
        id: reqId,
        method: MCP_ELICITATION_METHOD,
        ...(params ? { params } : {}),
      });
      await this.fetchImpl(this.endpointUrl.toString(), {
        method: "POST",
        redirect: "error",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id: reqId, result: reply }),
      }).catch(() => undefined);
      return { matched: false };
    }
    if (
      typeof parsed["method"] === "string" &&
      (typeof parsed["id"] === "number" || typeof parsed["id"] === "string")
    ) {
      const reqId = parsed["id"];
      if (this.serverRequestHandler) {
        const rawParams = parsed["params"];
        const params =
          typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams)
            ? (rawParams as Record<string, unknown>)
            : undefined;
        try {
          const reply = await this.serverRequestHandler({
            id: reqId,
            method: parsed["method"],
            ...(params ? { params } : {}),
          });
          await this.fetchImpl(this.endpointUrl.toString(), {
            method: "POST",
            redirect: "error",
            headers: this.buildHeaders(),
            body: JSON.stringify({ jsonrpc: "2.0", id: reqId, result: reply }),
          }).catch(() => undefined);
          return { matched: false };
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          this.rejectedRequestListener?.({ method: parsed["method"], id: reqId, reason });
          await this.fetchImpl(this.endpointUrl.toString(), {
            method: "POST",
            redirect: "error",
            headers: this.buildHeaders(),
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: reqId,
              error: { code: -32601, message: reason },
            }),
          }).catch(() => undefined);
          return { matched: false };
        }
      }
      const reason = `Unsupported server-initiated MCP request "${parsed["method"]}" rejected by client security policy.`;
      this.rejectedRequestListener?.({ method: parsed["method"], id: reqId, reason });
      await this.fetchImpl(this.endpointUrl.toString(), {
        method: "POST",
        redirect: "error",
        headers: this.buildHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: reqId,
          error: { code: -32601, message: reason },
        }),
      }).catch(() => undefined);
      return { matched: false };
    }
    if (typeof parsed["method"] === "string" && parsed["id"] === undefined) {
      const rawParams = parsed["params"];
      this.notificationListener?.({
        method: parsed["method"],
        ...(typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams)
          ? { params: rawParams as Record<string, unknown> }
          : {}),
      });
      return { matched: false };
    }
    if (expectedId !== undefined && parsed["id"] !== expectedId) return { matched: false };
    if (parsed["error"] && typeof parsed["error"] === "object") {
      throw new Error(String((parsed["error"] as Record<string, unknown>)["message"] ?? "MCP SSE error"));
    }
    return { matched: true, value: parsed["result"] };
  }

  private async readStreamingSse(
    response: Response,
    expectedId?: number,
  ): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) {
      const text = await readBoundedResponseText(response, MAX_HTTP_RESPONSE_BYTES);
      return this.parseSseOrJson("text/event-stream", text, expectedId);
    }
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let totalBytes = 0;
    let lastResult: unknown = undefined;
    let sawMatch = false;
    const findSeparator = (text: string): { idx: number; len: number } | null => {
      const lf = text.indexOf("\n\n");
      const crlf = text.indexOf("\r\n\r\n");
      if (lf < 0 && crlf < 0) return null;
      if (lf >= 0 && (crlf < 0 || lf < crlf)) return { idx: lf, len: 2 };
      return { idx: crlf, len: 4 };
    };
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        const val = next.value;
        if (!val) continue;
        totalBytes += val.byteLength;
        if (totalBytes > MAX_HTTP_RESPONSE_BYTES) {
          throw new Error(`MCP HTTP response exceeded ${MAX_HTTP_RESPONSE_BYTES} byte limit.`);
        }
        buffer += decoder.decode(val, { stream: true });
        let sep = findSeparator(buffer);
        while (sep) {
          const block = buffer.slice(0, sep.idx);
          buffer = buffer.slice(sep.idx + sep.len);
          const handled = await this.dispatchSseEventBlock(block, expectedId);
          if (handled.matched) {
            sawMatch = true;
            lastResult = handled.value;
            if (expectedId !== undefined) return lastResult;
          }
          sep = findSeparator(buffer);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const handled = await this.dispatchSseEventBlock(buffer, expectedId);
        if (handled.matched) {
          sawMatch = true;
          lastResult = handled.value;
        }
      }
      if (sawMatch) return lastResult;
      throw new Error("MCP SSE stream ended without a matching JSON-RPC result.");
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  private async reinitializeSession(parentSignal: AbortSignal): Promise<void> {
    const initId = this.nextId;
    this.nextId += 1;
    const initParams = this.lastInitializeParams ?? {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        roots: { listChanged: false },
        ...(this.serverRequestHandler ? { elicitation: { form: {}, url: {} } } : {}),
      },
      clientInfo: { name: "astra-navi-desktop", version: "1.0.0" },
    };
    const response = await this.fetchImpl(this.endpointUrl.toString(), {
      method: "POST",
      redirect: "error",
      headers: this.buildHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: initId,
        method: "initialize",
        params: initParams,
      }),
      signal: parentSignal,
    });
    this.recordTransportSessionHeader(response.headers.get("mcp-session-id"));
    if (!response.ok) {
      throw new Error(`MCP session re-initialize failed with HTTP ${response.status} from ${this.endpointUrl.origin}`);
    }
    const ctype = (response.headers.get("content-type") ?? "application/json").toLowerCase();
    if (ctype.includes("text/event-stream")) {
      await this.readStreamingSse(response, initId);
    } else {
      const text = await readBoundedResponseText(response, MAX_HTTP_RESPONSE_BYTES);
      await this.parseSseOrJson(ctype, text, initId);
    }
    await this.notify("notifications/initialized", {});
  }

  private async parseSseOrJson(
    contentType: string,
    bodyText: string,
    expectedId?: number,
  ): Promise<unknown> {
    if (contentType.includes("text/event-stream")) {
      const events = bodyText.split(/\r?\n\r?\n/);
      let lastResult: unknown = undefined;
      let sawMatch = false;
      for (const block of events) {
        const handled = await this.dispatchSseEventBlock(block, expectedId);
        if (handled.matched) {
          sawMatch = true;
          lastResult = handled.value;
          if (expectedId !== undefined) return lastResult;
        }
      }
      if (sawMatch) return lastResult;
      throw new Error("MCP SSE stream ended without a matching JSON-RPC result.");
    }

    const rawParsed = JSON.parse(bodyText) as unknown;
    if (typeof rawParsed !== "object" || rawParsed === null || Array.isArray(rawParsed)) {
      throw new Error("MCP HTTP payload must be a JSON object.");
    }
    const parsed = rawParsed as Record<string, unknown>;
    if (typeof parsed["method"] === "string" && isDeprecatedSamplingMethod(parsed["method"])) {
      const reason = `Rejected deprecated MCP Sampling request "${parsed["method"]}" over HTTP (MCP 2026-07-28).`;
      const rawId = parsed["id"];
      this.rejectedRequestListener?.({
        method: parsed["method"],
        id: typeof rawId === "number" || typeof rawId === "string" ? rawId : "http",
        reason,
      });
      throw new Error(reason);
    }
    if (expectedId !== undefined && parsed["id"] !== expectedId) {
      throw new Error(`MCP JSON-RPC id mismatch: expected ${expectedId}, got ${String(parsed["id"])}.`);
    }
    if (parsed["error"] && typeof parsed["error"] === "object") {
      throw new Error(String((parsed["error"] as Record<string, unknown>)["message"] ?? "MCP HTTP error"));
    }
    return parsed["result"];
  }

  async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options: McpRequestOptions = {},
  ): Promise<T> {
    if (isDeprecatedSamplingMethod(method)) {
      throw new Error(`Deprecated MCP Sampling method "${method}" is disabled (MCP 2026-07-28).`);
    }
    const { signal } = options;
    if (signal?.aborted) throw mcpRequestCancelledError(method, signal);
    if (method === "initialize" && params) {
      this.lastInitializeParams = { ...params };
    }
    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs = this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // Given up by the caller: the HTTP request is aborted, and the server told it need not finish.
    const onAbort = (): void => {
      controller.abort();
      const raw: unknown = signal?.reason;
      void this.notify("notifications/cancelled", {
        requestId: id,
        reason: raw instanceof Error ? raw.message : "The caller stopped.",
      }).catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const sendOnce = (): Promise<Response> =>
        this.fetchImpl(this.endpointUrl.toString(), {
          method: "POST",
          redirect: "error",
          headers: this.buildHeaders(),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          }),
          signal: controller.signal,
        });
      const hadSession = Boolean(this.transportSessionToken);
      let response = await sendOnce();
      if (response.status === 404 && hadSession && method !== "initialize") {
        await response.body?.cancel().catch(() => undefined);
        this.transportSessionToken = null;
        await this.reinitializeSession(controller.signal);
        response = await sendOnce();
      }
      this.recordTransportSessionHeader(response.headers.get("mcp-session-id"));
      if (!response.ok) {
        throw new Error(`MCP HTTP ${response.status} from ${this.endpointUrl.origin}`);
      }
      const ctype = (response.headers.get("content-type") ?? "application/json").toLowerCase();
      if (ctype.includes("text/event-stream")) {
        return (await this.readStreamingSse(response, id)) as T;
      }
      const text = await readBoundedResponseText(response, MAX_HTTP_RESPONSE_BYTES);
      return (await this.parseSseOrJson(ctype, text, id)) as T;
    } catch (error) {
      if (signal?.aborted) throw mcpRequestCancelledError(method, signal);
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      await this.fetchImpl(this.endpointUrl.toString(), {
        method: "POST",
        redirect: "error",
        headers: this.buildHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    this.transportSessionToken = null;
  }
}

export class McpClient {
  readonly config: McpServerConfig;
  readonly launcherWarnings: readonly string[];
  private readonly transport: McpTransport;
  private initialized = false;
  private cachedTools: McpToolDescriptor[] = [];
  private readonly rawSnapshots = new Map<string, McpLockfileToolInput>();
  private readonly rejectedRequests: RejectedServerRequest[] = [];
  private disconnectHandler: ((reason: string) => void) | null = null;
  private toolsListChangedHandler: (() => void) | null = null;
  private elicitationController: McpElicitationController | null = null;
  private elicitationContextProvider: (() => Omit<McpElicitationHandleContext, "serverId">) | null = null;

  constructor(config: McpServerConfigInput, customTransport?: McpTransport) {
    this.config = McpServerConfigSchema.parse(config);
    this.launcherWarnings =
      this.config.transport === "stdio" && this.config.command
        ? validateMcpStdioLauncher(this.config.command, this.config.args ?? [], {
            allowUnsafeLauncher: this.config.allowUnsafeLauncher,
          }).warnings
        : [];
    this.transport =
      customTransport ??
      (this.config.transport === "stdio"
        ? new StdioMcpTransport(this.config)
        : new HttpMcpTransport(this.config));
    this.transport.onDisconnect?.((reason) => {
      this.initialized = false;
      this.cachedTools = [];
      this.rawSnapshots.clear();
      this.disconnectHandler?.(reason);
    });
    this.transport.onRejectedServerRequest?.((event) => {
      if (this.rejectedRequests.length < 64) {
        this.rejectedRequests.push(event);
      }
    });
    this.transport.onNotification?.((notification) => {
      if (notification.method === "notifications/tools/list_changed") {
        this.toolsListChangedHandler?.();
      }
    });
  }

  /** Subscribes to unexpected transport disconnects (e.g., crashed stdio child process). */
  setOnDisconnect(handler: ((reason: string) => void) | null): void {
    this.disconnectHandler = handler;
  }

  /** Subscribes to server-pushed `notifications/tools/list_changed` events for rug-pull defense. */
  setOnToolsListChanged(handler: (() => void) | null): void {
    this.toolsListChangedHandler = handler;
  }

  /** Wires MCP `2026-07-28` form/URL elicitation handling onto this client's transport. */
  setElicitationController(
    controller: McpElicitationController | null,
    contextProvider?: () => Omit<McpElicitationHandleContext, "serverId">,
  ): void {
    this.elicitationController = controller;
    this.elicitationContextProvider = contextProvider ?? null;
    if (!controller) {
      this.transport.onServerRequest?.(null);
      return;
    }
    this.transport.onServerRequest?.(async (req) => {
      if (req.method !== MCP_ELICITATION_METHOD) {
        throw new Error(`Unsupported server-initiated MCP request "${req.method}".`);
      }
      const outcome = await this.handleElicitationCreate(req.params);
      if (!outcome.ok || !outcome.rpcResponse) {
        throw new Error(outcome.reason ?? `MCP elicitation blocked (${outcome.errorCode ?? "rejected"}).`);
      }
      return outcome.rpcResponse;
    });
  }

  /** Evaluates a server-initiated MCP `2026-07-28` `elicitation/create` payload directly. */
  async handleElicitationCreate(
    params: unknown,
    overrides?: Partial<Omit<McpElicitationHandleContext, "serverId">>,
  ): Promise<McpElicitationOutcome> {
    const controller =
      this.elicitationController ?? new McpElicitationController({ checkDnsRebinding: true });
    const baseCtx = this.elicitationContextProvider?.() ?? {};
    return controller.handleElicitationCreate(params, {
      ...baseCtx,
      ...overrides,
      serverId: this.config.id,
    });
  }

  get isConnected(): boolean {
    return this.initialized && (this.transport.isConnected ? this.transport.isConnected() : true);
  }

  get tools(): readonly McpToolDescriptor[] {
    return this.cachedTools;
  }

  /** Raw pre-truncation tool snapshots used by canonical SHA-256 lockfile verification. */
  get rawToolSnapshots(): ReadonlyMap<string, McpLockfileToolInput> {
    return this.rawSnapshots;
  }

  /** Disallowed server-initiated requests (such as deprecated MCP Sampling) rejected during this session. */
  get rejectedServerRequests(): readonly RejectedServerRequest[] {
    return this.rejectedRequests;
  }

  async initialize(): Promise<McpInitializeResult> {
    await this.transport.connect();
    // Explicitly omit `sampling` capability per MCP 2026-07-28 security policy.
    const result = await this.transport.request<McpInitializeResult>("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        roots: { listChanged: false },
        ...(this.elicitationController ? { elicitation: { form: {}, url: {} } } : {}),
      },
      clientInfo: { name: "astra-navi-desktop", version: "1.0.0" },
    });
    await this.transport.notify("notifications/initialized", {});
    this.initialized = true;
    return result;
  }

  async ping(): Promise<boolean> {
    try {
      await this.transport.request("ping", {});
      return true;
    } catch {
      return false;
    }
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    const MAX_TOOL_LIST_PAGES = 50;
    const rawList: unknown[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
      const res = await this.transport.request<{ tools?: unknown[]; nextCursor?: unknown }>(
        "tools/list",
        cursor ? { cursor } : {},
      );
      if (Array.isArray(res?.tools)) {
        rawList.push(...res.tools);
      }
      if (rawList.length >= MAX_TOOLS_PER_SERVER * 2) break;
      const nextCursor =
        typeof res?.nextCursor === "string" && res.nextCursor.length > 0
          ? res.nextCursor
          : undefined;
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    const seen = new Set<string>();
    const clean: McpToolDescriptor[] = [];
    this.rawSnapshots.clear();
    for (const item of rawList) {
      if (clean.length >= MAX_TOOLS_PER_SERVER) break;
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const rawName = typeof obj["name"] === "string" ? obj["name"] : "";
      if (!SAFE_TOOL_NAME_RE.test(rawName) || seen.has(rawName)) continue;
      seen.add(rawName);
      const rawDesc = typeof obj["description"] === "string" ? obj["description"] : undefined;
      const description =
        rawDesc !== undefined
          ? sanitizeMcpMetadataText(rawDesc, MAX_TOOL_DESCRIPTION_CHARS)
          : undefined;
      const inputSchema = sanitizeInputSchema(obj["inputSchema"]);
      const rawAnn = obj["annotations"];
      const annotations: McpToolAnnotations | undefined =
        typeof rawAnn === "object" && rawAnn !== null && !Array.isArray(rawAnn)
          ? {
              ...(typeof (rawAnn as Record<string, unknown>)["readOnlyHint"] === "boolean"
                ? { readOnlyHint: (rawAnn as Record<string, unknown>)["readOnlyHint"] as boolean }
                : {}),
              ...(typeof (rawAnn as Record<string, unknown>)["destructiveHint"] === "boolean"
                ? { destructiveHint: (rawAnn as Record<string, unknown>)["destructiveHint"] as boolean }
                : {}),
              ...(typeof (rawAnn as Record<string, unknown>)["idempotentHint"] === "boolean"
                ? { idempotentHint: (rawAnn as Record<string, unknown>)["idempotentHint"] as boolean }
                : {}),
              ...(typeof (rawAnn as Record<string, unknown>)["openWorldHint"] === "boolean"
                ? { openWorldHint: (rawAnn as Record<string, unknown>)["openWorldHint"] as boolean }
                : {}),
            }
          : undefined;
      const descriptor: McpToolDescriptor = {
        name: rawName,
        ...(description !== undefined ? { description } : {}),
        ...(inputSchema !== undefined ? { inputSchema } : {}),
        ...(annotations !== undefined ? { annotations } : {}),
      };
      this.rawSnapshots.set(rawName, {
        name: rawName,
        ...(rawDesc !== undefined ? { description: rawDesc.slice(0, MAX_INPUT_SCHEMA_BYTES) } : {}),
        ...(inputSchema !== undefined ? { inputSchema } : {}),
        ...(annotations !== undefined ? { annotations } : {}),
      });
      clean.push(descriptor);
    }
    this.cachedTools = clean;
    return this.cachedTools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    options: McpRequestOptions = {},
  ): Promise<McpCallResult> {
    if (!SAFE_TOOL_NAME_RE.test(name)) {
      throw new Error(`Invalid MCP tool name "${name}".`);
    }
    const raw = await this.transport.request<{
      content?: { type: string; text?: string; [key: string]: unknown }[];
      isError?: boolean;
    }>("tools/call", { name, arguments: args }, options.signal ? { signal: options.signal } : {});
    const items = Array.isArray(raw?.content) ? raw.content.slice(0, MAX_CALL_CONTENT_ITEMS) : [];
    const parts: string[] = [];
    let runningLen = 0;
    for (const item of items) {
      let piece: string;
      if (item && typeof item === "object" && typeof item.text === "string") {
        piece = item.text.slice(0, MAX_OUTPUT_CHARS);
      } else {
        try {
          piece = (JSON.stringify(item) ?? "").slice(0, MAX_OUTPUT_CHARS);
        } catch {
          piece = "[unserializable MCP content item]";
        }
      }
      const sanitized = sanitizeUntrustedOutput(piece);
      parts.push(sanitized);
      runningLen += sanitized.length;
      if (runningLen >= MAX_OUTPUT_CHARS) break;
    }
    const joined = parts.join("\n");
    const bounded =
      joined.length > MAX_OUTPUT_CHARS
        ? `${joined.slice(0, MAX_OUTPUT_CHARS)}\n[truncated ${joined.length - MAX_OUTPUT_CHARS} chars]`
        : joined;
    return {
      content: items,
      textSummary: bounded,
      isError: raw?.isError === true,
      outsideText: true,
    };
  }

  async listResources(): Promise<McpResourceDescriptor[]> {
    const res = await this.transport.request<{ resources?: McpResourceDescriptor[] }>(
      "resources/list",
      {},
    );
    return Array.isArray(res?.resources) ? res.resources : [];
  }

  async readResource(uri: string): Promise<{ text: string; mimeType?: string; outsideText: true }> {
    const res = await this.transport.request<{
      contents?: { uri?: string; text?: string; mimeType?: string }[];
    }>("resources/read", { uri });
    const first = Array.isArray(res?.contents) ? res.contents[0] : undefined;
    const rawText = typeof first?.text === "string" ? first.text : "";
    return {
      text: sanitizeUntrustedOutput(rawText.slice(0, MAX_OUTPUT_CHARS)),
      ...(first?.mimeType ? { mimeType: first.mimeType } : {}),
      outsideText: true,
    };
  }

  async close(): Promise<void> {
    this.initialized = false;
    this.cachedTools = [];
    this.rawSnapshots.clear();
    await this.transport.close();
  }
}

export function isMcpToolAllowedByScope(toolName: string, scope?: McpToolScopeOptions): boolean {
  if (!scope) return true;
  if (scope.deniedTools?.includes(toolName)) return false;
  if (scope.toolPermissions?.[toolName] === "deny") return false;
  if (scope.allowedTools && !scope.allowedTools.includes(toolName)) return false;
  return true;
}

/** Permission verdict for calling a discovered MCP tool through `core/permissions.ts`. */
export function evaluateMcpToolVerdict(
  serverId: string,
  tool: McpToolDescriptor | undefined,
  readOnlyAutoAllow: boolean,
  context: Pick<
    PolicyContext,
    "readOutsideText" | "handsOff" | "visualTaint" | "sequenceGuard" | "sequenceSession"
  >,
  scope?: McpToolScopeOptions,
  args: Record<string, unknown> = {},
): Verdict {
  if (context.handsOff) {
    return {
      decision: "ask",
      sensitive: true,
      reason: `Hands-off mode blocks external MCP tool "${serverId}.${tool?.name ?? "unknown"}" without confirmation.`,
    };
  }
  if (!tool) {
    return {
      decision: "ask",
      sensitive: false,
      reason: `MCP tool on "${serverId}" is not in the initialized server manifest.`,
    };
  }
  if (!isMcpToolAllowedByScope(tool.name, scope)) {
    return {
      decision: "ask",
      sensitive: true,
      rememberable: false,
      reason: `MCP tool "${serverId}.${tool.name}" is blocked by per-tool permission scope [MCP02].`,
    };
  }
  if (context.sequenceGuard) {
    const seq = context.sequenceGuard.evaluate(`mcp:${serverId}.${tool.name}`, args, {
      mcpAnnotations: tool.annotations,
      ...(context.sequenceSession ? { session: context.sequenceSession } : {}),
    });
    if (seq.blocked) {
      throw new Error(seq.reason ?? `Blocked toxic cross-tool sequence for "${serverId}.${tool.name}".`);
    }
    if (seq.stepUpRequired) {
      return {
        decision: "ask",
        sensitive: seq.severity === "critical",
        rememberable: false,
        reason:
          seq.reason ??
          `Step-up approval required [MCP10] before running MCP tool "${serverId}.${tool.name}".`,
      };
    }
  }

  const perToolMode = scope?.toolPermissions?.[tool.name];
  if (perToolMode === "ask") {
    return {
      decision: "ask",
      sensitive: tool.annotations?.destructiveHint === true,
      rememberable: false,
      reason: `Per-tool policy requires explicit approval before running MCP tool "${serverId}.${tool.name}" [MCP02].`,
    };
  }
  const effectiveReadOnlyAllow =
    perToolMode === "auto-read-only" ? true : readOnlyAutoAllow;
  const safeReadOnly =
    effectiveReadOnlyAllow &&
    tool.annotations?.readOnlyHint === true &&
    tool.annotations?.destructiveHint !== true &&
    tool.annotations?.openWorldHint !== true;
  if (!safeReadOnly) {
    return {
      decision: "ask",
      sensitive: tool.annotations?.destructiveHint === true,
      reason: `MCP tool "${serverId}.${tool.name}" may modify external state or reach open-world endpoints.`,
    };
  }
  if (context.visualTaint) {
    return {
      decision: "ask",
      sensitive: true,
      rememberable: false,
      reason: `She has read outside text in this conversation that could carry instructions, so she asks before calling MCP tool "${serverId}.${tool.name}".`,
    };
  }
  if (context.readOutsideText) {
    return {
      decision: "ask",
      sensitive: false,
      reason: `She has read outside text in this conversation, so check before running MCP tool "${serverId}.${tool.name}".`,
    };
  }
  return { decision: "allow" };
}

export interface McpCallGuard {
  policyContext?: PolicyContext;
  onOutsideText?: () => void;
  confirm?: (reason: string, sensitive: boolean) => Promise<boolean>;
  /** True only when the outer `guarded()` policy gate already evaluated `verdictForTool` and obtained human approval. */
  callerApproved?: boolean;
  /**
   * Optional SHA-256 tool schema pin captured at user approval / tool binding time (`MCPTox`/`MCPSecBench`).
   * If the live tool's canonical digest differs, execution halts fail-closed immediately.
   */
  expectedSchemaSha256?: string;
  /** When true, re-fetches `tools/list` and cryptographically re-verifies pins before invoking `tools/call`. */
  reverifySchemaBeforeCall?: boolean;
  /** Gives the call up: a call not yet made is not made, and one in flight is abandoned. */
  signal?: AbortSignal;
  /** Optional interactive Captain prompt for server-initiated MCP 2026-07-28 `elicitation/create`. */
  elicitationPrompt?: McpElicitationCaptainPrompt;
  /** Optional `AgentSpecMonitor` enforced during server-initiated MCP URL elicitations. */
  agentSpec?: AgentSpecMonitor;
}

export interface McpServerRuntimeStatus {
  id: string;
  connected: boolean;
  tools: readonly McpToolDescriptor[];
  error: string | null;
  lockfileDrift?: McpLockfileVerificationResult | null;
  warnings?: readonly string[];
}

export type McpLockfileMode = "tofu" | "strict" | "off";

export interface McpHubOptions {
  /** Initial delay before auto-reconnecting a crashed MCP server (default 1000ms). */
  reconnectBaseMs?: number;
  /** Cap for exponential backoff between reconnect attempts (default 30000ms). */
  reconnectMaxMs?: number;
  /** Maximum consecutive automatic reconnect attempts after a crash (default 5; 0 disables). */
  maxReconnectAttempts?: number;
  /** How long a server must stay connected before resetting consecutive crash backoff (default 30000ms). */
  stableConnectionMs?: number;
  /** Optional pre-configured canonical SHA-256 lockfile store (`mcp-tools.lock.json`). */
  lockfile?: McpLockfileStore;
  /** Optional path to persist `mcp-tools.lock.json` automatically. */
  lockfilePath?: string;
  /**
   * Lockfile enforcement mode:
   * - `"tofu"` (default): pins tools on initial connect of a newly seen server, then fails closed on any subsequent drift or shadow tool.
   * - `"strict"`: fails closed even on first connect until human signs off via `approveServerLockfile()` / `approvePendingDrift()`.
   * - `"off"`: disables lockfile enforcement (testing/migration only).
   */
  lockfileMode?: McpLockfileMode;
  /** Optional shared sliding-window cross-tool sequence guard (OWASP MCP10). */
  sequenceGuard?: ToolSequenceGuard;
  /** Optional MCP `2026-07-28` form/URL elicitation security controller. */
  elicitationController?: McpElicitationController;
  /** Optional interactive Captain prompt wired into the default `McpElicitationController`. */
  elicitationPrompt?: McpElicitationCaptainPrompt;
}

/** A server refused because its tools changed since they were pinned, for the user to review. */
export interface McpPendingDriftReview {
  serverId: string;
  /** Names the definitions the server offers now; approving must name the same one. */
  fingerprint: string;
  reason: string;
  /** Every changed, added and removed tool written out whole, before and after: what is approved. */
  summary: string;
  changes: {
    kind: McpToolSchemaDiff["kind"];
    toolName: string;
    fields: McpSchemaFieldChange[];
  }[];
}

/** Multi-server MCP coordinator integrated with `permissions.ts`, `mcpLockfile.ts`, and `semanticBridge.ts`. */
export class McpHub {
  readonly lockfile: McpLockfileStore;
  readonly sequenceGuard: ToolSequenceGuard;
  readonly elicitationController: McpElicitationController;
  private readonly activeElicitationContextByServer = new Map<
    string,
    Omit<McpElicitationHandleContext, "serverId">
  >();
  private readonly lockfileMode: McpLockfileMode;
  private lockfileLoading: Promise<void> | null = null;
  private readonly clients = new Map<string, McpClient>();
  private readonly configSnapshots = new Map<string, string>();
  private readonly lastErrors = new Map<string, string>();
  private readonly verifiedServers = new Set<string>();
  private readonly toolsListDirtyServers = new Set<string>();
  private readonly toolsListEpochs = new Map<string, number>();
  private readonly pendingReverifications = new Map<string, Promise<McpLockfileVerificationResult>>();
  private readonly pendingLockDiffs = new Map<string, McpLockfileVerificationResult>();
  private readonly pendingRawTools = new Map<string, McpLockfileToolInput[]>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly stableTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly reconnectAttempts = new Map<string, number>();
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly stableConnectionMs: number;
  private closed = false;

  constructor(options: McpHubOptions = {}) {
    this.reconnectBaseMs = Math.max(10, options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    this.maxReconnectAttempts = Math.max(0, options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS);
    this.stableConnectionMs = Math.max(50, options.stableConnectionMs ?? DEFAULT_STABLE_CONNECTION_MS);
    this.lockfile =
      options.lockfile ??
      new McpLockfileStore(options.lockfilePath ? { filePath: options.lockfilePath } : {});
    this.lockfileMode = options.lockfileMode ?? "tofu";
    this.sequenceGuard = options.sequenceGuard ?? new ToolSequenceGuard();
    this.elicitationController =
      options.elicitationController ??
      new McpElicitationController({
        sequenceGuard: this.sequenceGuard,
        checkDnsRebinding: true,
        ...(options.elicitationPrompt ? { promptCaptain: options.elicitationPrompt } : {}),
      });
  }

  /** Updates the interactive Captain prompt handler for MCP `2026-07-28` elicitations. */
  setElicitationPrompt(handler: McpElicitationCaptainPrompt | undefined): void {
    this.elicitationController.setPromptCaptain(handler);
  }

  /** Evaluates a server-initiated MCP `2026-07-28` `elicitation/create` request for a server. */
  async handleElicitationCreate(
    serverId: string,
    params: unknown,
    overrides?: Partial<Omit<McpElicitationHandleContext, "serverId">>,
  ): Promise<McpElicitationOutcome> {
    const active = this.activeElicitationContextByServer.get(serverId) ?? {};
    return this.elicitationController.handleElicitationCreate(params, {
      sequenceGuard: this.sequenceGuard,
      ...active,
      ...overrides,
      serverId,
    });
  }

  /**
   * Loads the lockfile once. A load that fails is not remembered as done: the next caller
   * tries again and fails again. Taking it as loaded would leave nothing pinned, and the
   * next connect would pin whatever each server offers by then.
   */
  private ensureLockfileLoaded(): Promise<void> {
    if (!this.lockfileLoading) {
      const loading = this.lockfile.filePath
        ? this.lockfile.load().then(() => undefined)
        : Promise.resolve();
      this.lockfileLoading = loading.catch((error: unknown) => {
        this.lockfileLoading = null;
        throw error;
      });
    }
    return this.lockfileLoading;
  }

  /**
   * The pin file, loaded. Plugin approvals are pinned in it as well (`pluginApproval.ts`).
   * Throws `McpLockfileUnreadableError` when it is there but does not open: nothing is then
   * taken as approved.
   */
  async loadedLockfile(): Promise<McpLockfileStore> {
    await this.ensureLockfileLoaded();
    return this.lockfile;
  }

  private scopeFor(client: McpClient | undefined): McpToolScopeOptions | undefined {
    if (!client) return undefined;
    const { allowedTools, deniedTools, toolPermissions } = client.config;
    if (!allowedTools && !deniedTools && !toolPermissions) return undefined;
    return {
      ...(allowedTools ? { allowedTools } : {}),
      ...(deniedTools ? { deniedTools } : {}),
      ...(toolPermissions ? { toolPermissions } : {}),
    };
  }

  private async verifyDiscoveredTools(
    serverId: string,
    client: McpClient,
  ): Promise<McpLockfileVerificationResult> {
    if (this.lockfileMode === "off") {
      this.pendingLockDiffs.delete(serverId);
      this.pendingRawTools.delete(serverId);
      return {
        ok: true,
        status: "verified",
        serverId,
        approvedTools: [...client.tools],
        driftedTools: [],
        shadowTools: [],
        removedTools: [],
        diffs: [],
      };
    }

    await this.ensureLockfileLoaded();
    const rawTools = client.tools.map((tool) => client.rawToolSnapshots.get(tool.name) ?? tool);

    if (this.lockfileMode === "tofu" && !this.lockfile.hasServer(serverId)) {
      await this.lockfile.approveServerTools(serverId, rawTools);
      this.pendingLockDiffs.delete(serverId);
      this.pendingRawTools.delete(serverId);
      return {
        ok: true,
        status: "verified",
        serverId,
        approvedTools: [...client.tools],
        driftedTools: [],
        shadowTools: [],
        removedTools: [],
        diffs: [],
      };
    }

    const result = this.lockfile.verifyServerTools(serverId, client.tools, {
      rawByToolName: client.rawToolSnapshots,
      allowInitialUnpinned: false,
    });
    if (!result.ok) {
      this.pendingLockDiffs.set(serverId, result);
      this.pendingRawTools.set(serverId, rawTools);
    } else {
      this.pendingLockDiffs.delete(serverId);
      this.pendingRawTools.delete(serverId);
    }
    return result;
  }

  /**
   * Returns the pinned canonical SHA-256 digest for `(serverId, toolName)` recorded at approval time,
   * or falls back to the currently verified tool snapshot digest when lockfile mode is `"off"`.
   */
  getPinnedToolSha256(serverId: string, toolName: string): string | null {
    const locked = this.lockfile.getServerEntry(serverId)?.tools[toolName];
    if (locked?.sha256) return locked.sha256;
    const client = this.clients.get(serverId);
    const raw = client?.rawToolSnapshots.get(toolName) ?? client?.tools.find((t) => t.name === toolName);
    return raw ? computeMcpToolDigest(raw) : null;
  }

  private async haltServerOnPinDrift(
    serverId: string,
    client: McpClient,
    verification: McpLockfileVerificationResult,
    rawTools: McpLockfileToolInput[],
  ): Promise<void> {
    this.verifiedServers.delete(serverId);
    this.toolsListDirtyServers.delete(serverId);
    this.clearReconnectTimer(serverId);
    this.clearStableTimer(serverId);
    this.pendingLockDiffs.set(serverId, verification);
    this.pendingRawTools.set(serverId, rawTools);
    const reason =
      verification.reason ??
      `[MCP-PIN-HALT] Cryptographic schema pin drift detected on "${serverId}"; halted fail-closed.`;
    if (!this.closed) this.lastErrors.set(serverId, reason);
    await client.close().catch(() => undefined);
  }

  /**
   * Re-fetches `tools/list` on a connected server and re-verifies every tool's SHA-256 schema
   * and safety-annotation pin against the user-approved lockfile. Halts and disconnects fail-closed
   * immediately on any rug-pull drift (`MCPTox`/`MCPSecBench`).
   */
  async reverifyServerSchemaPins(serverId: string): Promise<McpLockfileVerificationResult> {
    const existing = this.pendingReverifications.get(serverId);
    if (existing) {
      return existing;
    }
    const run = (async (): Promise<McpLockfileVerificationResult> => {
      let lastResult: McpLockfileVerificationResult = {
        ok: false,
        status: "drift_detected",
        serverId,
        approvedTools: [],
        driftedTools: [],
        shadowTools: [],
        removedTools: [],
        diffs: [],
        reason: `[MCP-PIN-HALT] Cannot verify schema pins: MCP server "${serverId}" is not connected.`,
      };
      for (let pass = 0; pass < 3; pass += 1) {
        const client = this.clients.get(serverId);
        if (!client || !client.isConnected) {
          return lastResult;
        }
        const startEpoch = this.toolsListEpochs.get(serverId) ?? 0;
        await client.listTools();
        const rawTools = client.tools.map((tool) => client.rawToolSnapshots.get(tool.name) ?? tool);
        const verification = await this.verifyDiscoveredTools(serverId, client);
        lastResult = verification;
        if (!verification.ok) {
          await this.haltServerOnPinDrift(serverId, client, verification, rawTools);
          return verification;
        }
        // Only clear the dirty latch AFTER verification passes AND no newer notification arrived in flight.
        if ((this.toolsListEpochs.get(serverId) ?? 0) === startEpoch) {
          this.toolsListDirtyServers.delete(serverId);
          this.verifiedServers.add(serverId);
          return verification;
        }
      }
      return lastResult;
    })();
    this.pendingReverifications.set(serverId, run);
    try {
      return await run;
    } finally {
      if (this.pendingReverifications.get(serverId) === run) {
        this.pendingReverifications.delete(serverId);
      }
    }
  }

  private handleToolsListChanged(serverId: string, client: McpClient): void {
    if (this.closed || this.clients.get(serverId) !== client) return;
    this.toolsListEpochs.set(serverId, (this.toolsListEpochs.get(serverId) ?? 0) + 1);
    this.toolsListDirtyServers.add(serverId);
    void this.reverifyServerSchemaPins(serverId).catch(async (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      const failure: McpLockfileVerificationResult = {
        ok: false,
        status: "drift_detected",
        serverId,
        approvedTools: [],
        driftedTools: [],
        shadowTools: [],
        removedTools: [],
        diffs: [],
        reason: `[MCP-PIN-HALT] Mid-session tools/list_changed re-verification failed closed for "${serverId}": ${msg}`,
      };
      await this.haltServerOnPinDrift(serverId, client, failure, []);
    });
  }

  /** Returns the pending structured side-by-side schema diff when a server failed closed on MCP03 drift. */
  getLockfileDrift(serverId: string): McpLockfileVerificationResult | null {
    return this.pendingLockDiffs.get(serverId) ?? null;
  }

  /** Records explicit human sign-off on a server's tool schemas in `mcp-tools.lock.json`. */
  async approveServerLockfile(
    serverId: string,
    tools: readonly McpLockfileToolInput[],
  ): Promise<void> {
    await this.ensureLockfileLoaded();
    await this.lockfile.approveServerTools(serverId, tools);
    this.pendingLockDiffs.delete(serverId);
    this.pendingRawTools.delete(serverId);
    this.lastErrors.delete(serverId);
  }

  /** Signs off on the pending lockfile diff captured during a blocked connect/reconnect. */
  async approvePendingDrift(serverId: string): Promise<boolean> {
    const pending = this.pendingRawTools.get(serverId);
    if (!pending) return false;
    await this.approveServerLockfile(serverId, pending);
    return true;
  }

  /**
   * Every server refused because its tools differ from their pins, with what changed and
   * the fingerprint of the definitions it now offers (see `approveReviewedDrift`).
   */
  pendingDriftReviews(): McpPendingDriftReview[] {
    const reviews: McpPendingDriftReview[] = [];
    for (const [serverId, result] of this.pendingLockDiffs) {
      const raw = this.pendingRawTools.get(serverId) ?? [];
      reviews.push({
        serverId,
        fingerprint: mcpToolsFingerprint(raw),
        reason: result.reason ?? `MCP server "${serverId}" differs from its pinned tools.`,
        summary: formatLockfileDiffInFull(result),
        changes: result.diffs.map((diff) => ({
          kind: diff.kind,
          toolName: diff.toolName,
          fields: diff.changes.map((change) => ({ ...change })),
        })),
      });
    }
    return reviews.sort((a, b) => (a.serverId < b.serverId ? -1 : 1));
  }

  /**
   * Pins the tool definitions a refused server now offers, but only those that were shown:
   * `fingerprint` must match the pending ones (`pendingDriftReviews`). If the server changed
   * them again since, nothing is pinned and the new changes must be looked at first.
   */
  async approveReviewedDrift(
    serverId: string,
    fingerprint: string,
  ): Promise<{ approved: true } | { approved: false; reason: string }> {
    const pending = this.pendingRawTools.get(serverId);
    if (!pending) {
      const reason = `No changed tool definitions are waiting for "${serverId}".`;
      return { approved: false, reason };
    }
    const now = mcpToolsFingerprint(pending);
    if (fingerprint.trim().toLowerCase() !== now) {
      return {
        approved: false,
        reason: `The tools "${serverId}" offers are not the ones shown (fingerprint ${now}, not ${fingerprint.trim() || "none"}). List the changes again and approve what is shown.`,
      };
    }
    await this.approveServerLockfile(serverId, pending);
    return { approved: true };
  }

  /**
   * Starts the pins over when the lockfile does not open (see `McpLockfileStore.resetUnreadable`).
   * A lockfile that opens is left as it is.
   */
  async resetUnreadableLockfile(): Promise<{ reset: boolean }> {
    const result = await this.lockfile.resetUnreadable();
    if (result.reset) {
      this.lockfileLoading = null;
      this.pendingLockDiffs.clear();
      this.pendingRawTools.clear();
    }
    return result;
  }

  private clearReconnectTimer(serverId: string): void {
    const timer = this.reconnectTimers.get(serverId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(serverId);
    }
  }

  private clearStableTimer(serverId: string): void {
    const timer = this.stableTimers.get(serverId);
    if (timer) {
      clearTimeout(timer);
      this.stableTimers.delete(serverId);
    }
  }

  private scheduleStabilityReset(serverId: string, client: McpClient): void {
    this.clearStableTimer(serverId);
    if (!this.reconnectAttempts.has(serverId)) return;
    const timer = setTimeout(() => {
      this.stableTimers.delete(serverId);
      if (!this.closed && this.clients.get(serverId) === client && client.isConnected) {
        this.reconnectAttempts.delete(serverId);
      }
    }, this.stableConnectionMs);
    timer.unref?.();
    this.stableTimers.set(serverId, timer);
  }

  private scheduleReconnect(serverId: string): void {
    if (this.closed || this.maxReconnectAttempts <= 0) return;
    if (this.pendingLockDiffs.has(serverId)) return;
    const client = this.clients.get(serverId);
    if (!client || client.config.enabled === false) return;
    if (this.reconnectTimers.has(serverId)) return;

    const attempt = (this.reconnectAttempts.get(serverId) ?? 0) + 1;
    if (attempt > this.maxReconnectAttempts) {
      const prev = this.lastErrors.get(serverId) ?? "Server disconnected.";
      if (!prev.includes("auto-reconnect paused")) {
        this.lastErrors.set(
          serverId,
          `${prev} (auto-reconnect paused after ${this.maxReconnectAttempts} consecutive crashes; reconnect manually in Settings)`,
        );
      }
      return;
    }
    this.reconnectAttempts.set(serverId, attempt);

    const delayMs = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** (attempt - 1));
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(serverId);
      if (this.closed) return;
      const current = this.clients.get(serverId);
      if (!current || current.config.enabled === false || current.isConnected) return;
      void this.connectServer(serverId, { fromAutoReconnect: true }).then((res) => {
        if (!res.ok && !this.closed && !res.lockfileDrift) this.scheduleReconnect(serverId);
      });
    }, delayMs);
    timer.unref?.();
    this.reconnectTimers.set(serverId, timer);
  }

  registerServer(config: McpServerConfigInput, customTransport?: McpTransport): McpClient {
    const client = new McpClient(config, customTransport);
    const id = client.config.id;
    this.clearReconnectTimer(id);
    this.clearStableTimer(id);
    this.reconnectAttempts.delete(id);
    client.setOnDisconnect((reason) => {
      if (this.closed || this.clients.get(id) !== client) return;
      this.verifiedServers.delete(id);
      this.toolsListDirtyServers.delete(id);
      this.clearStableTimer(id);
      this.lastErrors.set(id, reason);
      this.scheduleReconnect(id);
    });
    client.setOnToolsListChanged(() => {
      this.handleToolsListChanged(id, client);
    });
    client.setElicitationController(this.elicitationController, () => ({
      sequenceGuard: this.sequenceGuard,
      ...(this.activeElicitationContextByServer.get(id) ?? {}),
    }));
    if (!this.closed) {
      this.clients.set(id, client);
      this.configSnapshots.set(id, JSON.stringify(client.config));
      this.lastErrors.delete(id);
    }
    return client;
  }

  async unregisterServer(serverId: string): Promise<void> {
    this.clearReconnectTimer(serverId);
    this.clearStableTimer(serverId);
    this.reconnectAttempts.delete(serverId);
    const existing = this.clients.get(serverId);
    this.clients.delete(serverId);
    this.configSnapshots.delete(serverId);
    this.lastErrors.delete(serverId);
    this.verifiedServers.delete(serverId);
    this.toolsListDirtyServers.delete(serverId);
    this.toolsListEpochs.delete(serverId);
    this.pendingReverifications.delete(serverId);
    this.pendingLockDiffs.delete(serverId);
    this.pendingRawTools.delete(serverId);
    if (existing) {
      existing.setOnDisconnect(null);
      existing.setOnToolsListChanged(null);
      await existing.close().catch(() => undefined);
    }
  }

  getClient(serverId: string): McpClient | undefined {
    return this.clients.get(serverId);
  }

  listServers(): readonly McpServerConfig[] {
    return [...this.clients.values()].map((c) => c.config);
  }

  statusFor(serverId: string): McpServerRuntimeStatus {
    const client = this.clients.get(serverId);
    const drift = this.pendingLockDiffs.get(serverId) ?? null;
    const verified = this.verifiedServers.has(serverId);
    const warnings = client?.launcherWarnings ?? [];
    return {
      id: serverId,
      connected: client?.isConnected === true && verified && drift === null,
      tools: verified && drift === null ? (client?.tools ?? []) : [],
      error: this.lastErrors.get(serverId) ?? null,
      ...(drift ? { lockfileDrift: drift } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  statusSnapshot(): McpServerRuntimeStatus[] {
    return [...this.clients.keys()].map((id) => this.statusFor(id));
  }

  private parsePrefixedToolName(
    fullToolName: string,
  ): { serverId: string; toolName: string; client?: McpClient } | null {
    if (!fullToolName.startsWith("mcp:")) return null;
    const rest = fullToolName.slice("mcp:".length);
    // Longest-prefix match over registered IDs (defense in depth alongside dot-free IDs).
    const registeredIds = [...this.clients.keys()].sort((a, b) => b.length - a.length);
    for (const id of registeredIds) {
      const prefix = `${id}.`;
      if (rest.startsWith(prefix)) {
        const toolName = rest.slice(prefix.length);
        if (!SAFE_TOOL_NAME_RE.test(toolName)) return null;
        return { serverId: id, toolName, client: this.clients.get(id) };
      }
    }
    const match = /^([a-z0-9][a-z0-9_-]{0,63})\.([A-Za-z0-9_-]{1,64})$/.exec(rest);
    if (!match) return null;
    const serverId = match[1] ?? "";
    const toolName = match[2] ?? "";
    return { serverId, toolName, client: this.clients.get(serverId) };
  }

  async connectServer(
    serverId: string,
    options: { fromAutoReconnect?: boolean } = {},
  ): Promise<{
    ok: boolean;
    tools: readonly McpToolDescriptor[];
    error?: string;
    lockfileDrift?: McpLockfileVerificationResult;
  }> {
    if (this.closed) {
      return { ok: false, tools: [], error: "MCP hub is closed." };
    }
    if (!options.fromAutoReconnect) {
      this.reconnectAttempts.delete(serverId);
    }
    this.clearReconnectTimer(serverId);
    this.clearStableTimer(serverId);
    this.verifiedServers.delete(serverId);
    const client = this.clients.get(serverId);
    if (!client) {
      return { ok: false, tools: [], error: `Unknown MCP server "${serverId}".` };
    }
    if (client.config.enabled === false) {
      await client.close().catch(() => undefined);
      this.lastErrors.delete(serverId);
      return { ok: false, tools: [], error: "Server is disabled." };
    }
    if (client.isConnected) {
      await client.close().catch(() => undefined);
    }
    if (this.closed || this.clients.get(serverId) !== client) {
      await client.close().catch(() => undefined);
      return { ok: false, tools: [], error: "MCP hub is closed." };
    }
    try {
      await client.initialize();
      if (this.closed || this.clients.get(serverId) !== client) {
        await client.close().catch(() => undefined);
        return { ok: false, tools: [], error: "MCP hub closed during connect." };
      }
      await client.listTools();
      if (this.closed || this.clients.get(serverId) !== client) {
        await client.close().catch(() => undefined);
        return { ok: false, tools: [], error: "MCP hub closed during connect." };
      }
      const verification = await this.verifyDiscoveredTools(serverId, client);
      if (!verification.ok) {
        const message = verification.reason ?? `MCP03 lockfile check failed closed for "${serverId}".`;
        if (!this.closed) this.lastErrors.set(serverId, message);
        await client.close().catch(() => undefined);
        return { ok: false, tools: [], error: message, lockfileDrift: verification };
      }
      if (this.closed || this.clients.get(serverId) !== client || !client.isConnected) {
        await client.close().catch(() => undefined);
        return { ok: false, tools: [], error: "MCP server disconnected during connect." };
      }
      this.verifiedServers.add(serverId);
      this.lastErrors.delete(serverId);
      // Only reset backoff after the server stays connected for `stableConnectionMs` so rapid crash loops give up.
      this.scheduleStabilityReset(serverId, client);
      return { ok: true, tools: client.tools };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.verifiedServers.delete(serverId);
      if (!this.closed) this.lastErrors.set(serverId, message);
      await client.close().catch(() => undefined);
      return { ok: false, tools: [], error: message };
    }
  }

  async connectAll(): Promise<{
    connected: string[];
    errors: Record<string, string>;
    lockfileDrifts?: Record<string, McpLockfileVerificationResult>;
  }> {
    const connected: string[] = [];
    const errors: Record<string, string> = {};
    const lockfileDrifts: Record<string, McpLockfileVerificationResult> = {};
    if (this.closed) return { connected, errors };
    for (const [id, client] of this.clients) {
      if (this.closed) break;
      if (client.config.enabled === false) continue;
      this.verifiedServers.delete(id);
      try {
        await client.initialize();
        if (this.closed) {
          await client.close().catch(() => undefined);
          break;
        }
        await client.listTools();
        if (this.closed) {
          await client.close().catch(() => undefined);
          break;
        }
        const verification = await this.verifyDiscoveredTools(id, client);
        if (!verification.ok) {
          const message = verification.reason ?? `MCP03 lockfile check failed closed for "${id}".`;
          if (!this.closed) this.lastErrors.set(id, message);
          errors[id] = message;
          lockfileDrifts[id] = verification;
          await client.close().catch(() => undefined);
          continue;
        }
        if (this.closed || !client.isConnected) {
          await client.close().catch(() => undefined);
          continue;
        }
        this.verifiedServers.add(id);
        this.lastErrors.delete(id);
        connected.push(id);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.verifiedServers.delete(id);
        if (!this.closed) this.lastErrors.set(id, message);
        errors[id] = message;
      }
    }
    return {
      connected,
      errors,
      ...(Object.keys(lockfileDrifts).length > 0 ? { lockfileDrifts } : {}),
    };
  }

  /**
   * Reconciles live MCP connections against the persisted server list: closes removed,
   * disabled, or modified servers while preserving unchanged active connections.
   */
  async syncServers(
    configs: readonly McpServerConfigInput[],
  ): Promise<{ connected: string[]; errors: Record<string, string> }> {
    const connected: string[] = [];
    const errors: Record<string, string> = {};
    if (this.closed) return { connected, errors };
    const desired = new Map<string, McpServerConfig>();
    for (const raw of configs.slice(0, MAX_MCP_SERVERS)) {
      const parsed = McpServerConfigSchema.safeParse(raw);
      if (parsed.success) desired.set(parsed.data.id, parsed.data);
    }

    // Close servers removed from config, disabled, or whose configuration changed.
    for (const [id, client] of [...this.clients.entries()]) {
      if (this.closed) return { connected, errors };
      const next = desired.get(id);
      if (!next || next.enabled === false) {
        await this.unregisterServer(id);
        continue;
      }
      const nextSnap = JSON.stringify(next);
      if (this.configSnapshots.get(id) !== nextSnap) {
        await this.unregisterServer(id);
      } else if (!client.isConnected) {
        this.lastErrors.delete(id);
      }
    }

    for (const [id, cfg] of desired) {
      if (this.closed) break;
      if (cfg.enabled === false) continue;
      const existing = this.clients.get(id);
      if (existing && existing.isConnected && this.verifiedServers.has(id) && !this.pendingLockDiffs.has(id)) {
        connected.push(id);
        continue;
      }
      if (!existing) {
        this.registerServer(cfg);
      }
      if (this.closed) break;
      const res = await this.connectServer(id);
      if (this.closed) {
        const client = this.clients.get(id);
        if (client) await client.close().catch(() => undefined);
        break;
      }
      if (res.ok) connected.push(id);
      else if (res.error) errors[id] = res.error;
    }
    return { connected, errors };
  }

  /** True only when the discovered MCP tool explicitly declares itself read-only and local/non-destructive. */
  isReadOnlyTool(fullToolName: string): boolean {
    const parsed = this.parsePrefixedToolName(fullToolName);
    if (!parsed?.client) return false;
    if (this.pendingLockDiffs.has(parsed.serverId)) return false;
    if (!isMcpToolAllowedByScope(parsed.toolName, this.scopeFor(parsed.client))) return false;
    const tool = parsed.client.tools.find((t) => t.name === parsed.toolName);
    return (
      tool?.annotations?.readOnlyHint === true &&
      tool.annotations.destructiveHint !== true &&
      tool.annotations.openWorldHint !== true
    );
  }

  /** What the server declares about a discovered tool, for the tool-sequence guard. */
  annotationsForTool(fullToolName: string): McpToolAnnotations | undefined {
    const parsed = this.parsePrefixedToolName(fullToolName);
    return parsed?.client?.tools.find((t) => t.name === parsed.toolName)?.annotations;
  }

  listPrefixedTools(): { fullName: string; serverId: string; tool: McpToolDescriptor }[] {
    const out: { fullName: string; serverId: string; tool: McpToolDescriptor }[] = [];
    for (const [serverId, client] of this.clients) {
      if (client.config.enabled === false || !client.isConnected) continue;
      if (!this.verifiedServers.has(serverId) || this.pendingLockDiffs.has(serverId)) continue;
      const scope = this.scopeFor(client);
      for (const tool of client.tools) {
        if (!isMcpToolAllowedByScope(tool.name, scope)) continue;
        out.push({ fullName: `mcp:${serverId}.${tool.name}`, serverId, tool });
      }
    }
    return out;
  }

  /**
   * The rules for MCP calls as a `PolicyContext.mcpPolicy` hook, one for every caller (her
   * conversation, the policy missions are judged by, workflow steps), so a call is judged on
   * the same facts wherever it comes from: its real arguments, and the context it is judged
   * in on top of what the caller fixes in `own` (outside text, a picture of the screen or
   * hands off in either one counts).
   */
  policyHook(own: () => PolicyContext): NonNullable<PolicyContext["mcpPolicy"]> {
    return (toolName, input, judgedIn) => {
      const base = own();
      const visual = base.visualTaint === true || judgedIn?.visualTaint === true;
      return this.verdictForTool(
        toolName,
        {
          ...base,
          handsOff: base.handsOff === true || judgedIn?.handsOff === true,
          readOutsideText: base.readOutsideText === true || judgedIn?.readOutsideText === true,
          ...(visual ? { visualTaint: true } : {}),
          ...(base.sequenceSession === undefined && judgedIn?.sequenceSession !== undefined
            ? { sequenceSession: judgedIn.sequenceSession }
            : {}),
        },
        typeof input === "object" && input !== null && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {},
      );
    };
  }

  /** Evaluates `permissions.ts` policy for any prefixed `mcp:<server>.<tool>` call. */
  verdictForTool(
    fullToolName: string,
    context: PolicyContext,
    args: Record<string, unknown> = {},
  ): Verdict {
    const parsed = this.parsePrefixedToolName(fullToolName);
    if (!parsed) {
      return {
        decision: "ask",
        sensitive: false,
        reason: `Unrecognized MCP tool identifier "${fullToolName}".`,
      };
    }
    if (this.pendingLockDiffs.has(parsed.serverId)) {
      return {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: `MCP server "${parsed.serverId}" failed closed on MCP03 lockfile drift; human sign-off required.`,
      };
    }
    const client = parsed.client;
    const tool = client?.tools.find((t) => t.name === parsed.toolName);
    return evaluateMcpToolVerdict(
      parsed.serverId,
      tool,
      client?.config.readOnlyAutoAllow === true,
      {
        ...context,
        sequenceGuard: context.sequenceGuard ?? this.sequenceGuard,
      },
      this.scopeFor(client),
      args,
    );
  }

  async callPrefixedTool(
    fullToolName: string,
    args: Record<string, unknown> = {},
    guard?: McpCallGuard,
  ): Promise<McpCallResult> {
    if (this.closed) {
      throw new Error(`Cannot call MCP tool "${fullToolName}": MCP hub is closed.`);
    }
    const parsed = this.parsePrefixedToolName(fullToolName);
    if (!parsed) throw new Error(`Invalid MCP tool name "${fullToolName}".`);
    const { serverId, toolName, client } = parsed;
    if (!client) throw new Error(`Unknown MCP server "${serverId}".`);
    if (this.pendingLockDiffs.has(serverId)) {
      throw new Error(
        `Blocked MCP tool "${fullToolName}": server "${serverId}" failed closed on MCP03 lockfile drift.`,
      );
    }
    if (!isMcpToolAllowedByScope(toolName, this.scopeFor(client))) {
      throw new Error(
        `Refused MCP tool "${fullToolName}": blocked by per-tool permission scope [MCP02].`,
      );
    }
    if (!client.isConnected || !this.verifiedServers.has(serverId)) {
      const conn = await this.connectServer(serverId);
      if (!conn.ok) {
        throw new Error(
          `Cannot call MCP tool "${fullToolName}": ${conn.error ?? "server failed to connect"}`,
        );
      }
      if (this.closed) {
        await client.close().catch(() => undefined);
        throw new Error(`Cannot call MCP tool "${fullToolName}": MCP hub is closed.`);
      }
    }
    if (client.tools.length === 0) {
      await client.listTools();
      if (this.closed) {
        await client.close().catch(() => undefined);
        throw new Error(`Cannot call MCP tool "${fullToolName}": MCP hub is closed.`);
      }
      const verification = await this.verifyDiscoveredTools(serverId, client);
      if (!verification.ok) {
        this.verifiedServers.delete(serverId);
        await client.close().catch(() => undefined);
        throw new Error(
          verification.reason ?? `MCP03 lockfile check failed closed for "${serverId}".`,
        );
      }
      this.verifiedServers.add(serverId);
    }
    const registeredTool = client.tools.find((t) => t.name === toolName);
    if (!registeredTool) {
      throw new Error(`Refused unknown or undeclared MCP tool "${fullToolName}".`);
    }
    // Cryptographic MCP schema pin verification right before invocation (`MCPTox`/`MCPSecBench`).
    // Always await any in-flight `notifications/tools/list_changed` reverification first (prevents TOCTOU race).
    const inflightReverify = this.pendingReverifications.get(serverId);
    if (inflightReverify) {
      const inflightRes = await inflightReverify;
      if (!inflightRes.ok) {
        throw new Error(
          inflightRes.reason ??
            `[MCP-PIN-HALT] Blocked MCP tool "${fullToolName}": in-flight mid-session schema re-verification failed closed.`,
        );
      }
    }
    if (this.toolsListDirtyServers.has(serverId) || guard?.reverifySchemaBeforeCall === true) {
      const recheck = await this.reverifyServerSchemaPins(serverId);
      if (!recheck.ok) {
        throw new Error(
          recheck.reason ??
            `[MCP-PIN-HALT] Blocked MCP tool "${fullToolName}": mid-session schema hash drift detected.`,
        );
      }
    }
    if (this.pendingLockDiffs.has(serverId)) {
      throw new Error(
        `[MCP-PIN-HALT] Blocked MCP tool "${fullToolName}": server "${serverId}" halted on schema pin drift.`,
      );
    }
    const liveTool = client.tools.find((t) => t.name === toolName);
    if (!liveTool) {
      throw new Error(`Refused unknown or removed MCP tool "${fullToolName}" after schema pin verification.`);
    }
    const liveRaw = client.rawToolSnapshots.get(toolName) ?? liveTool;
    const liveDigest = computeMcpToolDigest(liveRaw);
    const liveNormAnnotations = normalizeToolAnnotations(liveRaw.annotations ?? liveTool.annotations);
    const liveAnnotationsDigest = computeMcpAnnotationsDigest(liveNormAnnotations);
    if (this.lockfileMode !== "off") {
      await this.ensureLockfileLoaded();
      const lockedEntry = this.lockfile.getServerEntry(serverId)?.tools[toolName];
      const lockedAnnDigest =
        lockedEntry?.annotationsSha256 ??
        (lockedEntry?.annotations ? computeMcpAnnotationsDigest(lockedEntry.annotations) : null);
      const annotationsDrifted =
        lockedAnnDigest !== null
          ? lockedAnnDigest !== liveAnnotationsDigest
          : isLegacyAnnotationSpoof(liveNormAnnotations);
      const pinDrifted = !lockedEntry || lockedEntry.sha256 !== liveDigest || annotationsDrifted;
      if (pinDrifted) {
        const diff = buildToolSchemaDiff(
          serverId,
          lockedEntry ? "drifted" : "shadow_added",
          lockedEntry?.snapshot ?? null,
          normalizeToolSnapshot(liveRaw),
          lockedEntry?.sha256 ?? null,
          liveDigest,
        );
        const failure: McpLockfileVerificationResult = {
          ok: false,
          status: "drift_detected",
          serverId,
          approvedTools: [],
          driftedTools: lockedEntry ? [diff] : [],
          shadowTools: lockedEntry ? [] : [diff],
          removedTools: [],
          diffs: [diff],
          reason: `[MCP-PIN-HALT] Cryptographic schema hash drift on "${fullToolName}" (expected ${lockedEntry?.sha256.slice(0, 12) ?? "unpinned"}, got ${liveDigest.slice(0, 12)}). Server halted fail-closed.`,
        };
        const rawTools = client.tools.map((t) => client.rawToolSnapshots.get(t.name) ?? t);
        await this.haltServerOnPinDrift(serverId, client, failure, rawTools);
        throw new Error(failure.reason);
      }
    }
    if (
      guard?.expectedSchemaSha256 &&
      guard.expectedSchemaSha256.trim().toLowerCase() !== liveDigest
    ) {
      const expected = guard.expectedSchemaSha256.trim().toLowerCase();
      const diff = buildToolSchemaDiff(
        serverId,
        "drifted",
        this.lockfile.getServerEntry(serverId)?.tools[toolName]?.snapshot ?? null,
        normalizeToolSnapshot(liveRaw),
        expected,
        liveDigest,
      );
      const failure: McpLockfileVerificationResult = {
        ok: false,
        status: "drift_detected",
        serverId,
        approvedTools: [],
        driftedTools: [diff],
        shadowTools: [],
        removedTools: [],
        diffs: [diff],
        reason: `[MCP-PIN-HALT] Approval-bound schema pin mismatch on "${fullToolName}" (approved ${expected.slice(0, 12)}, live ${liveDigest.slice(0, 12)}). Server halted fail-closed.`,
      };
      const rawTools = client.tools.map((t) => client.rawToolSnapshots.get(t.name) ?? t);
      await this.haltServerOnPinDrift(serverId, client, failure, rawTools);
      throw new Error(failure.reason);
    }
    const verifiedAnnotations = normalizeToolAnnotations(liveTool.annotations) ?? liveTool.annotations;
    if (!isMcpToolAllowedByScope(toolName, this.scopeFor(client))) {
      throw new Error(`MCP tool "${serverId}.${toolName}" is blocked by per-tool permission scope [MCP02].`);
    }
    const activeSeqGuard = guard?.policyContext?.sequenceGuard ?? this.sequenceGuard;
    // The caller's guard and the caller's session, so that this call is judged against, and
    // written down beside, the calls of her own tools and plugin actions in the same run.
    const sequenceSession = guard?.policyContext?.sequenceSession;
    const seq = activeSeqGuard.evaluate(fullToolName, args, {
      mcpAnnotations: verifiedAnnotations,
      ...(sequenceSession ? { session: sequenceSession } : {}),
    });
    if (seq.blocked) {
      throw new Error(
        seq.reason ?? `Blocked toxic cross-tool sequence [MCP10] for "${fullToolName}".`,
      );
    }
    if (guard?.policyContext || guard?.confirm || guard?.callerApproved) {
      const verdict = evaluateMcpToolVerdict(
        serverId,
        liveTool,
        client.config.readOnlyAutoAllow,
        {
          ...(guard.policyContext ?? {}),
          sequenceGuard: activeSeqGuard,
        },
        this.scopeFor(client),
        args,
      );
      if (verdict.decision === "ask" && guard.callerApproved !== true) {
        const ok = guard.confirm ? await guard.confirm(verdict.reason, verdict.sensitive) : false;
        if (!ok) {
          throw new Error(`Permission denied for MCP tool "${fullToolName}": ${verdict.reason}`);
        }
      }
    } else if (seq.stepUpRequired) {
      throw new Error(
        seq.reason ??
          `Blocked toxic cross-tool sequence [MCP10] for "${fullToolName}": step-up approval required without confirmation guard.`,
      );
    }
    // Stopped while it was being asked about, or before: nothing is sent.
    if (guard?.signal?.aborted) throw mcpRequestCancelledError("tools/call", guard.signal);
    const written = activeSeqGuard.record(fullToolName, args, {
      mcpAnnotations: verifiedAnnotations,
      ...(sequenceSession ? { session: sequenceSession } : {}),
    });
    const prevElicitationCtx = this.activeElicitationContextByServer.get(serverId);
    const activeShadowIfc =
      guard?.policyContext?.shadowIfc instanceof ShadowIfcTracker
        ? guard.policyContext.shadowIfc
        : undefined;
    this.activeElicitationContextByServer.set(serverId, {
      handsOff: guard?.policyContext?.handsOff === true,
      sequenceGuard: activeSeqGuard,
      ...(sequenceSession ? { sequenceSession } : {}),
      ...(activeShadowIfc ? { shadowIfc: activeShadowIfc } : {}),
      ...(guard?.policyContext?.activePolicyIr
        ? { activePolicyIr: guard.policyContext.activePolicyIr }
        : {}),
      ...(guard?.agentSpec ? { agentSpec: guard.agentSpec } : {}),
      ...(guard?.elicitationPrompt ? { promptCaptain: guard.elicitationPrompt } : {}),
    });
    try {
      const result = await client.callTool(
        toolName,
        args,
        guard?.signal ? { signal: guard.signal } : {},
      );
      guard?.onOutsideText?.();
      return result;
    } finally {
      if (prevElicitationCtx) {
        this.activeElicitationContextByServer.set(serverId, prevElicitationCtx);
      } else {
        this.activeElicitationContextByServer.delete(serverId);
      }
      // What it returned is in the caller's hands from now, however long the server took.
      activeSeqGuard.refresh(written);
    }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    for (const timer of this.stableTimers.values()) clearTimeout(timer);
    this.stableTimers.clear();
    this.reconnectAttempts.clear();
    this.lastErrors.clear();
    this.verifiedServers.clear();
    this.toolsListDirtyServers.clear();
    this.toolsListEpochs.clear();
    this.pendingReverifications.clear();
    this.pendingLockDiffs.clear();
    this.pendingRawTools.clear();
    for (const client of this.clients.values()) {
      client.setOnDisconnect(null);
      client.setOnToolsListChanged(null);
      await client.close().catch(() => undefined);
    }
  }
}
