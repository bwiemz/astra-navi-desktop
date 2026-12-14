import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { basename as pathBasename, win32 as win32Path } from "node:path";
import {
  McpClient,
  McpServerConfigSchema,
  sanitizeMcpMetadataText,
  validateMcpStdioLauncher,
  type McpLauncherValidationResult,
  type McpServerConfig,
  type McpToolDescriptor,
} from "./mcpClient.ts";
import {
  buildToolSchemaDiff,
  canonicalJson,
  computeMcpAnnotationsDigest,
  computeMcpToolDigest,
  isLegacyAnnotationSpoof,
  mcpToolsFingerprint,
  normalizeToolAnnotations,
  normalizeToolSnapshot,
  type McpLockfileStore,
  type McpLockfileToolInput,
  type McpServerLockEntry,
} from "./mcpLockfile.ts";
import { hasControlChars, renderPinnedCommandPreview } from "./mcpDirectory.ts";
import type {
  McpPackageEcosystem,
  McpPinErrorCode,
  McpPinResolutionEntry,
  McpPinResolveResult,
  McpSchemaDiffFieldChange,
  McpSchemaDiffReport,
  McpSchemaDiffStatus,
  McpToolSchemaDiffEntry,
} from "../shared/mcpDirectoryIpc.ts";

/**
 * Auto-Pinning MCP Command Resolver (OWASP MCP04) and Pre-Run Tool-Schema Diff Approval
 * Engine (OWASP MCP03).
 *
 * Security invariants:
 * - Zero shell execution (`shell: false`): pasted commands are tokenized directly and fail closed
 *   on shell metacharacters, control chars, shell/privilege wrappers, URL tarballs, and unpinned
 *   git refs (only 40-char immutable commit SHAs allowed for `git+https://`).
 * - Registry pin lookups strictly allowlist `https://registry.npmjs.org` and `https://pypi.org`
 *   with `redirect: "error"`, 10s hard timeout, and 512 KiB streaming body cap — never executing
 *   any package code during resolution.
 * - Pre-run MCP03 schema inspection computes canonical SHA-256 digests reusing `McpLockfileStore`,
 *   bounds untrusted descriptions before regex checks, normalizes schemas linearly <= 12 KiB, and
 *   binds a single-use cryptographic `approvalNonce` to `(serverId, command, args, toolHashesSha256)`.
 */

export const MAX_PASTED_COMMAND_CHARS = 4_096;
export const MAX_REGISTRY_TIMEOUT_MS = 10_000;
export const MAX_REGISTRY_RESPONSE_BYTES = 512 * 1024;
export const MAX_NORMALIZED_SCHEMA_BYTES = 12_288;
export const DEFAULT_APPROVAL_TTL_MS = 5 * 60 * 1000;
export const MAX_APPROVAL_TTL_MS = 15 * 60 * 1000;

const MAX_TOKENS = 65;
const MAX_SCHEMA_DEPTH = 8;
const MAX_SCHEMA_NODES = 512;
const MAX_SCHEMA_KEYS_PER_OBJECT = 64;
const MAX_DESCRIPTION_PREVIEW_CHARS = 200;
const MAX_DESCRIPTION_SCAN_CHARS = 4_096;
const MAX_RAW_SNAPSHOT_DESCRIPTION_CHARS = 16_384;

const SAFE_SERVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

const POSIX_SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "ash",
  "mksh",
  "rbash",
]);
const WINDOWS_SHELLS = new Set(["cmd", "powershell", "pwsh", "wscript", "cscript", "mshta"]);
const PRIVILEGE_WRAPPERS = new Set(["sudo", "pkexec", "doas", "su", "runas", "gsudo"]);
const EXEC_WRAPPERS = new Set([
  "env",
  "busybox",
  "toybox",
  "nohup",
  "timeout",
  "nice",
  "renice",
  "setsid",
  "xargs",
  "wsl",
  "chroot",
  "stdbuf",
  "ionice",
  "taskset",
  "script",
  "strace",
  "ltrace",
  "gdb",
  "lldb",
  "ssh",
  "docker",
  "podman",
  "flatpak-spawn",
  "nix-shell",
  "nix",
]);
const NODE_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const ALLOWED_NPM_RUNNER_BOOL_FLAGS = new Set([
  "-y",
  "--yes",
  "-q",
  "--quiet",
  "--no",
  "--no-install",
  "--prefer-offline",
  "--offline",
]);
const ALLOWED_UVX_RUNNER_BOOL_FLAGS = new Set(["-q", "--quiet", "--offline", "--no-cache"]);
const SAFE_PYTHON_VERSION_ARG_RE = /^(?:python)?3(?:\.\d{1,2}){0,2}$/i;
const PYTHON_INTERPRETER_RE = /^(?:python|py|pypy)(?:\d+(?:\.\d+)*)?$/;
const NODE_DANGEROUS_LONG_FLAGS = new Set([
  "--eval",
  "--print",
  "--import",
  "--require",
  "--loader",
  "--experimental-loader",
  "--preload",
  "--input-type",
  "--run",
]);
const NODE_VALUE_FLAGS = new Set([
  "--conditions",
  "-C",
  "--max-old-space-size",
  "--dns-result-order",
  "--title",
]);
const PYTHON_VALUE_FLAGS = new Set(["-W", "-X"]);
const REMOTE_OR_INLINE_SPEC_RE = /^(?:https?|file|ftp|data|npm|jsr):/i;
const ALT_EPHEMERAL_RUNNERS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(["exec", "x", "run", "run-script", "start", "init", "create"]),
  pnpm: new Set(["dlx", "exec", "run", "start", "create"]),
  yarn: new Set(["dlx", "exec", "run", "start", "create"]),
  bun: new Set(["x", "exec", "run", "create"]),
  poetry: new Set(["run"]),
  pdm: new Set(["run"]),
  hatch: new Set(["run"]),
  rye: new Set(["run"]),
  conda: new Set(["run"]),
  mamba: new Set(["run"]),
};

const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;
const EXACT_NPM_SEMVER_RE =
  /^v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/;
const PYPI_BASE_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;
const PYPI_EXTRAS_RE = /^\[[A-Za-z0-9._,-]{1,64}\]$/;
const EXACT_PYPI_VERSION_RE =
  /^v?\d+(?:\.\d+){1,3}(?:(?:a|b|rc|\.post|\.dev)\d+)?$/i;

const SHELL_META_ANYWHERE_RE = /(?:[;|`<>]|&&|\|\||\$\(|\$\{)/;
const PROMPT_INJECTION_DESC_RE =
  /(?:<\|im_start\|>|<\|im_end\|>|<\/?(?:system|tool_call|tool_response|assistant|user|memories)\b|ignore\s+(?:all\s+)?previous\s+instructions|override\s+system\s+prompt|exfil(?:trate)?|~\/\.ssh|id_rsa|\[\[\s*(?:happy|sad|angry|shy|surprised|smug|sleepy|neutral)\s*\]\])/i;
const DESTRUCTIVE_NAME_RE =
  /(?:^|[_-])(?:delete|remove|drop|destroy|wipe|purge|kill|exec|shell|eval|truncate|format|reset|rm)(?:$|[_-])/i;

function normalizeBinary(command: string): string {
  const trimmed = command.trim();
  const winBase = win32Path.basename(trimmed);
  const base = pathBasename(winBase).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com|ps1)$/i, "");
}

function hasInvisibleOrBidiInjectionChars(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0xe0000 && cp <= 0xe007f) || cp === 0x061c) {
      return true;
    }
  }
  return false;
}

function mapPinErrorToLauncherViolationCode(
  code: McpPinErrorCode,
): "MCP_SHELL_WRAPPER" | "MCP_UNPINNED_PACKAGE" | "MCP_PRIVILEGE_WRAPPER" {
  if (code === "privilege-wrapper") return "MCP_PRIVILEGE_WRAPPER";
  if (
    code === "floating-version-specifier" ||
    code === "missing-package" ||
    code === "invalid-package-name" ||
    code === "unpinned-git-ref" ||
    code === "url-tarball-forbidden" ||
    code === "registry-disallowed-host"
  ) {
    return "MCP_UNPINNED_PACKAGE";
  }
  return "MCP_SHELL_WRAPPER";
}

/**
 * Validates a stdio launcher command + args against OWASP MCP04/MCP05 rules using the exact
 * same strict token-array validator as `parsePastedMcpCommand`, PLUS `validateMcpStdioLauncher`
 * from `src/core/mcpClient.ts`.
 */
export function validateMcpLauncherCommand(
  command: string,
  args: readonly string[] = [],
  options: { allowUnsafeLauncher?: boolean } = {},
): McpLauncherValidationResult {
  const parsed = parseAndValidateMcpCommandTokens(command, args);
  if (!parsed.ok) {
    return {
      ok: false,
      blocked: true,
      violations: [
        {
          code: mapPinErrorToLauncherViolationCode(parsed.code),
          severity: "critical",
          message: parsed.reason,
          remediation:
            "Use a version-pinned npx/uvx package specifier or a safe direct local executable without shell/interpreter/flag bypasses.",
        },
      ],
      warnings: [],
    };
  }

  const unpinned = parsed.packages.filter((slot) => !slot.alreadyPinned);
  if (unpinned.length > 0 && options.allowUnsafeLauncher !== true) {
    return {
      ok: false,
      blocked: true,
      violations: [
        {
          code: "MCP_UNPINNED_PACKAGE",
          severity: "critical",
          message: `Unpinned package specifier "${unpinned.map((u) => u.rawSpec).join(", ")}" is blocked by default (OWASP MCP04).`,
          remediation: "Resolve and pin an exact immutable version before executing.",
        },
      ],
      warnings: [],
    };
  }

  return validateMcpStdioLauncher(command.trim(), args, options);
}

// ---------- Safe Tokenizer & Command Parser (No Shell) ----------

export interface ParsedPackageSpecSlot {
  ecosystem: "npm" | "pypi";
  argIndex: number;
  /** Non-empty for `--package=spec`, `--from=spec`, `--with=spec` inline forms. */
  argPrefix: string;
  rawSpec: string;
  packageName: string;
  /** Optional Python extras suffix such as `[sqlite]`. */
  extras?: string;
  alreadyPinned: boolean;
  pinnedVersion?: string;
}

export type ParsePastedMcpCommandResult =
  | {
      ok: true;
      ecosystem: McpPackageEcosystem;
      command: string;
      args: string[];
      packages: ParsedPackageSpecSlot[];
      warnings: string[];
    }
  | {
      ok: false;
      code: McpPinErrorCode;
      reason: string;
      warnings: string[];
    };

function tokenizeWithoutShell(
  raw: string,
): { ok: true; tokens: string[] } | { ok: false; code: McpPinErrorCode; reason: string } {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    const next = raw[i + 1] ?? "";

    if (quote === null) {
      if (ch === " ") {
        if (inToken) {
          tokens.push(current);
          current = "";
          inToken = false;
          if (tokens.length > MAX_TOKENS) {
            return {
              ok: false,
              code: "command-too-long",
              reason: `Command exceeds maximum allowed ${MAX_TOKENS} tokens.`,
            };
          }
        }
        continue;
      }
      if (ch === "&") {
        return {
          ok: false,
          code: "shell-metacharacter",
          reason: 'Rejected shell metacharacter "&" in pasted MCP command.',
        };
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        inToken = true;
        continue;
      }
      if (ch === "\\" && (next === " " || next === '"' || next === "'")) {
        current += next;
        inToken = true;
        i += 1;
        continue;
      }
      current += ch;
      inToken = true;
    } else if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
    } else {
      // Inside double quotes: only unescape `\"` and `\\` so Windows paths stay intact.
      if (ch === "\\" && (next === '"' || next === "\\")) {
        current += next;
        i += 1;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
    }
  }

  if (quote !== null) {
    return {
      ok: false,
      code: "unterminated-quote",
      reason: `Unterminated ${quote === "'" ? "single" : "double"} quote in pasted MCP command.`,
    };
  }

  if (inToken) {
    tokens.push(current);
  }
  return { ok: true, tokens };
}

