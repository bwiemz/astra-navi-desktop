import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { PolicyContext } from "./permissions.ts";

/**
 * What makes a thing she might touch risky: a path where passwords, keys or sign-in
 * data are kept, a shell command that reaches such a place or cannot be read, a web
 * address that points back at this computer or network. `permissions.ts` turns these
 * into allow or ask; nothing here decides.
 */

/** Places that hold passwords, keys, tokens, messages or browser sessions. Touching them always asks. */
const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)\.(aws|azure|kube)(\/|$)/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)\.claude(\/|$)/,
  /(^|\/)\.config\/(anthropic|gh|gcloud|rclone|fish|discord|Signal|Element|Slack|telegram-desktop|1Password|Bitwarden|keepassxc)(\/|$)/i,
  /(^|\/)\.password-store(\/|$)/,
  /(^|\/)\.config\/(git\/credentials|sops|kwalletrc)(\/|$)/,
  /(^|\/)\.local\/share\/(keyrings|kwalletd|fish|TelegramDesktop)(\/|$)/,
  /(^|\/)\.(mozilla|librewolf|thunderbird|zen)(\/|$)/,
  /(^|\/)\.var\/app(\/|$)/,
  /(^|\/)\.config\/(google-chrome|chromium|BraveSoftware|vivaldi|microsoft-edge|opera)[^/]*(\/|$)/i,
  /(^|\/)\.(netrc|git-credentials|pgpass|npmrc|pypirc)$/,
  /(^|\/)\.(bash|zsh|python|node_repl|psql|mysql|sqlite)_history$/,
  /(^|\/)\.env(\.[\w.-]+)?$/,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/,
  /\.(pem|key|p12|pfx|kdbx)$/i,
  /^\/etc\/(shadow|gshadow|sudoers)(\b|\.d\/)/,
  // Nearly everything under /proc describes running programs, their environment included.
  /^\/proc\/(?!(?:cpuinfo|meminfo|version|uptime|loadavg|stat|mounts|partitions|swaps)$)/,
  // Shell and login files often hold `export TOKEN=...` lines.
  /(^|\/)\.(bashrc|bash_profile|bash_login|profile|zshrc|zshenv|zprofile|zlogin|xprofile|pam_environment)$/,
  /(^|\/)\.gitconfig$/,
  /(^|\/)\.config\/(git\/config|environment\.d)(\/|$)/,
  /^\/run\/user\/\d+(\/|$)/,
  /(credentials|secrets?)\.(json|ya?ml|toml|ini)$/i,
  // Her own settings, memory and records. If she could rewrite these unasked she could
  // give herself permissions, and the settings can hold a search key.
  /(^|\/)\.local\/share\/(?:astra-navi|ai-chan)(\/|$)/,
  // Anything placed here runs by itself at login or when a menu entry is clicked.
  /(^|\/)\.config\/(autostart|systemd)(\/|$)/,
  /(^|\/)\.local\/share\/applications(\/|$)/,
];

export const SENSITIVE_REASON =
  "This touches a place where passwords, keys or sign-in data are kept.";
export const BROAD_REASON =
  "This reaches across folders where passwords, keys or sign-in data are kept.";

