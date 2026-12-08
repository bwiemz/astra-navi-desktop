import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";
import {
  McpServerConfigSchema,
  validateMcpHttpUrl,
  validateMcpStdioLauncher,
  type McpServerConfig,
} from "./mcpClient.ts";
import { withoutSecrets } from "./secrets.ts";
import type {
  McpDirectoryPreset,
  McpDirectoryToolPolicy,
  McpPresetCategory,
  McpPresetConfigInputs,
  RedactedMcpServerConfigPreview,
} from "../shared/mcpDirectoryIpc.ts";

/**
 * Curated 1-Click MCP Server Directory (OWASP MCP02 / MCP04 supply-chain hygiene).
 *
 * Every preset ships with an immutable, version-pinned package specifier (`@scope/pkg@1.2.3`
 * or `pkg==1.2.3`) that passes `validateMcpStdioLauncher` cleanly with zero unpinned tags
 * and zero shell wrappers. Secret environment variables are explicitly flagged for masked UI
 * input and redaction across logs, previews, and IPC responses.
 */

const SAFE_SERVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SHELL_METACHAR_RE = /(?:[;|`<>]|&&|\|\||\$\(|\$\{)/;
const SHELL_WRAPPER_TEXT_RE =
  /(?:^|[\s"'\\/])(?:(?:ba|z|da|k|c|tc|fi)?sh\s+-[A-Za-z]*c|cmd(?:\.exe)?\s+\/[ck]|(?:power)?shell(?:\.exe)?\s+-(?:c|command|enc|encodedcommand))\b/i;

export const FORBIDDEN_ENV_KEYS = new Set([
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

const SECRET_ENV_NAME_RE =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|KEY|APIKEY|AUTH|CREDENTIAL|COOKIE|BEARER|PAT)(?:$|_)/i;

export const MCP_DIRECTORY_CATEGORIES: readonly McpPresetCategory[] = [
  "local-files",
  "developer",
  "knowledge",
  "smart-home",
  "data",
  "web",
] as const;

export const MCP_DIRECTORY_PRESETS: readonly McpDirectoryPreset[] = [
  {
    id: "filesystem",
    name: "Local Filesystem",
    tagline: "Scoped read/write access to specific folders you allow.",
    description:
      "Gives Astra Navi structured file search, read, and approval-gated edit tools strictly inside the directories you list.",
    category: "local-files",
    riskBadge: "approval-gated",
    ecosystem: "npm",
    packageSpec: "@modelcontextprotocol/server-filesystem@2025.12.18",
    command: "npx",
    baseArgs: ["-y", "@modelcontextprotocol/server-filesystem@2025.12.18"],
    argSlots: [
      {
        id: "allowedDirs",
        label: "Allowed folder path(s)",
        description: "One absolute folder path per line. The server cannot leave these roots.",
        required: true,
        kind: "path",
        placeholder: "/home/user/Documents/Notes",
        multiple: true,
      },
    ],
    envSlots: [],
    defaultToolPolicy: "ask",
    defaultToolPermissions: {
      read_file: "auto-read-only",
      read_text_file: "auto-read-only",
      list_directory: "auto-read-only",
      search_files: "auto-read-only",
      get_file_info: "auto-read-only",
      list_allowed_directories: "auto-read-only",
      write_file: "ask",
      edit_file: "ask",
      create_directory: "ask",
      move_file: "ask",
    },
    readOnlyAutoAllow: false,
    setupNotes:
      "Requires Node.js (`npx`). Pick narrow project or notes folders rather than your entire home directory. Write/move tools always prompt for confirmation.",
  },
  {
    id: "github",
    name: "GitHub",
    tagline: "Issues, pull requests, repositories, and code search via GitHub API.",
    description:
      "Connects Astra Navi to GitHub using a fine-grained Personal Access Token. All repository writes and network actions remain approval-gated.",
    category: "developer",
    riskBadge: "network",
    ecosystem: "npm",
    packageSpec: "@modelcontextprotocol/server-github@2025.4.8",
    command: "npx",
    baseArgs: ["-y", "@modelcontextprotocol/server-github@2025.4.8"],
    argSlots: [],
    envSlots: [
      {
        key: "GITHUB_PERSONAL_ACCESS_TOKEN",
        label: "GitHub Personal Access Token",
        description:
          "Fine-grained PAT scoped only to the repositories and read/write permissions you want.",
        required: true,
        secret: true,
        placeholder: "github_pat_...",
        format: "token",
      },
    ],
    defaultToolPolicy: "ask",
    defaultToolPermissions: {
      get_file_contents: "ask",
      search_repositories: "ask",
      list_issues: "ask",
      create_issue: "ask",
      create_pull_request: "ask",
      push_files: "ask",
    },
    readOnlyAutoAllow: false,
    setupNotes:
      "Requires Node.js (`npx`). Use a fine-grained GitHub PAT with minimal repo scopes; the token is masked in Settings and stored sealed at rest.",
  },
  {
    id: "git",
    name: "Local Git Repository",
    tagline: "Inspect git status, diff, log, and branches on a local repository.",
    description:
      "Runs the official Python Git MCP server pinned to an exact version. Read-only inspection tools default to auto-read-only while commits and branch changes require explicit approval.",
    category: "developer",
    riskBadge: "read-only-default",
    ecosystem: "pypi",
    packageSpec: "mcp-server-git==2026.1.14",
    command: "uvx",
    baseArgs: ["mcp-server-git==2026.1.14"],
    argSlots: [
      {
        id: "repository",
        label: "Git repository path",
        description: "Absolute path to a local git checkout.",
        required: true,
        kind: "path",
        flag: "--repository",
        placeholder: "/home/user/Projects/my-repo",
      },
    ],
    envSlots: [],
    defaultToolPolicy: "auto-read-only",
    defaultToolPermissions: {
      git_status: "auto-read-only",
      git_diff_unstaged: "auto-read-only",
      git_diff_staged: "auto-read-only",
      git_diff: "auto-read-only",
      git_log: "auto-read-only",
      git_show: "auto-read-only",
      git_branch: "auto-read-only",
      git_add: "ask",
      git_commit: "ask",
      git_reset: "ask",
      git_checkout: "ask",
      git_create_branch: "ask",
    },
    readOnlyAutoAllow: true,
    setupNotes:
      "Requires `uv` (`uvx`). Read-only status/diff/log commands run cleanly before outside text enters chat; commits, resets, and checkouts always ask.",
  },
  {
    id: "obsidian-vault",
    name: "Obsidian Vault",
    tagline: "Search and read local Markdown notes in your Obsidian vault.",
    description:
      "Exposes your Obsidian Markdown vault through a pinned local server so Astra Navi can search notes, backlinks, and headings without cloud uploads.",
    category: "knowledge",
    riskBadge: "read-only-default",
    ecosystem: "npm",
    packageSpec: "obsidian-mcp@1.1.0",
    command: "npx",
    baseArgs: ["-y", "obsidian-mcp@1.1.0"],
    argSlots: [
      {
        id: "vaultPath",
        label: "Obsidian vault folder",
        description: "Absolute path to your Obsidian vault directory.",
        required: true,
        kind: "path",
        placeholder: "/home/user/Obsidian/MainVault",
      },
    ],
    envSlots: [
      {
        key: "OBSIDIAN_API_KEY",
        label: "Local REST API key (optional)",
        description: "Only needed if pairing with Obsidian Local REST API plugin.",
        required: false,
        secret: true,
        placeholder: "Optional API key",
        format: "token",
      },
    ],
    defaultToolPolicy: "auto-read-only",
    defaultToolPermissions: {
      read_note: "auto-read-only",
      search_notes: "auto-read-only",
      list_notes: "auto-read-only",
      write_note: "ask",
      delete_note: "deny",
    },
    readOnlyAutoAllow: true,
    setupNotes:
      "Requires Node.js (`npx`). Note deletion is denied by default; edits require explicit confirmation.",
  },
  {
    id: "home-assistant",
    name: "Home Assistant",
    tagline: "Read sensors and trigger approval-gated smart-home actions on your LAN.",
    description:
      "Connects to your local Home Assistant instance over LAN/HTTPS using a long-lived access token. Device actuation always asks before running.",
    category: "smart-home",
    riskBadge: "approval-gated",
    ecosystem: "pypi",
    packageSpec: "ha-mcp==0.4.2",
    command: "uvx",
    baseArgs: ["ha-mcp==0.4.2"],
    argSlots: [],
    envSlots: [
      {
        key: "HOMEASSISTANT_URL",
        label: "Home Assistant URL",
        description: "LAN or HTTPS URL (e.g. http://192.168.1.50:8123 or https://home.local).",
        required: true,
        secret: false,
        placeholder: "http://192.168.1.50:8123",
        format: "url",
      },
      {
        key: "HOMEASSISTANT_TOKEN",
        label: "Long-Lived Access Token",
        description: "Create under Home Assistant Profile -> Security -> Long-Lived Access Tokens.",
        required: true,
        secret: true,
        placeholder: "eyJhbGciOi...",
        format: "token",
      },
    ],
    defaultToolPolicy: "ask",
    defaultToolPermissions: {
      get_state: "auto-read-only",
      list_entities: "auto-read-only",
      call_service: "ask",
    },
    readOnlyAutoAllow: false,
    setupNotes:
      "Requires `uv` (`uvx`). Plaintext `http://` is restricted to localhost/private LAN addresses; public hosts must use `https://`. Token is masked and redacted.",
  },
  {
    id: "sqlite-readonly",
    name: "SQLite (Read-Only)",
    tagline: "Query local SQLite databases with write and DDL tools denied by default.",
    description:
      "Inspects schemas and executes SELECT queries against a local SQLite database file while blocking write_query and create_table via MCP02 per-tool scoping.",
    category: "data",
    riskBadge: "read-only-default",
    ecosystem: "pypi",
    packageSpec: "mcp-server-sqlite==2025.4.25",
    command: "uvx",
    baseArgs: ["mcp-server-sqlite==2025.4.25"],
    argSlots: [
      {
        id: "dbPath",
        label: "SQLite database path",
        description: "Absolute path to an existing `.db` or `.sqlite` file.",
        required: true,
        kind: "path",
        flag: "--db-path",
        placeholder: "/home/user/data/analytics.sqlite",
      },
    ],
    envSlots: [],
    defaultToolPolicy: "auto-read-only",
    defaultToolPermissions: {
      read_query: "auto-read-only",
      list_tables: "auto-read-only",
      describe_table: "auto-read-only",
      write_query: "deny",
      create_table: "deny",
      append_insight: "ask",
    },
    readOnlyAutoAllow: true,
    setupNotes:
      "Requires `uv` (`uvx`). `write_query` and `create_table` are explicitly denied in the preset policy so the database stays read-only.",
  },
  {
    id: "fetch",
    name: "Web Fetch",
    tagline: "Fetch and extract Markdown content from explicit URLs on demand.",
    description:
      "Pinned official fetch MCP server for converting public web pages to clean Markdown. Every fetch is approval-gated and taints the turn as outside text.",
    category: "web",
    riskBadge: "network",
    ecosystem: "pypi",
    packageSpec: "mcp-server-fetch==2025.4.7",
    command: "uvx",
    baseArgs: ["mcp-server-fetch==2025.4.7"],
    argSlots: [
      {
        id: "userAgent",
        label: "Custom User-Agent (optional)",
        description: "Optional HTTP User-Agent string identifying Astra Navi.",
        required: false,
        kind: "string",
        flag: "--user-agent",
        placeholder: "AstraNavi/1.0",
      },
    ],
    envSlots: [],
    defaultToolPolicy: "ask",
    defaultToolPermissions: {
      fetch: "ask",
    },
    readOnlyAutoAllow: false,
    setupNotes:
      "Requires `uv` (`uvx`). Network responses always mark the turn as outside-text tainted so follow-up local actions require approval.",
  },
  {
    id: "memory-graph",
    name: "Knowledge Graph Memory",
    tagline: "Local JSONL entity-relation graph stored in a dedicated file.",
    description:
      "Official pinned MCP knowledge-graph server for structured entities, relations, and observations stored locally without external cloud dependencies.",
    category: "knowledge",
    riskBadge: "approval-gated",
    ecosystem: "npm",
    packageSpec: "@modelcontextprotocol/server-memory@2025.11.25",
    command: "npx",
    baseArgs: ["-y", "@modelcontextprotocol/server-memory@2025.11.25"],
    argSlots: [],
    envSlots: [
      {
        key: "MEMORY_FILE_PATH",
        label: "Graph storage file path (optional)",
        description: "Optional local path where the knowledge graph JSONL file is stored.",
        required: false,
        secret: false,
        placeholder: "/home/user/astra-knowledge-graph.json",
        format: "path",
      },
    ],
    defaultToolPolicy: "ask",
    defaultToolPermissions: {
      read_graph: "auto-read-only",
      search_nodes: "auto-read-only",
      open_nodes: "auto-read-only",
      create_entities: "ask",
      create_relations: "ask",
      add_observations: "ask",
      delete_entities: "ask",
      delete_observations: "ask",
      delete_relations: "ask",
    },
    readOnlyAutoAllow: false,
    setupNotes:
      "Requires Node.js (`npx`). Graph reads can run safely while mutations and deletions require explicit human approval.",
  },
];