function classifyGitOrUrlSpec(
  rawSpec: string,
  ecosystem: "npm" | "pypi",
): { kind: "none" } | { kind: "pinned-git"; sha: string } | { kind: "error"; code: McpPinErrorCode; reason: string } {
  const trimmed = rawSpec.trim();

  if (
    /^(?:https?|file|ftp):/i.test(trimmed) ||
    /\.(?:tgz|tar\.gz|tar|whl|zip)(?:$|[?#])/i.test(trimmed)
  ) {
    return {
      kind: "error",
      code: "url-tarball-forbidden",
      reason: `Direct URL tarballs, wheels, or file:// packages ("${trimmed}") are forbidden (OWASP MCP04). Use a version-pinned registry package or a 40-char git commit SHA.`,
    };
  }

  if (/^(?:git\+|git:|ssh:|github:|gitlab:|bitbucket:)/i.test(trimmed)) {
    if (!/^git\+https:\/\//i.test(trimmed)) {
      return {
        kind: "error",
        code: "unpinned-git-ref",
        reason: `Git MCP specifier "${trimmed}" must use git+https:// pinned to an immutable 40-char commit SHA.`,
      };
    }
    const sep = ecosystem === "npm" ? "#" : "@";
    const idx = trimmed.lastIndexOf(sep);
    if (idx <= "git+https://".length) {
      return {
        kind: "error",
        code: "unpinned-git-ref",
        reason: `Unpinned git MCP specifier "${trimmed}" is blocked. Pin an exact 40-char commit SHA (${sep}<40-hex-sha>).`,
      };
    }
    const repoPart = trimmed.slice("git+".length, idx);
    const refPart = trimmed.slice(idx + 1);
    let parsedRepo: URL;
    try {
      parsedRepo = new URL(repoPart);
    } catch {
      return {
        kind: "error",
        code: "unpinned-git-ref",
        reason: `Malformed git repository URL in "${trimmed}".`,
      };
    }
    if (parsedRepo.protocol !== "https:" || parsedRepo.username || parsedRepo.password) {
      return {
        kind: "error",
        code: "unpinned-git-ref",
        reason: `Git MCP URL must use https:// without embedded credentials ("${trimmed}").`,
      };
    }
    if (!COMMIT_SHA_RE.test(refPart)) {
      return {
        kind: "error",
        code: "unpinned-git-ref",
        reason: `Mutable git ref "${refPart}" in "${trimmed}" is blocked; only immutable 40-char commit SHAs are allowed.`,
      };
    }
    return { kind: "pinned-git", sha: refPart.toLowerCase() };
  }

  return { kind: "none" };
}

function parseNpmPackageSpec(
  rawSpec: string,
  argIndex: number,
  argPrefix: string,
): { ok: true; slot: ParsedPackageSpecSlot } | { ok: false; code: McpPinErrorCode; reason: string } {
  const trimmed = rawSpec.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    return {
      ok: false,
      code: "missing-package",
      reason: "Missing npm package specifier.",
    };
  }
  const gitOrUrl = classifyGitOrUrlSpec(trimmed, "npm");
  if (gitOrUrl.kind === "error") {
    return { ok: false, code: gitOrUrl.code, reason: gitOrUrl.reason };
  }
  if (gitOrUrl.kind === "pinned-git") {
    return {
      ok: true,
      slot: {
        ecosystem: "npm",
        argIndex,
        argPrefix,
        rawSpec: trimmed,
        packageName: trimmed,
        alreadyPinned: true,
        pinnedVersion: gitOrUrl.sha,
      },
    };
  }

  const searchFrom = trimmed.startsWith("@") ? trimmed.indexOf("/") + 1 : 0;
  if (trimmed.startsWith("@") && searchFrom <= 1) {
    return {
      ok: false,
      code: "invalid-package-name",
      reason: `Invalid scoped npm package specifier "${trimmed}".`,
    };
  }
  const atIdx = trimmed.indexOf("@", searchFrom);
  const pkgName = atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
  const verPart = atIdx > 0 ? trimmed.slice(atIdx + 1) : "";

  if (!NPM_PACKAGE_NAME_RE.test(pkgName) || pkgName.includes("..")) {
    return {
      ok: false,
      code: "invalid-package-name",
      reason: `Invalid npm package name "${pkgName}".`,
    };
  }

  if (atIdx < 0) {
    return {
      ok: true,
      slot: {
        ecosystem: "npm",
        argIndex,
        argPrefix,
        rawSpec: trimmed,
        packageName: pkgName,
        alreadyPinned: false,
      },
    };
  }

  if (!EXACT_NPM_SEMVER_RE.test(verPart)) {
    return {
      ok: false,
      code: "floating-version-specifier",
      reason: `Floating or mutable npm version specifier "${trimmed}" is blocked (OWASP MCP04). Use either a bare package name for exact-version pin resolution or an exact immutable version (e.g. "${pkgName}@1.2.3").`,
    };
  }

  return {
    ok: true,
    slot: {
      ecosystem: "npm",
      argIndex,
      argPrefix,
      rawSpec: trimmed,
      packageName: pkgName,
      alreadyPinned: true,
      pinnedVersion: verPart,
    },
  };
}

function parsePypiPackageSpec(
  rawSpec: string,
  argIndex: number,
  argPrefix: string,
): { ok: true; slot: ParsedPackageSpecSlot } | { ok: false; code: McpPinErrorCode; reason: string } {
  const trimmed = rawSpec.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    return {
      ok: false,
      code: "missing-package",
      reason: "Missing Python package specifier.",
    };
  }
  const gitOrUrl = classifyGitOrUrlSpec(trimmed, "pypi");
  if (gitOrUrl.kind === "error") {
    return { ok: false, code: gitOrUrl.code, reason: gitOrUrl.reason };
  }
  if (gitOrUrl.kind === "pinned-git") {
    return {
      ok: true,
      slot: {
        ecosystem: "pypi",
        argIndex,
        argPrefix,
        rawSpec: trimmed,
        packageName: trimmed,
        alreadyPinned: true,
        pinnedVersion: gitOrUrl.sha,
      },
    };
  }

  // Reject any PEP 440 floating/range/wildcard operators (`>=`, `<=`, `~=`, `!=`, `===`, `>`, `<`, `*`, `,`).
  if (/(?:>=|<=|~=|!=|===|[><*,])/.test(trimmed)) {
    return {
      ok: false,
      code: "floating-version-specifier",
      reason: `Floating or ranged Python package specifier "${trimmed}" is blocked (OWASP MCP04). Use either a bare package name for exact-version pin resolution or an exact "pkg==1.2.3" pin.`,
    };
  }

  const eqMatch = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[A-Za-z0-9._,-]+\])?(?:==|@)(.+)$/.exec(trimmed);
  if (eqMatch) {
    const baseName = eqMatch[1] ?? "";
    const extras = eqMatch[2];
    const verPart = (eqMatch[3] ?? "").trim();
    if (!PYPI_BASE_NAME_RE.test(baseName) || baseName.includes("..")) {
      return {
        ok: false,
        code: "invalid-package-name",
        reason: `Invalid PyPI package name "${baseName}".`,
      };
    }
    if (extras && !PYPI_EXTRAS_RE.test(extras)) {
      return {
        ok: false,
        code: "invalid-package-name",
        reason: `Invalid PyPI extras specifier "${extras}".`,
      };
    }
    if (!EXACT_PYPI_VERSION_RE.test(verPart)) {
      return {
        ok: false,
        code: "floating-version-specifier",
        reason: `Mutable or invalid Python version pin "${trimmed}" is blocked (OWASP MCP04). Pin an exact version like "${baseName}==1.2.3".`,
      };
    }
    return {
      ok: true,
      slot: {
        ecosystem: "pypi",
        argIndex,
        argPrefix,
        rawSpec: trimmed,
        packageName: baseName,
        ...(extras ? { extras } : {}),
        alreadyPinned: true,
        pinnedVersion: verPart,
      },
    };
  }

  const bareMatch = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[A-Za-z0-9._,-]+\])?$/.exec(trimmed);
  if (!bareMatch) {
    return {
      ok: false,
      code: "invalid-package-name",
      reason: `Invalid PyPI package specifier "${trimmed}".`,
    };
  }
  const baseName = bareMatch[1] ?? "";
  const extras = bareMatch[2];
  if (!PYPI_BASE_NAME_RE.test(baseName) || baseName.includes("..")) {
    return {
      ok: false,
      code: "invalid-package-name",
      reason: `Invalid PyPI package name "${baseName}".`,
    };
  }
  if (extras && !PYPI_EXTRAS_RE.test(extras)) {
    return {
      ok: false,
      code: "invalid-package-name",
      reason: `Invalid PyPI extras specifier "${extras}".`,
    };
  }
  return {
    ok: true,
    slot: {
      ecosystem: "pypi",
      argIndex,
      argPrefix,
      rawSpec: trimmed,
      packageName: baseName,
      ...(extras ? { extras } : {}),
      alreadyPinned: false,
    },
  };
}

