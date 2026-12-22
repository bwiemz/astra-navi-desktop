import { MOODS } from "../../shared/ipc.ts";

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

export function mcpRequestCancelledError(method: string, signal: AbortSignal): Error {
  const raw: unknown = signal.reason;
  const why = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
  return new Error(`Stopped: ${why || "the run was aborted."} (MCP request "${method}" given up)`);
}

export {
  MAX_OUTPUT_CHARS,
  MAX_STDIO_BUFFER_BYTES,
  MAX_HTTP_RESPONSE_BYTES,
  MAX_TOOLS_PER_SERVER,
  MAX_TOOL_DESCRIPTION_CHARS,
  MAX_INPUT_SCHEMA_BYTES,
  MAX_INPUT_SCHEMA_DEPTH,
  MAX_CALL_CONTENT_ITEMS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_RECONNECT_BASE_MS,
  DEFAULT_RECONNECT_MAX_MS,
  DEFAULT_MAX_RECONNECT_ATTEMPTS,
  DEFAULT_STABLE_CONNECTION_MS,
  BLOCKED_METADATA_HOSTS,
  SAFE_ENV_KEYS,
  FORBIDDEN_ENV_KEYS,
  SAFE_TOOL_NAME_RE,
  MOOD_TAG_RE,
  ALLOWED_FLAG_TAG_SEQUENCES,
  POSIX_SHELL_BINARIES,
  WINDOWS_SHELL_BINARIES,
  LAUNCHER_PREFIX_BINARIES,
  NODE_EPHEMERAL_RUNNERS,
  SAFE_SESSION_ID_RE,
  EXACT_NPM_VERSION_RE,
  EXACT_PYTHON_PIN_RE,
};