export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function containsShellInjection(value: string): boolean {
  return SHELL_METACHAR_RE.test(value) || SHELL_WRAPPER_TEXT_RE.test(value);
}

export function isSecretEnvKey(key: string): boolean {
  return SECRET_ENV_NAME_RE.test(key.trim());
}

/** Expands leading `~` and canonicalizes to an absolute OS path without touching the filesystem. */
export function canonicalizePresetPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return resolvePath(homedir());
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolvePath(homedir(), trimmed.slice(2));
  }
  return resolvePath(trimmed);
}

/** Renders a shell-safe display preview of `(command, args)` without ever executing a shell. */
export function renderPinnedCommandPreview(command: string, args: readonly string[]): string {
  const formatToken = (tok: string): string =>
    /\s/.test(tok) ? `"${tok.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : tok;
  return [command, ...args].map(formatToken).join(" ");
}

/** Returns a redacted view of `McpServerConfig` safe for IPC responses, UI previews, and logs. */
export function redactMcpServerConfig(
  config: McpServerConfig,
  explicitSecretEnvKeys: readonly string[] = [],
): RedactedMcpServerConfigPreview {
  const explicitSet = new Set(explicitSecretEnvKeys.map((k) => k.trim()));
  const envEntries = Object.entries(config.env ?? {});
  const envKeys: string[] = [];
  const secretEnvKeys: string[] = [];
  const redactedEnv: Record<string, string> = {};

  for (const [key, value] of envEntries) {
    envKeys.push(key);
    const isSecret = explicitSet.has(key) || isSecretEnvKey(key) || withoutSecrets(value) !== value;
    if (isSecret) {
      secretEnvKeys.push(key);
      redactedEnv[key] = "[redacted]";
    } else {
      redactedEnv[key] = withoutSecrets(value);
    }
  }

  const toolPermissions: Record<string, McpDirectoryToolPolicy> | undefined = config.toolPermissions
    ? { ...config.toolPermissions }
    : undefined;

  return {
    id: config.id,
    name: config.name?.trim() || config.id,
    transport: "stdio",
    enabled: config.enabled !== false,
    command: config.command ?? "",
    args: [...(config.args ?? [])],
    ...(config.cwd ? { cwd: config.cwd } : {}),
    envKeys,
    secretEnvKeys,
    redactedEnv,
    readOnlyAutoAllow: config.readOnlyAutoAllow === true,
    alwaysOffer: config.alwaysOffer === true,
    ...(toolPermissions ? { toolPermissions } : {}),
  };
}

/** Scrubs explicit secret values (longest-first) AND generic credential patterns from any error/log string. */
export function scrubMcpSecretText(
  text: string,
  secretValues: readonly string[] = [],
): string {
  let out = text;
  const ordered = [...secretValues]
    .filter((secret) => secret.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of ordered) {
    out = out.replaceAll(secret, "[redacted]");
  }
  return withoutSecrets(out);
}

export function getMcpDirectoryPreset(presetId: string): McpDirectoryPreset | undefined {
  const normalized = presetId.trim().toLowerCase();
  return MCP_DIRECTORY_PRESETS.find((preset) => preset.id === normalized);
}

export function listMcpDirectoryPresets(filter?: {
  category?: McpPresetCategory;
  query?: string;
}): McpDirectoryPreset[] {
  const category = filter?.category;
  const query = filter?.query?.trim().toLowerCase() ?? "";
  return MCP_DIRECTORY_PRESETS.filter((preset) => {
    if (category && preset.category !== category) return false;
    if (!query) return true;
    const haystack = [
      preset.id,
      preset.name,
      preset.tagline,
      preset.description,
      preset.category,
      preset.riskBadge,
      preset.packageSpec,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });
}

export type BuildPresetServerConfigResult =
  | {
      ok: true;
      preset: McpDirectoryPreset;
      config: McpServerConfig;
      preview: RedactedMcpServerConfigPreview;
      secretEnvKeys: string[];
      renderedCommand: string;
    }
  | {
      ok: false;
      reason: string;
      fieldErrors: Record<string, string>;
    };

function normalizeArgSlotValues(
  raw: string | readonly string[] | undefined,
  multiple: boolean,
  defaultValue?: string,
): string[] {
  if (raw === undefined) {
    return defaultValue?.trim() ? [defaultValue.trim()] : [];
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => item.trim()).filter(Boolean);
  }
  const str = typeof raw === "string" ? raw : "";
  if (multiple) {
    // Reject NUL/CR/control chars other than line separators before splitting multiline paths.
    return str
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }
  const trimmed = str.trim();
  return trimmed ? [trimmed] : [];
}

/**
 * Validates user-supplied inputs for a curated MCP directory preset and constructs an
 * OWASP MCP04-compliant `McpServerConfig` validated against both `validateMcpStdioLauncher`
 * and `McpServerConfigSchema`.
 */
export function buildPresetServerConfig(
  presetId: string,
  inputs: McpPresetConfigInputs = {},
): BuildPresetServerConfigResult {
  const preset = getMcpDirectoryPreset(presetId);
  if (!preset) {
    return {
      ok: false,
      reason: `Unknown MCP directory preset "${presetId}".`,
      fieldErrors: { presetId: "Unknown preset." },
    };
  }

  const fieldErrors: Record<string, string> = {};

  const serverId = (inputs.serverId ?? preset.id).trim().toLowerCase();
  if (!SAFE_SERVER_ID_RE.test(serverId)) {
    fieldErrors["serverId"] =
      "Server ID must start with a lowercase letter or digit and use only a-z, 0-9, '-', or '_'.";
  }

  const name = (inputs.name ?? preset.name).trim();
  if (!name || name.length > 80 || hasControlChars(name)) {
    fieldErrors["name"] = "Display name must be 1-80 printable characters without control chars.";
  }

  let cwd: string | undefined;
  if (inputs.cwd !== undefined && inputs.cwd.trim().length > 0) {
    const rawCwd = inputs.cwd;
    if (hasControlChars(rawCwd) || containsShellInjection(rawCwd)) {
      fieldErrors["cwd"] = "Working directory contains forbidden control or shell characters.";
    } else if (rawCwd.trim().startsWith("-")) {
      fieldErrors["cwd"] = "Working directory must not start with '-'.";
    } else {
      cwd = canonicalizePresetPath(rawCwd);
    }
  }

  const args: string[] = [...preset.baseArgs];

  for (const slot of preset.argSlots) {
    const rawInput = inputs.args?.[slot.id];
    // For single-value slots, check raw input for embedded newlines/control chars BEFORE trimming.
    if (typeof rawInput === "string" && !slot.multiple && hasControlChars(rawInput)) {
      fieldErrors[`arg:${slot.id}`] = `${slot.label} contains forbidden control characters.`;
      continue;
    }
    if (typeof rawInput === "string" && slot.multiple) {
      // Allow \n and \r as line delimiters for multi-line path inputs, forbid NUL and other controls.
      const withoutNewlines = rawInput.replace(/[\r\n]/g, "");
      if (hasControlChars(withoutNewlines)) {
        fieldErrors[`arg:${slot.id}`] = `${slot.label} contains forbidden control characters.`;
        continue;
      }
    }
    if (Array.isArray(rawInput) && rawInput.some((v) => typeof v !== "string" || hasControlChars(v))) {
      fieldErrors[`arg:${slot.id}`] = `${slot.label} contains forbidden control characters.`;
      continue;
    }

    const values = normalizeArgSlotValues(rawInput, slot.multiple === true, slot.defaultValue);
    if (values.length === 0) {
      if (slot.required) {
        fieldErrors[`arg:${slot.id}`] = `${slot.label} is required.`;
      }
      continue;
    }
    if (values.length > 16) {
      fieldErrors[`arg:${slot.id}`] = `${slot.label} accepts at most 16 entries.`;
      continue;
    }

    for (const rawVal of values) {
      if (rawVal.length > 512) {
        fieldErrors[`arg:${slot.id}`] = `${slot.label} exceeds 512 characters.`;
        break;
      }
      if (hasControlChars(rawVal)) {
        fieldErrors[`arg:${slot.id}`] = `${slot.label} contains forbidden control characters.`;
        break;
      }
      if (containsShellInjection(rawVal)) {
        fieldErrors[`arg:${slot.id}`] =
          `${slot.label} contains forbidden shell metacharacters or shell wrapper syntax.`;
        break;
      }

      if (slot.kind === "path") {
        if (rawVal.startsWith("-")) {
          fieldErrors[`arg:${slot.id}`] =
            `${slot.label} must be a filesystem path (cannot start with '-').`;
          break;
        }
        const canonical = canonicalizePresetPath(rawVal);
        if (slot.flag) args.push(slot.flag);
        args.push(canonical);
      } else if (slot.kind === "url") {
        const checked = validateMcpHttpUrl(rawVal);
        if (!checked.ok) {
          fieldErrors[`arg:${slot.id}`] = `${slot.label}: ${checked.reason}`;
          break;
        }
        if (slot.flag) args.push(slot.flag);
        args.push(checked.url.toString());
      } else {
        if (rawVal.startsWith("-")) {
          fieldErrors[`arg:${slot.id}`] = `${slot.label} must not start with '-'.`;
          break;
        }
        if (slot.flag) args.push(slot.flag);
        args.push(rawVal);
      }
    }
  }

  const declaredEnvMap = new Map(preset.envSlots.map((slot) => [slot.key, slot]));
  const env: Record<string, string> = {};
  const secretEnvKeys: string[] = [];

  // Reject any undeclared or forbidden env overrides supplied by caller.
  for (const [rawKey, rawVal] of Object.entries(inputs.env ?? {})) {
    const key = rawKey.trim();
    if (!key) continue;
    if (FORBIDDEN_ENV_KEYS.has(key.toUpperCase()) || !SAFE_ENV_KEY_RE.test(key)) {
      fieldErrors[`env:${key}`] = `Environment variable "${key}" is blocked for security.`;
      continue;
    }
    if (!declaredEnvMap.has(key)) {
      fieldErrors[`env:${key}`] =
        `Unexpected environment variable "${key}" is not declared by preset "${preset.id}".`;
      continue;
    }
    if (typeof rawVal !== "string") {
      fieldErrors[`env:${key}`] = `Environment variable "${key}" must be a string.`;
    }
  }

  for (const slot of preset.envSlots) {
    if (slot.secret) secretEnvKeys.push(slot.key);
    const rawVal = inputs.env?.[slot.key] ?? slot.defaultValue ?? "";
    if (typeof rawVal !== "string") {
      fieldErrors[`env:${slot.key}`] = `${slot.label} must be a string.`;
      continue;
    }
    if (hasControlChars(rawVal)) {
      fieldErrors[`env:${slot.key}`] = `${slot.label} contains forbidden control characters.`;
      continue;
    }
    const trimmed = rawVal.trim();
    if (!trimmed) {
      if (slot.required) {
        fieldErrors[`env:${slot.key}`] = `${slot.label} (${slot.key}) is required.`;
      }
      continue;
    }
    if (FORBIDDEN_ENV_KEYS.has(slot.key.toUpperCase())) {
      fieldErrors[`env:${slot.key}`] = `Environment variable "${slot.key}" is blocked for security.`;
      continue;
    }
    if (!slot.secret && containsShellInjection(trimmed)) {
      fieldErrors[`env:${slot.key}`] =
        `${slot.label} contains forbidden shell metacharacters or shell wrapper syntax.`;
      continue;
    }
    if (slot.format === "url") {
      const checked = validateMcpHttpUrl(trimmed);
      if (!checked.ok) {
        fieldErrors[`env:${slot.key}`] = `${slot.label}: ${checked.reason}`;
        continue;
      }
      env[slot.key] = checked.url.toString().replace(/\/$/, "");
    } else if (slot.format === "path") {
      if (trimmed.startsWith("-")) {
        fieldErrors[`env:${slot.key}`] = `${slot.label} must be a path (cannot start with '-').`;
        continue;
      }
      env[slot.key] = canonicalizePresetPath(trimmed);
    } else {
      env[slot.key] = trimmed;
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    const firstMsg = Object.values(fieldErrors)[0] ?? "Invalid preset configuration inputs.";
    return { ok: false, reason: firstMsg, fieldErrors };
  }

  const launcherCheck = validateMcpStdioLauncher(preset.command, args);
  if (!launcherCheck.ok || launcherCheck.blocked || launcherCheck.violations.length > 0) {
    const msg =
      launcherCheck.violations[0]?.message ??
      `Preset "${preset.id}" failed OWASP MCP04 launcher validation.`;
    return {
      ok: false,
      reason: msg,
      fieldErrors: { launcher: msg },
    };
  }

  const candidate = {
    id: serverId,
    name,
    transport: "stdio" as const,
    enabled: true,
    command: preset.command,
    args,
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(cwd ? { cwd } : {}),
    readOnlyAutoAllow:
      inputs.readOnlyAutoAllow !== undefined
        ? inputs.readOnlyAutoAllow === true
        : preset.readOnlyAutoAllow,
    alwaysOffer:
      inputs.alwaysOffer !== undefined ? inputs.alwaysOffer === true : preset.alwaysOffer === true,
    ...(preset.defaultToolPermissions
      ? { toolPermissions: { ...preset.defaultToolPermissions } }
      : {}),
  };

  const parsed = McpServerConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    const msg = parsed.error.issues[0]?.message ?? "Invalid MCP server configuration.";
    return {
      ok: false,
      reason: msg,
      fieldErrors: { config: msg },
    };
  }

  const config = parsed.data;
  const preview = redactMcpServerConfig(config, secretEnvKeys);
  const renderedCommand = renderPinnedCommandPreview(config.command ?? "", config.args ?? []);

  return {
    ok: true,
    preset,
    config,
    preview,
    secretEnvKeys,
    renderedCommand,
  };
}

/** Validates every built-in directory preset's base launcher against `validateMcpStdioLauncher`. */
export function validateAllDirectoryPresets(): {
  ok: boolean;
  results: { presetId: string; ok: boolean; violations: string[] }[];
} {
  const results = MCP_DIRECTORY_PRESETS.map((preset) => {
    const check = validateMcpStdioLauncher(preset.command, preset.baseArgs);
    return {
      presetId: preset.id,
      ok: check.ok && !check.blocked && check.violations.length === 0 && check.warnings.length === 0,
      violations: check.violations.map((v) => v.message),
    };
  });
  return {
    ok: results.every((r) => r.ok),
    results,
  };
}