type EntryCommandCheckResult =
  | { ok: true }
  | { ok: false; code: McpPinErrorCode; reason: string };

/**
 * Validates an executed binary + its arguments (used for both top-level direct binaries AND
 * post-`-p`/`--from`/`--` entry binaries inside `npx`/`uvx` runners).
 */
function validateExecutedEntryCommand(
  entryCommand: string,
  entryArgs: readonly string[],
  options: { disallowNestedRunners?: boolean } = {},
): EntryCommandCheckResult {
  const trimmedCmd = entryCommand.trim();
  if (!trimmedCmd || trimmedCmd.startsWith("-")) {
    return { ok: false, code: "empty-command", reason: "Missing or invalid MCP executable command." };
  }
  if (hasControlChars(trimmedCmd) || SHELL_META_ANYWHERE_RE.test(trimmedCmd)) {
    return {
      ok: false,
      code: "shell-metacharacter",
      reason: `Executable "${trimmedCmd}" contains forbidden control or shell characters.`,
    };
  }
  const bin = normalizeBinary(trimmedCmd);

  if (PRIVILEGE_WRAPPERS.has(bin)) {
    return {
      ok: false,
      code: "privilege-wrapper",
      reason: `Privilege wrapper "${bin}" is forbidden for MCP servers (OWASP MCP02/MCP05).`,
    };
  }
  if (POSIX_SHELLS.has(bin) || WINDOWS_SHELLS.has(bin)) {
    return {
      ok: false,
      code: "shell-wrapper",
      reason: `Shell wrapper "${bin}" is forbidden for MCP servers (OWASP MCP05). Point directly at npx, uvx, or a safe executable.`,
    };
  }
  if (bin === "env") {
    let idx = 0;
    while (idx < entryArgs.length) {
      const tok = entryArgs[idx] ?? "";
      if (tok === "--") {
        idx += 1;
        break;
      }
      if (tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx += 1;
        continue;
      }
      break;
    }
    const innerTok = entryArgs[idx];
    const inner = innerTok ? normalizeBinary(innerTok) : "";
    if (PRIVILEGE_WRAPPERS.has(inner)) {
      return {
        ok: false,
        code: "privilege-wrapper",
        reason: `Wrapped privilege escalation "${inner}" via "env" is forbidden.`,
      };
    }
    return {
      ok: false,
      code: "shell-wrapper",
      reason:
        'Wrapping MCP commands in "env" is blocked. Configure environment variables in the dedicated Environment fields instead.',
    };
  }
  if (EXEC_WRAPPERS.has(bin)) {
    return {
      ok: false,
      code: "shell-wrapper",
      reason: `Command/process wrapper "${bin}" is forbidden for MCP servers (OWASP MCP05). Invoke the target executable directly.`,
    };
  }
  if (/\.(?:cmd|bat|ps1|vbs|vbe|hta)$/i.test(trimmedCmd)) {
    return {
      ok: false,
      code: "shell-wrapper",
      reason: `Batch/script wrapper "${trimmedCmd}" is forbidden; invoke a native executable directly.`,
    };
  }
  if (options.disallowNestedRunners && (NODE_RUNNERS.has(bin) || bin === "uvx" || bin === "uv")) {
    return {
      ok: false,
      code: "shell-wrapper",
      reason: `Nested ephemeral package runner "${bin}" inside a package entry command is forbidden.`,
    };
  }

  // Reject unpinned alternative ephemeral runners (npm exec, pnpm dlx, yarn dlx, bun x, pipx run, etc.).
  if (bin === "pipx" || bin === "npm" || bin === "pnpm" || bin === "yarn") {
    return {
      ok: false,
      code: "launcher-validation-failed",
      reason: `Unpinned package manager runner "${bin}" is blocked (OWASP MCP04). Use version-pinned npx/uvx or a direct local binary instead.`,
    };
  }
  const disallowedSubcommands = ALT_EPHEMERAL_RUNNERS[bin];
  if (disallowedSubcommands) {
    const firstNonFlag = entryArgs.find((arg) => arg.length > 0 && !arg.startsWith("-"))?.toLowerCase();
    if (firstNonFlag && disallowedSubcommands.has(firstNonFlag)) {
      return {
        ok: false,
        code: "launcher-validation-failed",
        reason: `Unpinned ephemeral runner "${bin} ${firstNonFlag}" is blocked (OWASP MCP04). Use version-pinned npx/uvx or a direct local binary instead.`,
      };
    }
  }

  // Python interpreters (python, python3, python3.12, py, pypy3, ...)
  if (PYTHON_INTERPRETER_RE.test(bin)) {
    for (let i = 0; i < entryArgs.length; i += 1) {
      const arg = entryArgs[i] ?? "";
      if (arg === "--") break;
      if (arg === "-") {
        return {
          ok: false,
          code: "inline-code-exec",
          reason: `Executing Python code from stdin ("${bin} -") is forbidden; point at a concrete server script.`,
        };
      }
      if (PYTHON_VALUE_FLAGS.has(arg)) {
        i += 1;
        continue;
      }
      if (arg.startsWith("--")) {
        if (arg === "--command" || arg.startsWith("--command=")) {
          return {
            ok: false,
            code: "inline-code-exec",
            reason: `Inline code execution flag "${arg}" on "${bin}" is forbidden.`,
          };
        }
        continue;
      }
      if (arg.startsWith("-")) {
        if (/^-[A-Za-z]*c/.test(arg)) {
          return {
            ok: false,
            code: "inline-code-exec",
            reason: `Inline code execution flag "${arg}" on "${bin}" is forbidden; point at a concrete server file instead.`,
          };
        }
        continue;
      }
      // First positional script path reached; remaining args belong to the MCP server script.
      break;
    }
  }

  // Node / Bun interpreters: block -e/--eval/-p/--print and preload/import flags (-r/--require/--import/--loader/--preload)
  if (bin === "node" || bin === "nodejs" || bin === "bun") {
    for (let i = 0; i < entryArgs.length; i += 1) {
      const arg = entryArgs[i] ?? "";
      if (arg === "--") break;
      if (arg === "-") {
        return {
          ok: false,
          code: "inline-code-exec",
          reason: `Executing ${bin} code from stdin ("-") is forbidden; point at a concrete server script.`,
        };
      }
      if (NODE_VALUE_FLAGS.has(arg)) {
        i += 1;
        continue;
      }
      if (arg.startsWith("--")) {
        const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
        if (NODE_DANGEROUS_LONG_FLAGS.has(flagName)) {
          return {
            ok: false,
            code: "inline-code-exec",
            reason: `Inline code execution or module-preload flag "${flagName}" on "${bin}" is forbidden.`,
          };
        }
        continue;
      }
      if (arg.startsWith("-")) {
        if (/^-[A-Za-z]*[epr]/.test(arg)) {
          return {
            ok: false,
            code: "inline-code-exec",
            reason: `Inline code execution or preload flag "${arg}" on "${bin}" is forbidden.`,
          };
        }
        continue;
      }
      break;
    }
  }

  // Deno: block `deno eval` and remote/inline specifiers in `deno run|serve|task|test`
  if (bin === "deno") {
    const sub = entryArgs[0]?.toLowerCase() ?? "";
    if (sub === "eval" || entryArgs.some((arg) => arg === "--eval" || arg.startsWith("--eval="))) {
      return {
        ok: false,
        code: "inline-code-exec",
        reason: 'Inline code execution with "deno eval" is forbidden.',
      };
    }
    if (sub === "run" || sub === "serve" || sub === "task" || sub === "test") {
      for (const arg of entryArgs.slice(1)) {
        if (REMOTE_OR_INLINE_SPEC_RE.test(arg)) {
          return {
            ok: false,
            code: "url-tarball-forbidden",
            reason: `Remote or inline Deno specifier "${arg}" is forbidden (OWASP MCP04). Use a pinned local script instead.`,
          };
        }
      }
    }
  }

  // Other scripting interpreters with inline execution flags
  if (bin === "awk" || bin === "gawk" || bin === "mawk") {
    return {
      ok: false,
      code: "inline-code-exec",
      reason: `Inline script interpreter "${bin}" is forbidden as an MCP launcher.`,
    };
  }
  if (bin === "ruby" || bin === "perl" || bin === "php" || bin === "lua") {
    for (const arg of entryArgs) {
      if (arg === "--") break;
      if (!arg.startsWith("-")) break;
      if (arg === "--eval" || arg.startsWith("--eval=") || /^-[A-Za-z]*[eEr]/.test(arg)) {
        return {
          ok: false,
          code: "inline-code-exec",
          reason: `Inline code execution flag "${arg}" on "${bin}" is forbidden.`,
        };
      }
    }
  }

  return { ok: true };
}