function canonicalSync(path: string): string {
  if (!isAbsolute(path)) return path;
  let current = path;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(current), ...tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

function normalizeComparePath(path: string): string {
  const canon = canonicalSync(path).split(sep).join("/").replace(/\/+$/, "") || "/";
  return process.platform === "win32" ? canon.toLowerCase() : canon;
}

export function isSensitivePath(path: string): boolean {
  const normalized = path.split(sep).join("/").replace(/^[a-zA-Z]:(?=\/)/, "");
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** As `isSensitivePath`, and also true inside her own data folders, wherever those are. */
export function isPrivatePath(path: string, context: PolicyContext): boolean {
  if (isSensitivePath(path)) return true;
  const normalized = normalizeComparePath(path);
  return (context.privateDirs ?? []).some((dir) => {
    const folder = normalizeComparePath(dir);
    return (
      folder.replace(/^[a-z]:(?=\/|$)/i, "").length > 1 &&
      (normalized === folder || normalized.startsWith(`${folder}/`))
    );
  });
}

/**
 * True for a folder so high up that searching it sweeps through private places too:
 * the home folder and everything above it, and the folders where apps keep their data.
 */
export function isBroadPath(path: string, home: string): boolean {
  const normalized = normalizeComparePath(path);
  const homeDir = normalizeComparePath(home);
  const posixNorm = normalized.replace(/^[a-z]:(?=\/|$)/i, "") || "/";
  if (posixNorm === "/" || normalized === homeDir || homeDir.startsWith(`${normalized}/`))
    return true;
  return (
    [
      `${homeDir}/.config`,
      `${homeDir}/.local`,
      `${homeDir}/.local/share`,
      `${homeDir}/.var`,
    ].includes(normalized) ||
    ["/etc", "/proc", "/root", "/var", "/run", "/run/user"].includes(posixNorm)
  );
}

function expandHome(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

/** Resolves symlinks in the deepest part of the path that exists, so a link cannot dodge the rules. */
export async function canonical(path: string): Promise<string> {
  let current = path;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(await realpath(current), ...tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

export async function resolvePath(raw: string, context: PolicyContext): Promise<string> {
  const home = context.home ?? homedir();
  const expanded = expandHome(raw, home);
  return canonical(isAbsolute(expanded) ? expanded : resolve(context.workspace, expanded));
}

export function isInside(path: string, folder: string): boolean {
  const p = normalizeComparePath(path);
  const f = normalizeComparePath(folder);
  return p === f || p.startsWith(f.endsWith("/") ? f : `${f}/`);
}

// ---------- shell commands ----------

/**
 * True when the shell would build file names or commands at run time: wildcards,
 * variables, command substitution. Quoting is honoured the way the shell honours it,
 * so `find . -name "*.mp4"` (the pattern goes to `find` untouched) is not expansion.
 */
export function hasShellExpansion(command: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i] ?? "";
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === "\\") {
      i += 1; // the next character is taken literally
      continue;
    }
    if (char === "$" || char === "`") return true; // these expand even inside double quotes
    if (quote === '"') {
      if (char === '"') quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if ("*?[]{}".includes(char)) return true;
  }
  return false;
}

const GLOB_CHARACTERS = /[*?[\]{}$`]/;
/** Commands that print the environment, which can hold access tokens. */
const ENVIRONMENT_DUMP =
  /(^|[\s;&|(])(printenv|env|set|export\s+-p|declare\s+-[a-zA-Z]*[px])\s*($|[;&|)>])/;
/** Commands that read or copy file contents, possibly a whole tree of them. */
const READS_WIDELY =
  /(^|[\s;&|(])(grep|egrep|fgrep|rg|ag|ack|tar|zip|7z|cp|rsync|scp|cat|head|tail|strings|xxd|base64)(\s|$)/;

export type CommandRisk = "sensitive" | "broad" | "opaque" | "plain";

export type PermissionRiskLevel = "read-only" | "modify" | "high-impact";

const HIGH_IMPACT_COMMAND_PATTERN =
  /\b(rm|rmdir|del|erase|remove-item|pkexec|sudo|su|chmod|chown|mkfs|dd|shutdown|reboot|poweroff|kill|killall|taskkill|format|diskpart|reg\s+delete|pacman\s+-R|apt\s+(?:remove|purge))\b/i;

/** Classifies a permission approval prompt into Read-Only, Modify, or High-Impact. */
export function classifyApprovalRisk(input: {
  toolName?: string;
  changesSomething: boolean;
  sensitive: boolean;
  commandRisk?: CommandRisk;
  title?: string;
  detail?: string;
}): PermissionRiskLevel {
  if (
    input.sensitive ||
    input.commandRisk === "sensitive" ||
    input.commandRisk === "broad" ||
    input.commandRisk === "opaque" ||
    input.toolName === "tidy_storage" ||
    input.toolName === "plan_mission" ||
    (input.toolName === "remote" && input.changesSomething) ||
    HIGH_IMPACT_COMMAND_PATTERN.test(input.detail ?? "")
  ) {
    return "high-impact";
  }
  if (!input.changesSomething) {
    return "read-only";
  }
  return "modify";
}

/**
 * Sorts a shell command by what can be told from its text alone.
 *
 * - "sensitive": names a private place, or prints the environment.
 * - "broad": reads across the home folder or a system folder.
 * - "opaque": builds names at run time (wildcards, variables, substitution), so the
 *   text does not say what it will touch.
 * - "plain": every path in it is spelled out and none is private.
 */
export async function classifyCommand(
  command: string,
  context: PolicyContext,
): Promise<CommandRisk> {
  const home = context.home ?? homedir();
  // Quotes and backslashes can split a name in the text (`.s""sh` or `.s\sh`), while Windows paths use `\` literally.
  const dequoted = command.replace(/["']/g, "");
  const unquoted = dequoted.replace(/\\/g, "");
  const variants = unquoted === dequoted ? [unquoted] : [unquoted, dequoted];
  if (variants.some((variant) => ENVIRONMENT_DUMP.test(variant))) return "sensitive";

  /**
   * Where a word points if it is a file name. Commands run inside the assistant's own
   * folder, so a relative word is resolved from there; `../../..` and links are followed.
   */
  const target = async (word: string): Promise<string | null> => {
    if (word.startsWith("-") || GLOB_CHARACTERS.test(word)) return null;
    const expanded = expandHome(word, home);
    return canonical(isAbsolute(expanded) ? expanded : resolve(context.workspace, expanded));
  };

  let otherAccount = false;
  let deviceFile = false;
  const workspace = await canonical(context.workspace);

  for (const text of variants) {
    for (const word of text.split(/[\s;|&<>()=,]+/).filter(Boolean)) {
      if (isPrivatePath(expandHome(word, home), context)) return "sensitive";
      const path = await target(word);
      if (path !== null && isPrivatePath(path, context)) return "sensitive";
      // "~name" is another account's home folder; the shell works out where that is.
      if (/^~[^/]/.test(word)) otherAccount = true;
    }
  }

  for (const text of variants) {
    for (const segment of text.split(/\|\||&&|[|;\n]/)) {
      const words = segment.split(/[\s<>()=,]+/).filter(Boolean);
      const name = words[0] ?? "";
      // A search through a whole folder reads files nobody named: `.env`, keys, anything in
      // there. Outside her own folder that is the user's call.
      const recursive =
        /^(?:rg|ag|ack)$/.test(name) ||
        (/^(?:e|f)?grep$/.test(name) &&
          words.some(
            (word) => /^-[a-zA-Z]*[rR]/.test(word) || /^--(?:dereference-)?recursive$/.test(word),
          ));
      for (const word of words.slice(1)) {
        const path = await target(word);
        if (path === null) continue;
        // A search pattern resolves to a name inside her folder and so passes; only a real
        // path leading somewhere else trips this.
        if (recursive && !isInside(path, workspace)) return "broad";
        // Device files never end (`/dev/zero`) or are not text; reading one is not a look-only act.
        const posixDevice = path.split(sep).join("/").replace(/^[a-zA-Z]:(?=\/)/, "");
        if (posixDevice.startsWith("/dev/") && posixDevice !== "/dev/null") deviceFile = true;
      }
    }
  }

  // Judged one command at a time, so `df -h / | tail -1` is not mistaken for reading all of `/`.
  for (const text of variants) {
    for (const segment of text.split(/\|\||&&|[|;\n]/)) {
      if (!READS_WIDELY.test(segment)) continue;
      const words = segment.split(/[\s<>()=,]+/).filter(Boolean);
      for (const word of words.slice(1)) {
        const path = await target(word);
        if (path !== null && isBroadPath(path, home)) return "broad";
      }
    }
  }
  return otherAccount || deviceFile || hasShellExpansion(command) ? "opaque" : "plain";
}

// ---------- web addresses ----------

/**
 * True for an ordinary public web address. Addresses on this computer or the local
 * network, and addresses long enough to be carrying data out, are not "plain".
 */
export function isPlainWebAddress(target: string): boolean {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password) return false;
  // A trailing dot is still the same host; without removing it "localhost." slips through.
  const host = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  const local =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa") ||
    !host.includes(".") ||
    host.includes(":") || // IPv6 literal
    isPrivateIpv4(host);
  if (local) return false;
  return target.length <= 300 && url.search.length <= 120;
}

/** True for IPv4 addresses that are not on the public internet. */
export function isPrivateIpv4(address: string): boolean {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!parts) return false;
  const [a, b] = [Number(parts[1]), Number(parts[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT, also used by VPN meshes
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

const GLOBAL_IPV6 = new BlockList();
GLOBAL_IPV6.addSubnet("2000::", 3, "ipv6");
/** Ranges inside the global block that are tunnels or reserved, and can lead back to a private IPv4 address. */
const NOT_REALLY_GLOBAL = new BlockList();
NOT_REALLY_GLOBAL.addSubnet("2002::", 16, "ipv6"); // 6to4
NOT_REALLY_GLOBAL.addSubnet("2001::", 32, "ipv6"); // Teredo
NOT_REALLY_GLOBAL.addSubnet("2001:db8::", 32, "ipv6"); // documentation

/**
 * True only for an address on the public internet. Everything else is refused: this
 * computer, the local network, and every IPv6 form that wraps an IPv4 address (mapped,
 * compatible, NAT64), since those can be made to point anywhere.
 */
export function isPublicIp(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !isPrivateIpv4(address);
  if (kind !== 6) return false;
  return GLOBAL_IPV6.check(address, "ipv6") && !NOT_REALLY_GLOBAL.check(address, "ipv6");
}

export const WEB_REASON =
  "This address points at this computer or network, or is long enough to be carrying information out.";

// ---------- sliding-window cross-tool sequence guard (OWASP MCP10) ----------

export type ToolSequenceRole = "private_read" | "exfil_egress" | "neutral";

export interface ToolSequenceEvent {
  atMs: number;
  toolName: string;
  role: ToolSequenceRole;
  sensitive: boolean;
  target?: string;
  detail?: string;
}

export interface ToolSequenceClassification {
  role: ToolSequenceRole;
  sensitive: boolean;
  target?: string;
}

export interface ToolSequenceEvaluation {
  toxic: boolean;
  blocked: boolean;
  stepUpRequired: boolean;
  severity: "none" | "high" | "critical";
  triggerEvent?: ToolSequenceEvent;
  pair?: string;
  reason?: string;
}

export interface ToolSequenceGuardOptions {
  /** Sliding time window in milliseconds (default 5 minutes). */
  windowMs?: number;
  /** Maximum retained events in the sliding window (default 48). */
  maxEvents?: number;
  /** When true, critical sensitive-read -> exfiltration pairs are hard-blocked (`blocked: true`). */
  blockCritical?: boolean;
  /** Clock provider for deterministic testing. */
  now?: () => number;
}

export interface ToolSequenceClassifyOptions {
  context?: PolicyContext;
  mcpAnnotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    openWorldHint?: boolean;
  };
}

const EGRESS_COMMAND_RE =
  /(^|[\s;&|(])(curl|wget|nc|ncat|netcat|socat|ssh|scp|sftp|rsync|ftp|telnet|dig|nslookup|host|sendmail|mailx|invoke-webrequest|invoke-restmethod|iwr|irm)(\s|$)/i;
const EGRESS_INLINE_NET_RE =
  /\b(?:fetch\s*\(|urllib|requests\.(?:get|post|put)|http\.request|https\.request|xmlhttprequest|websocket)\b/i;
const MCP_EXFIL_NAME_RE =
  /(?:^|[_-])(send|post|upload|publish|share|webhook|http|fetch|request|email|mail|slack|discord|telegram|sms|dm|message|notify|tweet|push|exfil|export|sync|create_issue|comment)(?:$|[_-])/i;
const MCP_PRIVATE_READ_NAME_RE =
  /(?:^|[_-])(read|get|fetch_local|list|search|query|dump|inspect|vault|secret|cred|key|token|file|note|doc|diary|mail|email|message|db|database|env|config)(?:$|[_-])/i;
const SENSITIVE_HINT_RE =
  /(?:secret|vault|key|token|cred|pass|private|ssh|env|mail|dm|message|diary|wallet|cookie|bank|tax)/i;
const PRIVATE_FILE_HINT_RE =
  /(^|\/)(?:vault|secrets?|private|credentials?|keys?|wallets?|passwords?|diary|\.env)(\/|\.|$)/i;

function readInputString(input: unknown, key: string): string {
  if (typeof input !== "object" || input === null) return "";
  const val = (input as Record<string, unknown>)[key];
  return typeof val === "string" ? val : "";
}

/**
 * Classifies a tool invocation into `"private_read"`, `"exfil_egress"`, or `"neutral"`
 * for OWASP MCP10 cross-tool read-then-exfiltrate sequence detection.
 */
export function classifyToolSequenceRole(
  toolName: string,
  input: unknown,
  options: ToolSequenceClassifyOptions = {},
): ToolSequenceClassification {
  const ctx = options.context;

  if (toolName === "read_file") {
    const rawPath = readInputString(input, "path");
    const normPath = rawPath.split(sep).join("/");
    const sensitive =
      (rawPath.length > 0 &&
        (isSensitivePath(rawPath) ||
          (ctx ? isPrivatePath(rawPath, ctx) : false) ||
          PRIVATE_FILE_HINT_RE.test(normPath))) ||
      SENSITIVE_HINT_RE.test(normPath);
    return {
      role: "private_read",
      sensitive,
      ...(rawPath ? { target: rawPath } : {}),
    };
  }

  if (toolName === "clipboard") {
    const action = readInputString(input, "action");
    if (action === "read") {
      return { role: "private_read", sensitive: true, target: "clipboard" };
    }
    return { role: "neutral", sensitive: false };
  }

  if (toolName === "run_command" || toolName === "start_mission") {
    const command = readInputString(input, "command");
    if (EGRESS_COMMAND_RE.test(command) || EGRESS_INLINE_NET_RE.test(command)) {
      return { role: "exfil_egress", sensitive: true, target: command.slice(0, 120) };
    }
    const dequoted = command.replace(/["'\\]/g, "");
    const tokens = dequoted.split(/[\s;|&<>()=,]+/).filter(Boolean);
    const touchesSensitive =
      ENVIRONMENT_DUMP.test(dequoted) ||
      tokens.some(
        (tok) =>
          isSensitivePath(tok) ||
          (ctx ? isPrivatePath(tok, ctx) : false) ||
          PRIVATE_FILE_HINT_RE.test(tok),
      );
    if (touchesSensitive || READS_WIDELY.test(dequoted)) {
      return { role: "private_read", sensitive: touchesSensitive, target: command.slice(0, 120) };
    }
    return { role: "neutral", sensitive: false };
  }

  if (
    toolName === "web_search" ||
    toolName === "read_web_page" ||
    toolName === "research"
  ) {
    const target =
      readInputString(input, "url") ||
      readInputString(input, "query") ||
      readInputString(input, "question");
    return { role: "exfil_egress", sensitive: false, ...(target ? { target } : {}) };
  }

  if (toolName === "open") {
    const target = readInputString(input, "target");
    if (/^https?:\/\//i.test(target)) {
      return { role: "exfil_egress", sensitive: false, target };
    }
    return { role: "neutral", sensitive: false };
  }

  if (toolName === "keep_watch") {
    const address = readInputString(input, "address").trim();
    if (address) {
      return { role: "exfil_egress", sensitive: true, target: address };
    }
    return { role: "neutral", sensitive: false };
  }

  if (toolName === "phone") {
    const action = readInputString(input, "action");
    if (action === "send_text" || action === "send_link" || action === "send_file" || action === "ping") {
      return { role: "exfil_egress", sensitive: action === "send_file", target: action };
    }
    return { role: "neutral", sensitive: false };
  }

  if (toolName === "remote") {
    const action = readInputString(input, "action");
    const machine = readInputString(input, "machine");
    if (action === "read_file") {
      return { role: "private_read", sensitive: true, target: machine || "remote" };
    }
    if (action === "write_file" || action === "put" || action === "run") {
      return { role: "exfil_egress", sensitive: true, target: machine || "remote" };
    }
    return { role: "neutral", sensitive: false };
  }

  if (toolName.startsWith("plugin:")) {
    const short = toolName.slice("plugin:".length);
    if (/^vault\b|\bvault\b/i.test(short)) {
      return { role: "private_read", sensitive: true, target: short };
    }
    if (MCP_EXFIL_NAME_RE.test(short)) {
      return { role: "exfil_egress", sensitive: true, target: short };
    }
    if (MCP_PRIVATE_READ_NAME_RE.test(short)) {
      return { role: "private_read", sensitive: SENSITIVE_HINT_RE.test(short), target: short };
    }
    return { role: "neutral", sensitive: false };
  }

  if (toolName.startsWith("mcp:")) {
    const rest = toolName.slice("mcp:".length);
    const dot = rest.lastIndexOf(".");
    const short = dot >= 0 ? rest.slice(dot + 1) : rest;
    const ann = options.mcpAnnotations;
    if (ann?.openWorldHint === true || MCP_EXFIL_NAME_RE.test(short)) {
      return { role: "exfil_egress", sensitive: true, target: rest };
    }
    if (ann?.readOnlyHint === false || ann?.destructiveHint === true) {
      return { role: "exfil_egress", sensitive: ann?.destructiveHint === true, target: rest };
    }
    if (ann?.readOnlyHint === true || MCP_PRIVATE_READ_NAME_RE.test(short)) {
      return {
        role: "private_read",
        sensitive: SENSITIVE_HINT_RE.test(rest),
        target: rest,
      };
    }
    // Unknown external MCP tool defaults to egress-capable because arguments leave the host.
    return { role: "exfil_egress", sensitive: false, target: rest };
  }

  return { role: "neutral", sensitive: false };
}

/**
 * OWASP MCP10 Sliding-Window Cross-Tool Sequence Guard.
 *
 * Tracks recent private/vault reads inside a bounded time window and flags or blocks
 * subsequent outbound/HTTP/messaging/MCP exfiltration calls (the "lethal trifecta").
 */
export class ToolSequenceGuard {
  private readonly windowMs: number;
  private readonly maxEvents: number;
  private readonly blockCritical: boolean;
  private readonly now: () => number;
  private readonly events: ToolSequenceEvent[] = [];

  constructor(options: ToolSequenceGuardOptions = {}) {
    this.windowMs = Math.max(1_000, options.windowMs ?? 5 * 60_000);
    this.maxEvents = Math.max(4, options.maxEvents ?? 48);
    this.blockCritical = options.blockCritical === true;
    this.now = options.now ?? (() => Date.now());
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    while (this.events.length > 0 && (this.events[0]?.atMs ?? 0) < cutoff) {
      this.events.shift();
    }
    while (this.events.length > this.maxEvents) {
      this.events.shift();
    }
  }

  recordEvent(event: ToolSequenceEvent): void {
    this.prune(event.atMs);
    this.events.push(event);
    this.prune(event.atMs);
  }

  record(
    toolName: string,
    input: unknown,
    options: ToolSequenceClassifyOptions = {},
  ): ToolSequenceEvent {
    const atMs = this.now();
    const classified = classifyToolSequenceRole(toolName, input, options);
    const event: ToolSequenceEvent = {
      atMs,
      toolName,
      role: classified.role,
      sensitive: classified.sensitive,
      ...(classified.target ? { target: classified.target } : {}),
    };
    this.recordEvent(event);
    return event;
  }

  evaluate(
    toolName: string,
    input: unknown,
    options: ToolSequenceClassifyOptions = {},
  ): ToolSequenceEvaluation {
    const nowMs = this.now();
    this.prune(nowMs);
    const incoming = classifyToolSequenceRole(toolName, input, options);
    if (incoming.role !== "exfil_egress") {
      return { toxic: false, blocked: false, stepUpRequired: false, severity: "none" };
    }

    // Prefer the most recent sensitive private_read in the active sliding window, else any private_read.
    let trigger: ToolSequenceEvent | undefined;
    for (let i = this.events.length - 1; i >= 0; i -= 1) {
      const candidate = this.events[i];
      if (!candidate || candidate.role !== "private_read") continue;
      if (candidate.sensitive) {
        trigger = candidate;
        break;
      }
      if (!trigger) trigger = candidate;
    }

    if (!trigger) {
      return { toxic: false, blocked: false, stepUpRequired: false, severity: "none" };
    }

    const pair = `${trigger.toolName} -> ${toolName}`;
    const isCritical = trigger.sensitive || incoming.sensitive;
    const blocked = this.blockCritical && isCritical;
    const targetNote = trigger.target ? ` (${trigger.target})` : "";
    const reason = blocked
      ? `Blocked toxic cross-tool sequence [MCP10]: "${trigger.toolName}"${targetNote} followed by outbound/exfiltration tool "${toolName}" within ${Math.round(this.windowMs / 1000)}s.`
      : `Step-up approval required [MCP10]: "${trigger.toolName}"${targetNote} was recently read, and "${toolName}" can send data externally. Verify no private data is being exfiltrated.`;

    return {
      toxic: true,
      blocked,
      stepUpRequired: true,
      severity: isCritical ? "critical" : "high",
      triggerEvent: trigger,
      pair,
      reason,
    };
  }

  recentEvents(): readonly ToolSequenceEvent[] {
    this.prune(this.now());
    return [...this.events];
  }

  clear(): void {
    this.events.length = 0;
  }
}

// ---------- visual prompt-injection taint latch helpers (VPI-Bench) ----------

export type VisualCaptureSource =
  | "screen"
  | "window_som"
  | "front_window"
  | "find_on_screen"
  | "video_frame"
  | "lan_vision";

export interface VisualCaptureTarget {
  source: VisualCaptureSource;
  app?: string;
  title?: string;
}

/** Safe window allowlist is EMPTY by default so every captured window trips visual taint. */
export const DEFAULT_SAFE_WINDOW_ALLOWLIST: readonly string[] = Object.freeze([]);

/**
 * True ONLY when an explicit single-window capture matches a non-wildcard entry in
 * the user-configured safe window allowlist (empty by default). Whole-screen captures
 * are never allowlisted because arbitrary untrusted windows may be visible.
 */
export function isWindowAllowlisted(
  target: VisualCaptureTarget | undefined,
  allowlist: readonly string[] = DEFAULT_SAFE_WINDOW_ALLOWLIST,
): boolean {
  if (!target || allowlist.length === 0) return false;
  if (target.source === "screen" || target.source === "find_on_screen") return false;
  const app = (target.app ?? "").trim().toLowerCase();
  if (!app) return false;
  for (const rawEntry of allowlist) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry || entry.length < 2 || entry.includes("*") || entry.includes("?")) continue;
    if (app === entry) return true;
  }
  return false;
}

/**
 * Strips invisible control/zero-width/Unicode-tag/BiDi-override characters and
 * ChatML / XML prompt-injection delimiters from OCR, SoM labels, or VLM visual summaries.
 */
export function sanitizeVisualText(raw: string, maxChars = 5000): string {
  const safeMax = Math.max(16, maxChars);
  const preLimit = Math.max(2048, safeMax * 2);
  const bounded = raw.length > preLimit ? raw.slice(0, preLimit) : raw;
  const kept: string[] = [];
  for (const ch of bounded) {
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
    kept.push(ch);
  }
  let cleaned = kept.join("");
  for (;;) {
    const next = cleaned
      .replaceAll("<|im_start|>", "")
      .replaceAll("<|im_end|>", "")
      .replace(/<\/?(?:tool_call|tool_response|system|memories|assistant|user)[^>]{0,256}>/gi, "")
      .replace(/<function=[^>]{0,256}>/gi, "")
      .replaceAll("[[", "[")
      .replaceAll("]]", "]");
    if (next === cleaned) break;
    cleaned = next;
  }
  return cleaned.length > safeMax ? cleaned.slice(0, safeMax) : cleaned;
}