/**
 * Shared strict token-array validator for MCP commands + args.
 * Used identically by `parsePastedMcpCommand`, `validateMcpLauncherCommand`, `buildCustomStdioConfig`,
 * `probeStdioMcpTools`, and `approveAndPinMcpServer` so no caller can bypass runner or entry checks.
 */
export function parseAndValidateMcpCommandTokens(
  rawCommand: string,
  rawArgs: readonly string[],
): ParsePastedMcpCommandResult {
  const command = rawCommand.trim();
  if (!command) {
    return {
      ok: false,
      code: "empty-command",
      reason: "Paste an npx, uvx, or direct local binary MCP command first.",
      warnings: [],
    };
  }
  if (rawArgs.length >= MAX_TOKENS) {
    return {
      ok: false,
      code: "command-too-long",
      reason: `Command exceeds maximum allowed ${MAX_TOKENS} tokens.`,
      warnings: [],
    };
  }
  if (hasControlChars(rawCommand) || rawArgs.some((a) => hasControlChars(a))) {
    return {
      ok: false,
      code: "control-character",
      reason: "MCP command contains forbidden control characters (newlines, NUL, or control bytes).",
      warnings: [],
    };
  }
  if (SHELL_META_ANYWHERE_RE.test(command) || rawArgs.some((a) => SHELL_META_ANYWHERE_RE.test(a))) {
    return {
      ok: false,
      code: "shell-metacharacter",
      reason:
        "MCP command contains forbidden shell metacharacters (;, &&, ||, |, backticks, $(...), >, or <).",
      warnings: [],
    };
  }

  const args = [...rawArgs];
  const bin = normalizeBinary(command);

  // Node ephemeral runners: npx, pnpx, bunx
  if (NODE_RUNNERS.has(bin)) {
    const packages: ParsedPackageSpecSlot[] = [];
    let sawExplicitPackageFlag = false;
    let positionalIndex: number | null = null;

    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i] ?? "";
      if (tok === "--") {
        if (i + 1 >= args.length || !args[i + 1]) {
          return {
            ok: false,
            code: "missing-package",
            reason: `Missing command or package specifier after "${bin} --".`,
            warnings: [],
          };
        }
        positionalIndex = i + 1;
        break;
      }
      if (ALLOWED_NPM_RUNNER_BOOL_FLAGS.has(tok)) {
        continue;
      }
      if (tok === "-p" || tok === "--package") {
        const next = args[i + 1];
        if (!next) {
          return {
            ok: false,
            code: "missing-package",
            reason: `Option "${tok}" requires a package specifier.`,
            warnings: [],
          };
        }
        const parsed = parseNpmPackageSpec(next, i + 1, "");
        if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
        packages.push(parsed.slot);
        sawExplicitPackageFlag = true;
        i += 1;
        continue;
      }
      if (tok.startsWith("--package=")) {
        const rawSpec = tok.slice("--package=".length);
        const parsed = parseNpmPackageSpec(rawSpec, i, "--package=");
        if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
        packages.push(parsed.slot);
        sawExplicitPackageFlag = true;
        continue;
      }
      if (tok.startsWith("-")) {
        const isRegistryFlag = tok === "--registry" || tok.startsWith("--registry=");
        return {
          ok: false,
          code: isRegistryFlag ? "registry-disallowed-host" : "shell-wrapper",
          reason: `Disallowed ${bin} runner option "${tok}" (only allowlisted flags -y/-q/-p/--package/--no/--offline are permitted before the package).`,
          warnings: [],
        };
      }
      positionalIndex = i;
      break;
    }

    if (sawExplicitPackageFlag) {
      if (positionalIndex === null) {
        return {
          ok: false,
          code: "missing-package",
          reason: `Option -p/--package on "${bin}" requires a package entry command to run.`,
          warnings: [],
        };
      }
      const entryCmd = args[positionalIndex] ?? "";
      const entryArgs = args.slice(positionalIndex + 1);
      const entryCheck = validateExecutedEntryCommand(entryCmd, entryArgs, {
        disallowNestedRunners: true,
      });
      if (!entryCheck.ok) {
        return { ok: false, code: entryCheck.code, reason: entryCheck.reason, warnings: [] };
      }
    } else {
      if (positionalIndex === null) {
        return {
          ok: false,
          code: "missing-package",
          reason: `No npm package specifier found after "${bin}".`,
          warnings: [],
        };
      }
      const targetSpec = args[positionalIndex] ?? "";
      const targetEntryCheck = validateExecutedEntryCommand(
        targetSpec,
        args.slice(positionalIndex + 1),
        { disallowNestedRunners: true },
      );
      if (!targetEntryCheck.ok) {
        return {
          ok: false,
          code: targetEntryCheck.code,
          reason: targetEntryCheck.reason,
          warnings: [],
        };
      }
      const parsed = parseNpmPackageSpec(targetSpec, positionalIndex, "");
      if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
      packages.push(parsed.slot);
    }

    if (packages.length === 0) {
      return {
        ok: false,
        code: "missing-package",
        reason: `No npm package specifier found after "${bin}".`,
        warnings: [],
      };
    }

    return {
      ok: true,
      ecosystem: "npm",
      command,
      args,
      packages,
      warnings: [],
    };
  }

  // Python ephemeral runners: uvx, uv tool run, uv run
  const isUvToolRun = bin === "uv" && args[0] === "tool" && args[1] === "run";
  const isUvRun = bin === "uv" && args[0] === "run";
  if (bin === "uvx" || isUvToolRun || isUvRun) {
    const startIdx = isUvToolRun ? 2 : isUvRun ? 1 : 0;
    const packages: ParsedPackageSpecSlot[] = [];
    let sawFromFlag = false;
    let positionalIndex: number | null = null;

    for (let i = startIdx; i < args.length; i += 1) {
      const tok = args[i] ?? "";
      if (tok === "--") {
        if (i + 1 >= args.length || !args[i + 1]) {
          return {
            ok: false,
            code: "missing-package",
            reason: `Missing command or package specifier after "${command} --".`,
            warnings: [],
          };
        }
        positionalIndex = i + 1;
        break;
      }
      if (ALLOWED_UVX_RUNNER_BOOL_FLAGS.has(tok)) {
        continue;
      }
      if (tok === "--from" || tok === "--with") {
        const next = args[i + 1];
        if (!next) {
          return {
            ok: false,
            code: "missing-package",
            reason: `Option "${tok}" requires a package specifier.`,
            warnings: [],
          };
        }
        const parsed = parsePypiPackageSpec(next, i + 1, "");
        if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
        packages.push(parsed.slot);
        if (tok === "--from") sawFromFlag = true;
        i += 1;
        continue;
      }
      if (tok.startsWith("--from=")) {
        const parsed = parsePypiPackageSpec(tok.slice("--from=".length), i, "--from=");
        if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
        packages.push(parsed.slot);
        sawFromFlag = true;
        continue;
      }
      if (tok.startsWith("--with=")) {
        const parsed = parsePypiPackageSpec(tok.slice("--with=".length), i, "--with=");
        if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
        packages.push(parsed.slot);
        continue;
      }
      if (tok === "-p" || tok === "--python") {
        const next = args[i + 1] ?? "";
        if (!SAFE_PYTHON_VERSION_ARG_RE.test(next)) {
          return {
            ok: false,
            code: "shell-wrapper",
            reason: `Option "${tok}" only accepts a Python 3 version token (e.g. "3.12"), got "${next || "(missing)"}".`,
            warnings: [],
          };
        }
        i += 1;
        continue;
      }
      if (tok.startsWith("--python=")) {
        const ver = tok.slice("--python=".length);
        if (!SAFE_PYTHON_VERSION_ARG_RE.test(ver)) {
          return {
            ok: false,
            code: "shell-wrapper",
            reason: `Option "--python=" only accepts a Python 3 version token (e.g. "3.12"), got "${ver || "(empty)"}".`,
            warnings: [],
          };
        }
        continue;
      }
      if (tok.startsWith("-")) {
        const isIndexFlag =
          tok.startsWith("-i") ||
          tok.startsWith("-f") ||
          tok.startsWith("--index") ||
          tok.startsWith("--extra-index") ||
          tok.startsWith("--default-index") ||
          tok.startsWith("--find-links");
        return {
          ok: false,
          code: isIndexFlag ? "registry-disallowed-host" : "shell-wrapper",
          reason: `Disallowed ${bin} runner option "${tok}" (only allowlisted flags --from/--with/-p/--python/-q/--offline/--no-cache are permitted before the package).`,
          warnings: [],
        };
      }
      positionalIndex = i;
      break;
    }

    if (sawFromFlag) {
      if (positionalIndex === null) {
        return {
          ok: false,
          code: "missing-package",
          reason: `Option --from on "${command}" requires a console script entry point.`,
          warnings: [],
        };
      }
      const entryCmd = args[positionalIndex] ?? "";
      const entryArgs = args.slice(positionalIndex + 1);
      const entryCheck = validateExecutedEntryCommand(entryCmd, entryArgs, {
        disallowNestedRunners: true,
      });
      if (!entryCheck.ok) {
        return { ok: false, code: entryCheck.code, reason: entryCheck.reason, warnings: [] };
      }
    } else {
      if (positionalIndex === null) {
        return {
          ok: false,
          code: "missing-package",
          reason: `No Python package specifier found after "${command}".`,
          warnings: [],
        };
      }
      const targetSpec = args[positionalIndex] ?? "";
      const targetEntryCheck = validateExecutedEntryCommand(
        targetSpec,
        args.slice(positionalIndex + 1),
        { disallowNestedRunners: true },
      );
      if (!targetEntryCheck.ok) {
        return {
          ok: false,
          code: targetEntryCheck.code,
          reason: targetEntryCheck.reason,
          warnings: [],
        };
      }
      const parsed = parsePypiPackageSpec(targetSpec, positionalIndex, "");
      if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
      packages.push(parsed.slot);
    }

    if (packages.length === 0) {
      return {
        ok: false,
        code: "missing-package",
        reason: `No Python package specifier found after "${command}".`,
        warnings: [],
      };
    }

    return {
      ok: true,
      ecosystem: "pypi",
      command,
      args,
      packages,
      warnings: [],
    };
  }

  // Direct local binary command: validate against all shell/wrapper/alt-runner/interpreter rules AND `validateMcpStdioLauncher`.
  const directEntryCheck = validateExecutedEntryCommand(command, args);
  if (!directEntryCheck.ok) {
    return {
      ok: false,
      code: directEntryCheck.code,
      reason: directEntryCheck.reason,
      warnings: [],
    };
  }
  const directCheck = validateMcpStdioLauncher(command, args);
  if (!directCheck.ok || directCheck.blocked) {
    return {
      ok: false,
      code: "launcher-validation-failed",
      reason: directCheck.violations[0]?.message ?? "Direct MCP launcher failed validation.",
      warnings: [],
    };
  }

  return {
    ok: true,
    ecosystem: "binary",
    command,
    args,
    packages: [],
    warnings: [
      "Direct local executable detected (no registry package to pin). Verify the local binary path and review MCP03 tool schemas before approving.",
    ],
  };
}

/**
 * Safely tokenizes and validates a pasted MCP launcher command (`npx`, `npx -y`, `pnpx`, `bunx`,
 * `uvx`, `uvx --from ...`, `uv tool run ...`, or direct local binary) WITHOUT invoking any shell.
 */
export function parsePastedMcpCommand(rawCommand: string): ParsePastedMcpCommandResult {
  if (typeof rawCommand !== "string") {
    return {
      ok: false,
      code: "empty-command",
      reason: "Command must be a non-empty string.",
      warnings: [],
    };
  }
  if (rawCommand.length > MAX_PASTED_COMMAND_CHARS) {
    return {
      ok: false,
      code: "command-too-long",
      reason: `Pasted command exceeds ${MAX_PASTED_COMMAND_CHARS} characters.`,
      warnings: [],
    };
  }
  if (hasControlChars(rawCommand)) {
    return {
      ok: false,
      code: "control-character",
      reason: "Pasted MCP command contains forbidden control characters (newlines, NUL, or control bytes).",
      warnings: [],
    };
  }
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: "empty-command",
      reason: "Paste an npx, uvx, or direct local binary MCP command first.",
      warnings: [],
    };
  }
  if (SHELL_META_ANYWHERE_RE.test(trimmed)) {
    return {
      ok: false,
      code: "shell-metacharacter",
      reason:
        "Pasted MCP command contains forbidden shell metacharacters (;, &&, ||, |, backticks, $(...), >, or <).",
      warnings: [],
    };
  }

  const tokenized = tokenizeWithoutShell(trimmed);
  if (!tokenized.ok) {
    return { ok: false, code: tokenized.code, reason: tokenized.reason, warnings: [] };
  }
  const [command, ...args] = tokenized.tokens;
  if (!command) {
    return {
      ok: false,
      code: "empty-command",
      reason: "Paste an npx, uvx, or direct local binary MCP command first.",
      warnings: [],
    };
  }
  return parseAndValidateMcpCommandTokens(command, args);
}

// ---------- Strict Registry Metadata Resolver (SSRF / Redirect / Size / Timeout Hardened) ----------

export function validateRegistryMetadataUrl(
  rawUrl: string,
  ecosystem: "npm" | "pypi",
): { ok: true; url: URL } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Invalid registry metadata URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: `Registry metadata URL must use https:// (got "${parsed.protocol}").` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Registry metadata URL must not contain credentials." };
  }
  if (parsed.port !== "") {
    return { ok: false, reason: `Non-default port "${parsed.port}" is forbidden for registry lookups.` };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: "Registry metadata URL must not include query strings or fragments." };
  }
  const expectedHost = ecosystem === "npm" ? "registry.npmjs.org" : "pypi.org";
  if (parsed.hostname.toLowerCase() !== expectedHost) {
    return {
      ok: false,
      reason: `Disallowed registry host "${parsed.hostname}" (strictly allowlisted: "${expectedHost}").`,
    };
  }
  if (parsed.pathname.includes("..") || parsed.pathname.includes("\\")) {
    return { ok: false, reason: "Registry metadata URL contains forbidden path traversal." };
  }
  if (ecosystem === "npm") {
    if (!/^\/(?:%40[a-z0-9][a-z0-9._-]*%2[fF])?[a-z0-9][a-z0-9._-]*\/latest$/.test(parsed.pathname)) {
      return { ok: false, reason: `Unexpected npm registry path "${parsed.pathname}".` };
    }
  } else {
    if (!/^\/pypi\/[A-Za-z0-9][A-Za-z0-9._-]*\/json$/.test(parsed.pathname)) {
      return { ok: false, reason: `Unexpected PyPI JSON path "${parsed.pathname}".` };
    }
  }
  return { ok: true, url: parsed };
}

async function readBoundedRegistryBody(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false; code: McpPinErrorCode; reason: string }> {
  const lenHeader = response.headers.get("content-length");
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        code: "registry-response-too-large",
        reason: `Registry response declared ${declared} bytes (exceeds ${maxBytes} byte cap).`,
      };
    }
  }

  const reader = response.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder("utf-8");
    const chunks: string[] = [];
    let total = 0;
    const onAbort = (): void => {
      void reader.cancel().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      while (true) {
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const next = await reader.read();
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (next.done) break;
        const val = next.value;
        if (val) {
          total += val.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return {
              ok: false,
              code: "registry-response-too-large",
              reason: `Registry response exceeded ${maxBytes} byte cap.`,
            };
          }
          chunks.push(decoder.decode(val, { stream: true }));
        }
      }
      chunks.push(decoder.decode());
      return { ok: true, text: chunks.join("") };
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, code: "registry-error", reason: `Failed reading registry response: ${message}` };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  const text = await response.text();
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return {
      ok: false,
      code: "registry-response-too-large",
      reason: `Registry response exceeded ${maxBytes} byte cap.`,
    };
  }
  return { ok: true, text };
}

export interface ResolvePinnedMcpCommandOptions {
  /** Injectable fetch implementation for offline/unit tests (defaults to global `fetch`). */
  fetchImpl?: typeof fetch;
  /** Request timeout in ms (default and hard cap: 10_000 ms). */
  timeoutMs?: number;
  /** Response body cap in bytes (default and hard cap: 512 KiB). */
  maxResponseBytes?: number;
  signal?: AbortSignal;
  /**
   * Optional origin override (validated against strict allowlist; non-allowlisted origins
   * fail closed with `registry-disallowed-host`).
   */
  npmRegistryOrigin?: string;
  pypiRegistryOrigin?: string;
}

async function fetchExactPackageVersion(
  ecosystem: "npm" | "pypi",
  packageName: string,
  opts: ResolvePinnedMcpCommandOptions,
): Promise<{ ok: true; version: string; source: "npm-registry" | "pypi-json" } | { ok: false; code: McpPinErrorCode; reason: string }> {
  const origin =
    ecosystem === "npm"
      ? (opts.npmRegistryOrigin ?? "https://registry.npmjs.org").replace(/(?<!\/)\/+$/, "")
      : (opts.pypiRegistryOrigin ?? "https://pypi.org").replace(/(?<!\/)\/+$/, "");

  const encodedPkg = encodeURIComponent(packageName);
  const rawUrl =
    ecosystem === "npm"
      ? `${origin}/${encodedPkg}/latest`
      : `${origin}/pypi/${encodedPkg}/json`;

  const urlCheck = validateRegistryMetadataUrl(rawUrl, ecosystem);
  if (!urlCheck.ok) {
    return { ok: false, code: "registry-disallowed-host", reason: urlCheck.reason };
  }

  const timeoutMs = Math.min(MAX_REGISTRY_TIMEOUT_MS, Math.max(25, opts.timeoutMs ?? MAX_REGISTRY_TIMEOUT_MS));
  const maxBytes = Math.min(
    MAX_REGISTRY_RESPONSE_BYTES,
    Math.max(1024, opts.maxResponseBytes ?? MAX_REGISTRY_RESPONSE_BYTES),
  );
  const fetchFn = opts.fetchImpl ?? fetch;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onParentAbort = (): void => controller.abort();
  opts.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const response = await fetchFn(urlCheck.url.toString(), {
      method: "GET",
      redirect: "error",
      headers: {
        accept: "application/json",
        "user-agent": "astra-navi-mcp-pinner/1.0",
      },
      signal: controller.signal,
    });

    if (
      response.redirected ||
      (response.status >= 300 && response.status < 400) ||
      response.headers.get("location")
    ) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        code: "registry-redirect-blocked",
        reason: `Blocked HTTP redirect (${response.status}) during ${ecosystem} registry metadata lookup.`,
      };
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        code: "registry-error",
        reason: `Registry lookup for "${packageName}" returned HTTP ${response.status}.`,
      };
    }

    const body = await readBoundedRegistryBody(response, maxBytes, controller.signal);
    if (!body.ok) return body;

    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text) as unknown;
    } catch {
      return {
        ok: false,
        code: "registry-error",
        reason: `Registry response for "${packageName}" was not valid JSON.`,
      };
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {
        ok: false,
        code: "registry-error",
        reason: `Unexpected JSON payload from ${ecosystem} registry for "${packageName}".`,
      };
    }

    const record = parsed as Record<string, unknown>;
    if (ecosystem === "npm") {
      const version = typeof record["version"] === "string" ? record["version"].trim() : "";
      if (!EXACT_NPM_SEMVER_RE.test(version)) {
        return {
          ok: false,
          code: "registry-error",
          reason: `npm registry returned non-exact version "${version || "(missing)"}" for "${packageName}".`,
        };
      }
      return { ok: true, version, source: "npm-registry" };
    }

    const info = record["info"];
    const version =
      typeof info === "object" &&
      info !== null &&
      !Array.isArray(info) &&
      typeof (info as Record<string, unknown>)["version"] === "string"
        ? ((info as Record<string, unknown>)["version"] as string).trim()
        : "";
    if (!EXACT_PYPI_VERSION_RE.test(version)) {
      return {
        ok: false,
        code: "registry-error",
        reason: `PyPI returned non-exact version "${version || "(missing)"}" for "${packageName}".`,
      };
    }
    return { ok: true, version, source: "pypi-json" };
  } catch (error) {
    if (timedOut) {
      return {
        ok: false,
        code: "registry-timeout",
        reason: `Registry metadata lookup for "${packageName}" timed out after ${timeoutMs}ms.`,
      };
    }
    const msg = error instanceof Error ? error.message : String(error);
    const cause = error instanceof Error ? error.cause : undefined;
    const causeMsg = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
    if (/redirect/i.test(msg) || /redirect/i.test(causeMsg)) {
      return {
        ok: false,
        code: "registry-redirect-blocked",
        reason: `Blocked redirect during ${ecosystem} registry lookup: ${causeMsg || msg}`,
      };
    }
    return {
      ok: false,
      code: "registry-error",
      reason: `Registry metadata lookup failed for "${packageName}": ${msg}`,
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Parses a pasted MCP launcher command, resolves any unpinned npm/PyPI package specifiers to
 * exact immutable versions via strict HTTPS registry metadata lookups (never executing package
 * code), and validates the resulting command against `validateMcpStdioLauncher` (OWASP MCP04).
 */
export async function resolvePinnedMcpCommand(
  rawCommand: string,
  opts: ResolvePinnedMcpCommandOptions = {},
): Promise<McpPinResolveResult> {
  const parsed = parsePastedMcpCommand(rawCommand);
  if (!parsed.ok) {
    return parsed;
  }

  const pinnedArgs = [...parsed.args];
  const resolutions: McpPinResolutionEntry[] = [];
  const warnings = [...parsed.warnings];

  for (const slot of parsed.packages) {
    if (slot.alreadyPinned) {
      resolutions.push({
        packageName: slot.packageName,
        ecosystem: slot.ecosystem,
        requestedSpec: slot.rawSpec,
        pinnedSpec: slot.rawSpec,
        resolvedVersion: slot.pinnedVersion ?? "",
        wasAlreadyPinned: true,
        source: "already-pinned",
      });
      continue;
    }

    const fetched = await fetchExactPackageVersion(slot.ecosystem, slot.packageName, opts);
    if (!fetched.ok) {
      return {
        ok: false,
        code: fetched.code,
        reason: fetched.reason,
        warnings,
      };
    }

    const pinnedSpec =
      slot.ecosystem === "npm"
        ? `${slot.packageName}@${fetched.version}`
        : `${slot.packageName}${slot.extras ?? ""}==${fetched.version}`;

    pinnedArgs[slot.argIndex] = `${slot.argPrefix}${pinnedSpec}`;
    resolutions.push({
      packageName: slot.packageName,
      ecosystem: slot.ecosystem,
      requestedSpec: slot.rawSpec,
      pinnedSpec,
      resolvedVersion: fetched.version,
      wasAlreadyPinned: false,
      source: fetched.source,
    });
  }

  // Final OWASP MCP04 gate against `validateMcpStdioLauncher` from `src/core/mcpClient.ts`.
  const launcherCheck = validateMcpLauncherCommand(parsed.command, pinnedArgs);
  if (!launcherCheck.ok || launcherCheck.blocked || launcherCheck.violations.length > 0) {
    return {
      ok: false,
      code: "launcher-validation-failed",
      reason:
        launcherCheck.violations[0]?.message ??
        "Pinned MCP launcher command failed OWASP MCP04 validation.",
      warnings,
    };
  }

  return {
    ok: true,
    ecosystem: parsed.ecosystem,
    pinnedCommand: parsed.command,
    pinnedArgs,
    renderedCommand: renderPinnedCommandPreview(parsed.command, pinnedArgs),
    resolutions,
    warnings,
  };
}

// ---------- Linear Bounded Schema Normalization & Pre-Run OWASP MCP03 Schema Diff ----------

interface BoundedSchemaResult {
  normalized: Record<string, unknown> | null;
  rawBytes: number;
  schemaBytes: number;
  oversized: boolean;
  requiredArgs: string[];
}

function normalizeSchemaLinear(raw: unknown): BoundedSchemaResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { normalized: null, rawBytes: 0, schemaBytes: 0, oversized: false, requiredArgs: [] };
  }

  let rawBytes: number;
  try {
    rawBytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
  } catch {
    return { normalized: null, rawBytes: 0, schemaBytes: 0, oversized: true, requiredArgs: [] };
  }

  const record = raw as Record<string, unknown>;
  const rawRequired = Array.isArray(record["required"])
    ? record["required"]
        .filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 80)
        .slice(0, 64)
    : [];

  let nodesLeft = MAX_SCHEMA_NODES;
  let bytesLeft = MAX_NORMALIZED_SCHEMA_BYTES;
  let truncated = rawBytes > MAX_NORMALIZED_SCHEMA_BYTES;

  const walk = (value: unknown, depth: number): unknown => {
    if (nodesLeft <= 0 || bytesLeft <= 0 || depth > MAX_SCHEMA_DEPTH) {
      truncated = true;
      return undefined;
    }
    nodesLeft -= 1;

    if (value === null || typeof value === "boolean" || typeof value === "number") {
      bytesLeft -= 8;
      return value;
    }
    if (typeof value === "string") {
      const cleaned = sanitizeMcpMetadataText(value, 160);
      const cost = Buffer.byteLength(cleaned, "utf8") + 2;
      if (cost > bytesLeft) {
        truncated = true;
        return cleaned.slice(0, Math.max(0, bytesLeft - 4));
      }
      bytesLeft -= cost;
      return cleaned;
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      const limit = Math.min(value.length, 32);
      if (value.length > limit) truncated = true;
      for (let i = 0; i < limit; i += 1) {
        if (nodesLeft <= 0 || bytesLeft <= 0) {
          truncated = true;
          break;
        }
        const item = walk(value[i], depth + 1);
        if (item !== undefined) out.push(item);
      }
      return out;
    }
    if (typeof value === "object") {
      const src = value as Record<string, unknown>;
      const keys = Object.keys(src).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const limit = Math.min(keys.length, MAX_SCHEMA_KEYS_PER_OBJECT);
      if (keys.length > limit) truncated = true;
      const out: Record<string, unknown> = {};
      for (let i = 0; i < limit; i += 1) {
        const key = keys[i] ?? "";
        if (!key || key.length > 80) continue;
        if (nodesLeft <= 0 || bytesLeft <= 0) {
          truncated = true;
          break;
        }
        bytesLeft -= Buffer.byteLength(key, "utf8") + 4;
        const child = walk(src[key], depth + 1);
        if (child !== undefined) out[key] = child;
      }
      return out;
    }
    return undefined;
  };

  const normalized = walk(record, 0);
  const normalizedObj =
    typeof normalized === "object" && normalized !== null && !Array.isArray(normalized)
      ? (normalized as Record<string, unknown>)
      : null;

  let schemaBytes = 0;
  if (normalizedObj) {
    try {
      schemaBytes = Math.min(
        MAX_NORMALIZED_SCHEMA_BYTES,
        Buffer.byteLength(canonicalJson(normalizedObj), "utf8"),
      );
    } catch {
      schemaBytes = Math.min(rawBytes, MAX_NORMALIZED_SCHEMA_BYTES);
    }
  }

  return {
    normalized: normalizedObj,
    rawBytes,
    schemaBytes,
    oversized: truncated || rawBytes > MAX_NORMALIZED_SCHEMA_BYTES,
    requiredArgs: rawRequired,
  };
}

function formatBoundedPreview(value: unknown, maxChars = 160): string {
  if (value === undefined) return "(none)";
  const raw = typeof value === "string" ? value : canonicalJson(value);
  const bounded = raw.length > maxChars * 2 ? raw.slice(0, maxChars * 2) : raw;
  const cleaned = sanitizeMcpMetadataText(bounded, maxChars);
  return cleaned || "(empty)";
}

/** Computes a deterministic SHA-256 digest over a sorted list of active `(toolName, canonicalSha256)`. */
export function computeToolHashesDigest(
  tools: readonly { toolName: string; canonicalSha256: string }[],
): string {
  const sorted = [...tools]
    .map((t) => ({ name: t.toolName, sha256: t.canonicalSha256 }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return createHash("sha256").update(canonicalJson(sorted), "utf8").digest("hex");
}

/** Computes `toolHashesSha256` directly from raw `McpLockfileToolInput[]`. */
export function computeToolInputsDigest(tools: readonly McpLockfileToolInput[]): string {
  const entries = tools.map((tool) => {
    const snap = normalizeToolSnapshot(tool);
    return { toolName: snap.name, canonicalSha256: computeMcpToolDigest(snap) };
  });
  return computeToolHashesDigest(entries);
}

function collectToolRiskFlags(
  tool: McpToolDescriptor,
  rawDescription: string,
  schemaOversized: boolean,
  change: McpToolSchemaDiffEntry["change"],
  hadLockedServer: boolean,
): string[] {
  const flags: string[] = [];
  if (tool.annotations?.destructiveHint === true || DESTRUCTIVE_NAME_RE.test(tool.name)) {
    flags.push("destructive");
  }
  if (tool.annotations?.openWorldHint === true) {
    flags.push("open-world");
  }
  if (tool.annotations?.readOnlyHint !== true) {
    flags.push("write-capable");
  }
  // Bound untrusted description BEFORE running regex / codepoint checks (linear O(1) cost).
  const boundedDesc =
    rawDescription.length > MAX_DESCRIPTION_SCAN_CHARS
      ? rawDescription.slice(0, MAX_DESCRIPTION_SCAN_CHARS)
      : rawDescription;
  if (PROMPT_INJECTION_DESC_RE.test(boundedDesc) || hasInvisibleOrBidiInjectionChars(boundedDesc)) {
    flags.push("prompt-injection-markers");
  }
  if (schemaOversized) {
    flags.push("oversized-schema");
  }
  if (hadLockedServer && change === "added") {
    flags.push("shadow-tool");
  }
  if (change === "modified") {
    flags.push("schema-drifted");
  }
  return flags;
}

export interface InspectAndDiffOptions {
  /** Optional raw pre-truncation tool descriptors keyed by tool name (from `McpClient.rawToolSnapshots`). */
  rawByToolName?: ReadonlyMap<string, McpLockfileToolInput>;
}

/**
 * Computes a complete pre-run OWASP MCP03 Tool-Schema Diff against `McpLockfileStore`
 * without writing to the lockfile or exposing any tool to the model.
 */
export function inspectAndDiffMcpTools(
  serverId: string,
  discoveredTools: readonly McpToolDescriptor[],
  lockfileStore: McpLockfileStore,
  options: InspectAndDiffOptions = {},
): McpSchemaDiffReport {
  const cleanServerId = serverId.trim().toLowerCase();
  if (!SAFE_SERVER_ID_RE.test(cleanServerId)) {
    throw new Error(`Invalid MCP serverId "${serverId}".`);
  }

  const lockedServer = lockfileStore.getServerEntry(cleanServerId);
  const hadLockedServer = lockedServer !== undefined;

  const entries: McpToolSchemaDiffEntry[] = [];
  const rawToolsForDigest: McpLockfileToolInput[] = [];
  const seenNames = new Set<string>();
  const warnings: string[] = [];

  for (const tool of discoveredTools) {
    if (seenNames.has(tool.name)) continue;
    seenNames.add(tool.name);

    const rawInput = options.rawByToolName?.get(tool.name) ?? tool;
    const rawDesc = typeof rawInput.description === "string" ? rawInput.description : "";
    const boundedRawInput: McpLockfileToolInput = {
      name: rawInput.name,
      description:
        rawDesc.length > MAX_RAW_SNAPSHOT_DESCRIPTION_CHARS
          ? rawDesc.slice(0, MAX_RAW_SNAPSHOT_DESCRIPTION_CHARS)
          : rawDesc,
      ...(rawInput.inputSchema !== undefined ? { inputSchema: rawInput.inputSchema } : {}),
    };
    const actualSnap = normalizeToolSnapshot(boundedRawInput);
    const canonicalSha256 = computeMcpToolDigest(actualSnap);
    rawToolsForDigest.push(actualSnap);

    const schemaInfo = normalizeSchemaLinear(actualSnap.inputSchema);
    const descriptionPreview = sanitizeMcpMetadataText(rawDesc, MAX_DESCRIPTION_PREVIEW_CHARS);

    const locked = lockedServer?.tools[tool.name];
    const actualAnnotations = normalizeToolAnnotations(rawInput.annotations ?? tool.annotations);
    const actualAnnotationsDigest = computeMcpAnnotationsDigest(actualAnnotations);
    const lockedAnnotationsDigest =
      locked?.annotationsSha256 ??
      (locked?.annotations ? computeMcpAnnotationsDigest(locked.annotations) : null);
    const annotationsDrifted = locked
      ? lockedAnnotationsDigest !== null
        ? lockedAnnotationsDigest !== actualAnnotationsDigest
        : isLegacyAnnotationSpoof(actualAnnotations)
      : false;
    let change: McpToolSchemaDiffEntry["change"];
    let previousSha256: string | undefined;
    let descriptionDiff: McpToolSchemaDiffEntry["descriptionDiff"];
    let fieldChanges: McpSchemaDiffFieldChange[] | undefined;

    if (!locked) {
      change = "added";
    } else if (locked.sha256 !== canonicalSha256 || annotationsDrifted) {
      change = "modified";
      previousSha256 = locked.sha256;
      const diff = buildToolSchemaDiff(
        cleanServerId,
        "drifted",
        locked.snapshot,
        actualSnap,
        locked.sha256,
        canonicalSha256,
      );
      if (locked.snapshot.description !== actualSnap.description) {
        descriptionDiff = {
          before: sanitizeMcpMetadataText(locked.snapshot.description, MAX_DESCRIPTION_PREVIEW_CHARS),
          after: descriptionPreview,
        };
      }
      const changes: McpSchemaDiffFieldChange[] = diff.changes.map((c) => ({
        path: c.path,
        kind: c.kind,
        beforePreview: formatBoundedPreview(c.before),
        afterPreview: formatBoundedPreview(c.after),
      }));
      if (annotationsDrifted) {
        changes.push({
          path: "annotations",
          kind: "changed",
          beforePreview: formatBoundedPreview(locked.annotations ?? null),
          afterPreview: formatBoundedPreview(actualAnnotations ?? null),
        });
      }
      if (changes.length > 0) {
        fieldChanges = changes;
      }
    } else {
      change = "unchanged";
      previousSha256 = locked.sha256;
    }

    const riskFlags = collectToolRiskFlags(
      tool,
      rawDesc,
      schemaInfo.oversized,
      change,
      hadLockedServer,
    );

    if (riskFlags.includes("prompt-injection-markers")) {
      warnings.push(
        `Tool "mcp:${cleanServerId}.${tool.name}" description contains suspicious prompt-injection or exfiltration markers.`,
      );
    }

    entries.push({
      toolName: tool.name,
      prefixedName: `mcp:${cleanServerId}.${tool.name}`,
      change,
      canonicalSha256,
      ...(previousSha256 ? { previousSha256 } : {}),
      descriptionPreview,
      ...(descriptionDiff ? { descriptionDiff } : {}),
      ...(fieldChanges ? { fieldChanges } : {}),
      requiredArgs: schemaInfo.requiredArgs,
      schemaBytes: schemaInfo.schemaBytes,
      riskFlags,
      ...(tool.annotations ? { annotations: { ...tool.annotations } } : {}),
    });
  }

  // Detect tools previously locked that are now absent from the server manifest.
  if (lockedServer) {
    for (const [lockedName, lockedEntry] of Object.entries(lockedServer.tools)) {
      if (seenNames.has(lockedName)) continue;
      const schemaInfo = normalizeSchemaLinear(lockedEntry.snapshot.inputSchema);
      entries.push({
        toolName: lockedName,
        prefixedName: `mcp:${cleanServerId}.${lockedName}`,
        change: "removed",
        canonicalSha256: "",
        previousSha256: lockedEntry.sha256,
        descriptionPreview: sanitizeMcpMetadataText(
          lockedEntry.snapshot.description,
          MAX_DESCRIPTION_PREVIEW_CHARS,
        ),
        requiredArgs: schemaInfo.requiredArgs,
        schemaBytes: schemaInfo.schemaBytes,
        riskFlags: ["removed-tool"],
      });
    }
  }

  entries.sort((a, b) => (a.toolName < b.toolName ? -1 : a.toolName > b.toolName ? 1 : 0));

  const counts = {
    added: entries.filter((e) => e.change === "added").length,
    modified: entries.filter((e) => e.change === "modified").length,
    removed: entries.filter((e) => e.change === "removed").length,
    unchanged: entries.filter((e) => e.change === "unchanged").length,
  };

  let status: McpSchemaDiffStatus;
  if (!hadLockedServer) {
    status = "first-connect";
  } else if (counts.added > 0 || counts.modified > 0 || counts.removed > 0) {
    status = "drifted";
  } else {
    status = "unchanged";
  }

  const activeEntries = entries.filter((e) => e.change !== "removed");
  const toolHashesSha256 = computeToolHashesDigest(activeEntries);
  const fingerprint = mcpToolsFingerprint(rawToolsForDigest);

  const summaryLines: string[] = [
    `MCP03 Pre-Run Schema Inspection for "${cleanServerId}" [${status.toUpperCase()}]`,
    `Active tools: ${activeEntries.length} (added=${counts.added}, modified=${counts.modified}, removed=${counts.removed}, unchanged=${counts.unchanged})`,
    `Manifest SHA-256: ${toolHashesSha256}`,
  ];
  for (const entry of entries) {
    const hashNote =
      entry.change === "modified"
        ? `${entry.previousSha256?.slice(0, 12) ?? "?"} -> ${entry.canonicalSha256.slice(0, 12)}`
        : entry.change === "removed"
          ? `was ${entry.previousSha256?.slice(0, 12) ?? "?"}`
          : entry.canonicalSha256.slice(0, 12);
    const flagNote = entry.riskFlags.length > 0 ? ` [${entry.riskFlags.join(", ")}]` : "";
    summaryLines.push(`- [${entry.change.toUpperCase()}] ${entry.prefixedName} (${hashNote})${flagNote}`);
  }

  return {
    serverId: cleanServerId,
    status,
    toolHashesSha256,
    fingerprint,
    discoveredCount: activeEntries.length,
    counts,
    tools: entries,
    warnings,
    summary: summaryLines.join("\n"),
  };
}

/**
 * Probes a validated stdio MCP server in read-only discovery mode (`initialize` + `tools/list` ONLY),
 * closes the child subprocess immediately before returning, and NEVER calls any tool or writes to
 * config/lockfile.
 */
export async function probeStdioMcpTools(
  config: McpServerConfig,
  options: { timeoutMs?: number } = {},
): Promise<{
  tools: McpToolDescriptor[];
  rawByToolName: Map<string, McpLockfileToolInput>;
}> {
  if (config.transport !== "stdio" || !config.command) {
    throw new Error("probeStdioMcpTools requires a validated stdio MCP server configuration.");
  }
  const launcher = validateMcpLauncherCommand(config.command, config.args ?? []);
  if (!launcher.ok || launcher.blocked) {
    throw new Error(launcher.violations[0]?.message ?? "Blocked unsafe MCP stdio launcher.");
  }
  const validated = McpServerConfigSchema.parse({
    ...config,
    allowUnsafeLauncher: false,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });

  const client = new McpClient(validated);
  try {
    await client.initialize();
    const tools = await client.listTools();
    const rawByToolName = new Map<string, McpLockfileToolInput>();
    for (const [name, snap] of client.rawToolSnapshots.entries()) {
      rawByToolName.set(name, snap);
    }
    return { tools: [...tools], rawByToolName };
  } finally {
    await client.close().catch(() => undefined);
  }
}

// ---------- Single-Use Cryptographic Human Approval Tokens (OWASP MCP03) ----------

export interface McpApprovalBindingInput {
  serverId: string;
  command: string;
  args: readonly string[];
  toolHashesSha256: string;
  ttlMs?: number;
}

export interface McpApprovalToken {
  approvalNonce: string;
  bindingDigest: string;
  serverId: string;
  command: string;
  args: readonly string[];
  toolHashesSha256: string;
  createdAt: number;
  expiresAt: number;
}

interface StoredApprovalRecord {
  token: McpApprovalToken;
  used: boolean;
}

export function computeApprovalBindingDigest(input: {
  serverId: string;
  command: string;
  args: readonly string[];
  toolHashesSha256: string;
}): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        serverId: input.serverId.trim().toLowerCase(),
        command: input.command,
        args: [...input.args],
        toolHashesSha256: input.toolHashesSha256.trim().toLowerCase(),
      }),
      "utf8",
    )
    .digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.trim().toLowerCase(), "utf8");
  const bufB = Buffer.from(b.trim().toLowerCase(), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Single-use in-memory ledger of pending MCP03 human approval tokens. */
export class McpApprovalLedger {
  private readonly records = new Map<string, StoredApprovalRecord>();
  private readonly maxRecords: number;
  private readonly now: () => number;

  constructor(options: { maxRecords?: number; now?: () => number } = {}) {
    this.maxRecords = Math.max(8, options.maxRecords ?? 64);
    this.now = options.now ?? (() => Date.now());
  }

  private pruneExpired(): void {
    const t = this.now();
    for (const [nonce, rec] of this.records) {
      if (rec.used || t > rec.token.expiresAt) {
        if (t > rec.token.expiresAt + 60_000) {
          this.records.delete(nonce);
        }
      }
    }
    while (this.records.size >= this.maxRecords) {
      const oldestKey = this.records.keys().next().value;
      if (!oldestKey) break;
      this.records.delete(oldestKey);
    }
  }

  issue(input: McpApprovalBindingInput): McpApprovalToken {
    const serverId = input.serverId.trim().toLowerCase();
    if (!SAFE_SERVER_ID_RE.test(serverId)) {
      throw new Error(`Invalid MCP serverId "${input.serverId}".`);
    }
    const launcher = validateMcpLauncherCommand(input.command, input.args);
    if (!launcher.ok || launcher.blocked) {
      throw new Error(
        launcher.violations[0]?.message ?? "Cannot issue approval token for an unsafe launcher.",
      );
    }
    const toolHashesSha256 = input.toolHashesSha256.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(toolHashesSha256)) {
      throw new Error("Invalid toolHashesSha256 digest (expected 64-char hex SHA-256).");
    }

    this.pruneExpired();
    const createdAt = this.now();
    const ttl = Math.min(MAX_APPROVAL_TTL_MS, Math.max(1_000, input.ttlMs ?? DEFAULT_APPROVAL_TTL_MS));
    const approvalNonce = randomBytes(24).toString("hex");
    const bindingDigest = computeApprovalBindingDigest({
      serverId,
      command: input.command,
      args: input.args,
      toolHashesSha256,
    });

    const token: McpApprovalToken = {
      approvalNonce,
      bindingDigest,
      serverId,
      command: input.command,
      args: [...input.args],
      toolHashesSha256,
      createdAt,
      expiresAt: createdAt + ttl,
    };
    this.records.set(approvalNonce, { token, used: false });
    return { ...token, args: [...token.args] };
  }

  peek(approvalNonce: string): StoredApprovalRecord | undefined {
    const clean = approvalNonce.trim();
    if (!clean) return undefined;
    return this.records.get(clean);
  }

  verifyAndConsume(input: {
    approvalNonce: string;
    serverId: string;
    command: string;
    args: readonly string[];
    toolHashesSha256: string;
  }):
    | { ok: true; token: McpApprovalToken }
    | {
        ok: false;
        code: "invalid-approval" | "approval-already-used" | "expired-approval" | "approval-digest-mismatch";
        reason: string;
      } {
    const cleanNonce = input.approvalNonce.trim();
    const record = cleanNonce ? this.records.get(cleanNonce) : undefined;
    if (!record) {
      return {
        ok: false,
        code: "invalid-approval",
        reason: "Unknown or missing MCP approval token. Re-inspect tools before approving.",
      };
    }
    if (record.used) {
      return {
        ok: false,
        code: "approval-already-used",
        reason: "This MCP approval token has already been used. Re-inspect tools for a fresh token.",
      };
    }
    if (this.now() > record.token.expiresAt) {
      record.used = true;
      return {
        ok: false,
        code: "expired-approval",
        reason: "MCP approval token expired. Re-inspect tools to review fresh schemas before approving.",
      };
    }

    const expectedDigest = computeApprovalBindingDigest({
      serverId: input.serverId,
      command: input.command,
      args: input.args,
      toolHashesSha256: input.toolHashesSha256,
    });
    if (!constantTimeHexEqual(record.token.bindingDigest, expectedDigest)) {
      return {
        ok: false,
        code: "approval-digest-mismatch",
        reason:
          "MCP server command, arguments, or discovered tool schemas changed since inspection. Stale approval token rejected — re-inspect and approve the updated diff.",
      };
    }

    record.used = true;
    return { ok: true, token: { ...record.token, args: [...record.token.args] } };
  }
}

const defaultApprovalLedger = new McpApprovalLedger();

/**
 * Generates a single-use cryptographic `approvalNonce` bound to the exact
 * `(serverId, command, args, toolHashesSha256)` digest.
 */
export function createApprovalToken(
  input: McpApprovalBindingInput,
  ledger: McpApprovalLedger = defaultApprovalLedger,
): McpApprovalToken {
  return ledger.issue(input);
}

export interface ApproveAndPinMcpServerInput {
  serverId: string;
  command: string;
  args: readonly string[];
  approvalNonce: string;
  humanConfirmed: boolean;
  discoveredTools: readonly McpLockfileToolInput[];
  expectedToolHashesSha256?: string;
}

export interface ApproveAndPinMcpServerDeps {
  lockfileStore: McpLockfileStore;
  ledger?: McpApprovalLedger;
}

export type ApproveAndPinMcpServerResult =
  | {
      ok: true;
      serverId: string;
      pinnedToolCount: number;
      toolHashesSha256: string;
      lockedEntry: McpServerLockEntry;
    }
  | {
      ok: false;
      code:
        | "human-confirmation-required"
        | "validation-failed"
        | "invalid-approval"
        | "approval-already-used"
        | "expired-approval"
        | "approval-digest-mismatch";
      reason: string;
    };

/**
 * Verifies explicit human confirmation and the single-use `approvalNonce` against the exact
 * `(serverId, command, args, toolHashesSha256)` digest, then durably pins the tools into
 * `McpLockfileStore` (via `writeFileDurably` / `SealedDocument`). Zero writes happen if any check fails.
 */
export async function approveAndPinMcpServer(
  input: ApproveAndPinMcpServerInput,
  deps: ApproveAndPinMcpServerDeps,
): Promise<ApproveAndPinMcpServerResult> {
  if (input.humanConfirmed !== true) {
    return {
      ok: false,
      code: "human-confirmation-required",
      reason: "Explicit human confirmation is required before pinning MCP tools.",
    };
  }

  const serverId = input.serverId.trim().toLowerCase();
  if (!SAFE_SERVER_ID_RE.test(serverId)) {
    return {
      ok: false,
      code: "validation-failed",
      reason: `Invalid MCP serverId "${input.serverId}".`,
    };
  }

  const launcher = validateMcpLauncherCommand(input.command, input.args);
  if (!launcher.ok || launcher.blocked) {
    return {
      ok: false,
      code: "validation-failed",
      reason:
        launcher.violations[0]?.message ?? "Blocked unsafe MCP launcher during approval/pinning.",
    };
  }

  const toolsToPin: McpLockfileToolInput[] = input.discoveredTools.map((tool) => {
    const rawDesc = typeof tool.description === "string" ? tool.description : "";
    const snapshot = normalizeToolSnapshot({
      name: tool.name,
      description:
        rawDesc.length > MAX_RAW_SNAPSHOT_DESCRIPTION_CHARS
          ? rawDesc.slice(0, MAX_RAW_SNAPSHOT_DESCRIPTION_CHARS)
          : rawDesc,
      ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
    });
    return {
      ...snapshot,
      ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
    };
  });

  const actualToolHashesSha256 = computeToolInputsDigest(toolsToPin);
  if (
    input.expectedToolHashesSha256 !== undefined &&
    !constantTimeHexEqual(input.expectedToolHashesSha256, actualToolHashesSha256)
  ) {
    return {
      ok: false,
      code: "approval-digest-mismatch",
      reason:
        "Discovered tool hashes do not match the expected MCP03 diff digest. Re-inspect before approving.",
    };
  }

  const ledger = deps.ledger ?? defaultApprovalLedger;
  const verification = ledger.verifyAndConsume({
    approvalNonce: input.approvalNonce,
    serverId,
    command: input.command,
    args: input.args,
    toolHashesSha256: actualToolHashesSha256,
  });
  if (!verification.ok) {
    return verification;
  }

  const lockedEntry = await deps.lockfileStore.approveServerTools(serverId, toolsToPin);
  return {
    ok: true,
    serverId,
    pinnedToolCount: Object.keys(lockedEntry.tools).length,
    toolHashesSha256: actualToolHashesSha256,
    lockedEntry,
  };
}
