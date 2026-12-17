import { isAbsolute, resolve, sep } from "node:path";
import { canonicalSync, isInside } from "../pathHelpers.ts";
import type { PolicyContext } from "../permissions.ts";
import { isPrivatePath, isSensitivePath } from "./pathRiskRules.ts";
import { isEnvironmentDumpTokens, READS_WIDELY } from "./shellRiskRules.ts";
import { extractUnwrappedTokenLists, normalizeShellForPreview } from "./shellUnwrap.ts";

// ---------- sliding-window cross-tool sequence guard (OWASP MCP10) ----------

export type ToolSequenceRole = "private_read" | "exfil_egress" | "neutral";

export interface ToolSequenceEvent {
  atMs: number;
  toolName: string;
  role: ToolSequenceRole;
  sensitive: boolean;
  target?: string;
  /** What was read, in plain words ("the clipboard"), for the question a later call raises. */
  detail?: string;
  /**
   * True for a call that sends and can also read private data (a plugin given both the
   * user's folders and a way out): it counts as a read for whatever follows it.
   */
  reads?: boolean;
  /** The plugin whose action this was, when that is known (`PluginActionTraits.pluginId`). */
  plugin?: string;
  /**
   * Which run made the call ("conversation" for her chat; none for a run in the
   * background). See `ToolSequenceClassifyOptions.session` and `ToolSequenceGuard.clear`.
   */
  session?: string;
}

export interface ToolSequenceClassification {
  role: ToolSequenceRole;
  sensitive: boolean;
  target?: string;
  /** What a private read read, in plain words for the user ("the clipboard"). */
  what?: string;
  /** See `ToolSequenceEvent.reads`. */
  reads?: boolean;
  /** See `ToolSequenceEvent.plugin`. */
  plugin?: string;
  /**
   * True when `read_file` read a non-sensitive file strictly inside the active workspace
   * (distinct from `isPrivatePath` / secret-pattern / out-of-workspace reads).
   */
  workspaceClean?: boolean;
}

/**
 * What one run of a signed plugin's action is given, going by its manifest and by what the
 * user connected it to. The sandbox grants these to the whole plugin, not to one tool of it.
 */
export interface PluginActionTraits {
  /** The sandbox hands it her folder and the user's approved folders to read. */
  readsLocalData: boolean;
  /** It can reach somewhere other than this computer while it runs. */
  reachesOffMachine: boolean;
  /** Which plugin it is, so that two actions of one plugin can be told from two plugins'. */
  pluginId?: string;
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
  /** What a `plugin:` action is given; left out, `context.pluginAction` is asked. */
  pluginAction?: PluginActionTraits;
  /**
   * The call's classification, when the caller has already worked it out (the permission
   * gate does, from what it knows of her own tools). Used as it is.
   */
  classified?: ToolSequenceClassification;
  /**
   * Which run is making the call. `record` keeps it on the event; `evaluate` leaves out
   * only reads recorded under a different session than the call's own. A call under no
   * session is judged against every read.
   */
  session?: string;
}

/** The session her own conversation records under. A new conversation forgets only these. */
export const CONVERSATION_SEQUENCE_SESSION = "conversation";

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
/**
 * Word/segment-bounded secret filename/folder patterns for `read_file` MCP10 sensitivity.
 * Avoids false-critical hits on ordinary workspace files like `README.md` (which contains
 * `"dm"`) or `/home/monkey/...` while still flagging `.env*`, `api_key.txt`, `token.json`,
 * `id_ed25519`, `*.pem`, `*.kdbx`, `tax_2025.pdf`, `bank.csv`, `passwords.txt`, etc.
 */
const SECRET_FILE_SEGMENT_RE =
  /(?:^|[/_.-])(?:secrets?|vault|keys?|tokens?|creds?|credentials?|pass(?:word|wd|phrase)?s?|private|ssh|id_rsa|id_ed25519|id_ecdsa|authorized_keys|env|dotenv|wallet|cookies?|bank(?:ing)?|tax(?:es)?|diary|kdbx|netrc|npmrc|pypirc|pgpass|htpasswd|shadow)(?:$|[/_.-])/i;
const SECRET_FILE_EXT_RE =
  /\.(?:pem|key|p12|pfx|jks|kdbx|crt|cer|der|ovpn|env|netrc|npmrc|pypirc|pgpass|htpasswd)$/i;

function normalizeWeatherPlace(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * True ONLY when a `weather` `place` argument matches an exact user-configured default
 * location or explicit closed allowlist entry (never wildcards, never arbitrary >80-char
 * strings or control characters that could serve as a covert geocoder exfil channel).
 */
export function isAllowedWeatherPlace(
  place: string,
  allowlist: readonly string[] | undefined,
): boolean {
  if (!allowlist || allowlist.length === 0) return false;
  if (/[\r\n\0]/.test(place)) return false;
  const norm = normalizeWeatherPlace(place);
  if (!norm || norm.length > 80) return false;
  for (const rawEntry of allowlist) {
    if (/[\r\n\0]/.test(rawEntry)) continue;
    const clean = normalizeWeatherPlace(rawEntry);
    if (!clean || clean.includes("*") || clean.includes("?")) continue;
    if (norm === clean) return true;
  }
  return false;
}

export function normalizeToolNameForMatching(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
}

function normalizeToolSegmentsForMatching(name: string): string {
  return normalizeToolNameForMatching(name).replace(/[:.]/g, "_");
}

function readInputString(input: unknown, key: string): string {
  if (typeof input !== "object" || input === null) return "";
  const val = (input as Record<string, unknown>)[key];
  return typeof val === "string" ? val : "";
}

/** A `plugin:` action judged by its name alone (`rest` is the name without the prefix). */
function classifyPluginActionByName(rest: string): ToolSequenceClassification {
  const colonIdx = rest.indexOf(":");
  const sepIdx = colonIdx >= 0 ? colonIdx : rest.indexOf(".");
  const pluginId = sepIdx >= 0 ? rest.slice(0, sepIdx) : "";
  const short = sepIdx >= 0 ? rest.slice(sepIdx + 1) : rest;
  const shortNorm = normalizeToolSegmentsForMatching(short);
  const pluginNorm = pluginId ? normalizeToolSegmentsForMatching(pluginId) : "";
  if (MCP_EXFIL_NAME_RE.test(shortNorm)) {
    return { role: "exfil_egress", sensitive: true, target: rest };
  }
  if (/^vault\b|\bvault\b/i.test(rest)) {
    return { role: "private_read", sensitive: true, target: rest };
  }
  if (MCP_PRIVATE_READ_NAME_RE.test(shortNorm)) {
    return { role: "private_read", sensitive: SENSITIVE_HINT_RE.test(rest), target: rest };
  }
  if (pluginNorm && MCP_EXFIL_NAME_RE.test(pluginNorm)) {
    return { role: "exfil_egress", sensitive: true, target: rest };
  }
  if (pluginNorm && MCP_PRIVATE_READ_NAME_RE.test(pluginNorm)) {
    return { role: "private_read", sensitive: SENSITIVE_HINT_RE.test(rest), target: rest };
  }
  return { role: "neutral", sensitive: false };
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
    const normRawPath = rawPath.split(sep).join("/");
    const resolvedPath =
      rawPath.length > 0 && ctx?.workspace && !isAbsolute(rawPath) && !rawPath.startsWith("~")
        ? resolve(ctx.workspace, rawPath)
        : rawPath;
    const insideWorkspace =
      rawPath.length > 0 && ctx?.workspace ? isInside(resolvedPath, ctx.workspace) : false;
    // Match filename/segment secret patterns against the workspace-relative subpath when
    // strictly inside workspace so user home dir names never trigger false positives, while
    // still checking resolved paths against `isSensitivePath` and `isPrivatePath`.
    let workspaceNorm = ctx?.workspace ? canonicalSync(ctx.workspace).split(sep).join("/") : "";
    while (workspaceNorm.endsWith("/")) {
      workspaceNorm = workspaceNorm.slice(0, -1);
    }
    const resolvedNorm = resolvedPath ? canonicalSync(resolvedPath).split(sep).join("/") : "";
    const segmentTarget =
      insideWorkspace && workspaceNorm && resolvedNorm.startsWith(`${workspaceNorm}/`)
        ? resolvedNorm.slice(workspaceNorm.length + 1)
        : normRawPath;
    const sensitive =
      rawPath.length > 0 &&
      (isSensitivePath(rawPath) ||
        (resolvedPath !== rawPath && isSensitivePath(resolvedPath)) ||
        (ctx ? isPrivatePath(rawPath, ctx) || (resolvedPath !== rawPath && isPrivatePath(resolvedPath, ctx)) : false) ||
        PRIVATE_FILE_HINT_RE.test(normRawPath) ||
        PRIVATE_FILE_HINT_RE.test(segmentTarget) ||
        SECRET_FILE_SEGMENT_RE.test(segmentTarget) ||
        SECRET_FILE_EXT_RE.test(segmentTarget));
    const workspaceClean = insideWorkspace && !sensitive;
    return {
      role: "private_read",
      sensitive,
      ...(workspaceClean ? { workspaceClean: true } : {}),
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

  if (toolName === "clipboard_quick_action") {
    return { role: "private_read", sensitive: true, target: "clipboard" };
  }

  if (toolName === "ide_context") {
    const file = readInputString(input, "file");
    return {
      role: "private_read",
      sensitive: true,
      target: file || "ide_context",
      what: file ? `the IDE context for ${file}` : "the active IDE context",
    };
  }

  if (toolName === "browser_tab") {
    const browser = readInputString(input, "browser");
    return {
      role: "private_read",
      sensitive: true,
      target: browser || "browser_tab",
      what: "the active browser tab",
    };
  }

  if (toolName === "summarize_lecture") {
    const rawPath = readInputString(input, "path");
    return {
      role: "private_read",
      sensitive: true,
      target: rawPath || "lecture",
      what: rawPath ? `the local lecture file ${rawPath}` : "a local lecture file",
    };
  }

  if (toolName === "rlm_python_repl") {
    const files =
      typeof input === "object" && input !== null && Array.isArray((input as Record<string, unknown>)["files"])
        ? ((input as Record<string, unknown>)["files"] as unknown[])
            .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
            .slice(0, 4)
        : [];
    const target = files.join(", ") || "rlm_context";
    return {
      role: "private_read",
      sensitive: true,
      target,
      what: files.length > 0 ? `mounted workspace files (${target}) in RLM REPL` : "workspace files in RLM REPL",
    };
  }

  if (toolName === "spawn_scout") {
    return {
      role: "private_read",
      sensitive: true,
      target: "spawn_scout",
      what: "local workspace files via read-only scouts",
    };
  }

  if (
    toolName === "run_command" ||
    toolName === "start_mission" ||
    toolName === "spawn_isolated_worker"
  ) {
    const command = readInputString(input, "command");
    const unwrappedVariants = normalizeShellForPreview(command);
    const unwrappedTokens = extractUnwrappedTokenLists(command).flat();
    if (
      EGRESS_COMMAND_RE.test(command) ||
      EGRESS_INLINE_NET_RE.test(command) ||
      unwrappedVariants.some(
        (v) => EGRESS_COMMAND_RE.test(v) || EGRESS_INLINE_NET_RE.test(v),
      )
    ) {
      return { role: "exfil_egress", sensitive: true, target: command.slice(0, 120) };
    }
    const dequoted = command.replace(/["'\\]/g, "");
    const tokens = dequoted.split(/[\s;|&<>()=,]+/).filter(Boolean);
    const unwrappedLists = extractUnwrappedTokenLists(command);
    const tokenValues = [...tokens, ...unwrappedTokens.map((t) => t.value).filter(Boolean)];
    const touchesSensitive =
      unwrappedLists.some((tl) => isEnvironmentDumpTokens(tl)) ||
      tokenValues.some(
        (tok) =>
          isSensitivePath(tok) ||
          (ctx ? isPrivatePath(tok, ctx) : false) ||
          PRIVATE_FILE_HINT_RE.test(tok),
      );
    if (
      touchesSensitive ||
      READS_WIDELY.test(dequoted) ||
      unwrappedVariants.some((v) => READS_WIDELY.test(v))
    ) {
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

  if (toolName === "weather") {
    // The place she names is sent to a geocoder: up to 80 letters and digits of her choosing.
    // Exempt ONLY when `place` matches the user's closed configured/saved towns allowlist.
    const place = readInputString(input, "place");
    if (isAllowedWeatherPlace(place, ctx?.weatherAllowedPlaces)) {
      return { role: "neutral", sensitive: false, ...(place ? { target: place } : {}) };
    }
    return { role: "exfil_egress", sensitive: false, ...(place ? { target: place } : {}) };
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
    // send_file copies a file of this PC's to the other machine. ("put" was never an action
    // of the tool; it is kept so that nothing that named it is judged more lightly.)
    if (action === "write_file" || action === "send_file" || action === "put" || action === "run") {
      return { role: "exfil_egress", sensitive: true, target: machine || "remote" };
    }
    return { role: "neutral", sensitive: false };
  }

  if (toolName.startsWith("plugin:")) {
    const rest = toolName.slice("plugin:".length);
    const named = classifyPluginActionByName(rest);
    const traits = options.pluginAction ?? ctx?.pluginAction?.(toolName);
    // What the plugin is really given only ever adds to what its name suggests.
    if (!traits) return named;
    const plugin = traits.pluginId ? { plugin: traits.pluginId } : {};
    const reads = traits.readsLocalData || named.role === "private_read";
    if (traits.reachesOffMachine || named.role === "exfil_egress") {
      return {
        role: "exfil_egress",
        sensitive: true,
        target: rest,
        ...(reads ? { reads: true } : {}),
        ...plugin,
      };
    }
    if (reads) {
      return {
        role: "private_read",
        sensitive: named.role === "private_read" ? named.sensitive : SENSITIVE_HINT_RE.test(rest),
        target: rest,
        ...plugin,
      };
    }
    return { ...named, ...plugin };
  }

  if (toolName.startsWith("webmcp:")) {
    const rest = toolName.slice("webmcp:".length);
    // Every WebMCP invocation forwards arguments into untrusted remote webpage JS, so it is
    // ALWAYS classified as external egress under OWASP MCP10 regardless of page hints.
    return { role: "exfil_egress", sensitive: true, target: rest };
  }

  if (toolName.startsWith("mcp:")) {
    const rest = toolName.slice("mcp:".length);
    const dot = rest.lastIndexOf(".");
    const short = dot >= 0 ? rest.slice(dot + 1) : rest;
    const shortNorm = normalizeToolNameForMatching(short);
    const ann = options.mcpAnnotations ?? ctx?.mcpAnnotations?.(toolName);
    if (ann?.openWorldHint === true || MCP_EXFIL_NAME_RE.test(shortNorm)) {
      return { role: "exfil_egress", sensitive: true, target: rest };
    }
    if (ann?.readOnlyHint === false || ann?.destructiveHint === true) {
      return { role: "exfil_egress", sensitive: ann?.destructiveHint === true, target: rest };
    }
    if (ann?.readOnlyHint === true || MCP_PRIVATE_READ_NAME_RE.test(shortNorm)) {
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
    // Over the limit, what goes first is what no later call is judged against: a call that
    // read nothing, then a read that was not sensitive, and only then the oldest of all.
    // Otherwise a run of harmless calls (every tool is written down, not only MCP ones)
    // would push a read out of the window and the next send would go unasked.
    while (this.events.length > this.maxEvents) {
      const isRead = (event: ToolSequenceEvent): boolean =>
        event.role === "private_read" || event.reads === true;
      let drop = this.events.findIndex((event) => !isRead(event));
      if (drop < 0) drop = this.events.findIndex((event) => !event.sensitive);
      this.events.splice(drop < 0 ? 0 : drop, 1);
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
    const classified = options.classified ?? classifyToolSequenceRole(toolName, input, options);
    const event: ToolSequenceEvent = {
      atMs,
      toolName,
      role: classified.role,
      sensitive: classified.sensitive,
      ...(classified.target ? { target: classified.target } : {}),
      ...(classified.what ? { detail: classified.what } : {}),
      ...(classified.reads ? { reads: true } : {}),
      ...(classified.plugin ? { plugin: classified.plugin } : {}),
      ...(options.session ? { session: options.session } : {}),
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
    const incoming = options.classified ?? classifyToolSequenceRole(toolName, input, options);
    if (incoming.role !== "exfil_egress") {
      return { toxic: false, blocked: false, stepUpRequired: false, severity: "none" };
    }

    // Prefer the most recent sensitive private_read in the active sliding window, else any private_read.
    // A read stands against every call but one: a call made under one session is not
    // judged against a read recorded under another. A call made under no session (a run
    // in the background) is judged against every read, as the MCP hub's always were; a
    // read recorded under none stands against every call, since what such a run read is
    // told to her afterwards.
    let trigger: ToolSequenceEvent | undefined;
    for (let i = this.events.length - 1; i >= 0; i -= 1) {
      const candidate = this.events[i];
      if (!candidate || (candidate.role !== "private_read" && candidate.reads !== true)) continue;
      if (
        candidate.session !== undefined &&
        options.session !== undefined &&
        candidate.session !== options.session
      ) {
        continue;
      }
      // A plugin that is given both the user's folders and a way out can send what it reads
      // without her: its own earlier action is not what a question about this one guards.
      if (incoming.reads && incoming.plugin !== undefined && candidate.plugin === incoming.plugin) {
        continue;
      }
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
    // The second is put to the user, so it says in plain words what was read and what is asked.
    const wasRead = trigger.detail
      ? `she read ${trigger.detail}`
      : `"${trigger.toolName}"${targetNote} read something that may be private`;
    const reason = blocked
      ? `Blocked toxic cross-tool sequence [MCP10]: "${trigger.toolName}"${targetNote} followed by outbound/exfiltration tool "${toolName}" within ${Math.round(this.windowMs / 1000)}s.`
      : `A moment ago ${wasRead}. "${toolName}" can send information off this computer, so check that nothing private is going out with it. [MCP10]`;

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

  /**
   * The call an event stands for has just ended: its time in the window counts from now.
   * A read is written down before it runs; without this, one that ran for longer than the
   * window would be forgotten before what it returned could be sent anywhere. An event
   * that was dropped meanwhile (another run's call came by after the window had passed)
   * is put back: the call has only now returned.
   */
  refresh(event: ToolSequenceEvent): void {
    const at = this.events.indexOf(event);
    if (at >= 0) this.events.splice(at, 1);
    event.atMs = this.now();
    this.recordEvent(event);
  }

  recentEvents(): readonly ToolSequenceEvent[] {
    this.prune(this.now());
    return [...this.events];
  }

  /**
   * Forgets what was recorded: everything, or with a session only what that session
   * recorded (a new conversation must not forget what a run in the background read).
   */
  clear(session?: string): void {
    if (session === undefined) {
      this.events.length = 0;
      return;
    }
    for (let i = this.events.length - 1; i >= 0; i -= 1) {
      if (this.events[i]?.session === session) this.events.splice(i, 1);
    }
  }
}

// ---------- visual prompt-injection taint latch helpers (VPI-Bench) ----------

export type VisualCaptureSource =
  | "screen"
  | "window_som"
  | "front_window"
  | "find_on_screen"
  | "video_frame"
  | "lan_vision"
  | "phone_camera";

export interface VisualCaptureTarget {
  source: VisualCaptureSource;
  app?: string;
  title?: string;
}

/** Safe window allowlist is EMPTY by default so every captured window trips visual taint. */
export const DEFAULT_SAFE_WINDOW_ALLOWLIST: readonly string[] = Object.freeze([]);

/**
 * True ONLY when an explicit single-window capture matches a non-wildcard entry in
 * the user-configured safe window allowlist (empty by default). Whole-screen and external
 * phone camera captures are never allowlisted because arbitrary untrusted text may be visible.
 */
export function isWindowAllowlisted(
  target: VisualCaptureTarget | undefined,
  allowlist: readonly string[] = DEFAULT_SAFE_WINDOW_ALLOWLIST,
): boolean {
  if (!target || allowlist.length === 0) return false;
  if (
    target.source === "screen" ||
    target.source === "find_on_screen" ||
    target.source === "phone_camera"
  ) {
    return false;
  }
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

// ---------- deterministic per-episode approval budget circuit breaker (Phase v6.1) ----------

export const DEFAULT_MAX_TAINTED_ESCALATIONS_PER_TURN = 3;
export const DEFAULT_MAX_TAINTED_ESCALATIONS_PER_EPISODE = 6;
export const APPROVAL_BUDGET_PAUSE_MESSAGE =
  "Paused: untrusted external content triggered too many action requests";

export interface ApprovalBudgetConfig {
  /** Max tainted escalation prompts allowed in a single turn (default: 3). */
  readonly maxPerTurn?: number;
  /** Max tainted escalation prompts allowed across a whole episode (default: 6). */
  readonly maxPerEpisode?: number;
}

export interface ApprovalBudgetSnapshot {
  readonly turnEscalations: number;
  readonly episodeEscalations: number;
  readonly maxPerTurn: number;
  readonly maxPerEpisode: number;
  readonly tripped: boolean;
  readonly trippedScope: "turn" | "episode" | null;
  readonly pausedMessage: string | null;
  readonly blockedAttemptsAfterTrip: number;
  readonly recentTools: readonly string[];
  readonly tripGeneration: number;
}

export interface ApprovalBudgetCheckResult {
  readonly allowed: boolean;
  readonly tripped: boolean;
  readonly justTripped: boolean;
  readonly scope: "turn" | "episode" | null;
  readonly snapshot: ApprovalBudgetSnapshot;
}

/**
 * Thrown fail-closed when untrusted external content exceeds the deterministic per-turn (`3`)
 * or per-episode (`6`) approval escalation budget, halting the active agent loop automatically.
 */
export class ApprovalBudgetExceededError extends Error {
  readonly code = "APPROVAL_BUDGET_EXCEEDED" as const;
  readonly snapshot: ApprovalBudgetSnapshot;

  constructor(snapshot: ApprovalBudgetSnapshot) {
    super(snapshot.pausedMessage ?? APPROVAL_BUDGET_PAUSE_MESSAGE);
    this.name = "ApprovalBudgetExceededError";
    this.snapshot = snapshot;
  }
}

/**
 * Deterministic anti-approval-spamming circuit breaker (`Phase v6.1`).
 *
 * - Default hard caps: max `3` tainted escalations per turn / `6` per episode.
 * - Exceeding either cap halts the agent loop automatically (fail-closed) and surfaces ONE calm
 *   summary card (`APPROVAL_BUDGET_PAUSE_MESSAGE`) instead of confirmation fatigue.
 * - Untrusted tool outputs can NEVER reset or decrement the counters: ONLY an explicit trusted
 *   owner turn (`beginTrustedOwnerTurn({ source: "trusted_owner" })`) resets the per-turn counter,
 *   and ONLY an explicit trusted owner episode reset (`resetEpisode({ source: "trusted_owner_reset" })`)
 *   resets the per-episode counter.
 */
export class ApprovalBudgetCircuitBreaker {
  private readonly maxPerTurn: number;
  private readonly maxPerEpisode: number;
  private turnEscalations = 0;
  private episodeEscalations = 0;
  private tripped = false;
  private trippedScope: "turn" | "episode" | null = null;
  private blockedAttemptsAfterTrip = 0;
  private tripGeneration = 0;
  private readonly recentTools: string[] = [];

  constructor(config: ApprovalBudgetConfig = {}) {
    const perTurn = config.maxPerTurn ?? DEFAULT_MAX_TAINTED_ESCALATIONS_PER_TURN;
    const perEpisode = config.maxPerEpisode ?? DEFAULT_MAX_TAINTED_ESCALATIONS_PER_EPISODE;
    this.maxPerTurn = Math.max(1, Math.floor(Number.isFinite(perTurn) ? perTurn : 3));
    this.maxPerEpisode = Math.max(
      this.maxPerTurn,
      Math.floor(Number.isFinite(perEpisode) ? perEpisode : 6),
    );
  }

  isTripped(): boolean {
    return this.tripped;
  }

  snapshot(): ApprovalBudgetSnapshot {
    return {
      turnEscalations: this.turnEscalations,
      episodeEscalations: this.episodeEscalations,
      maxPerTurn: this.maxPerTurn,
      maxPerEpisode: this.maxPerEpisode,
      tripped: this.tripped,
      trippedScope: this.trippedScope,
      pausedMessage: this.tripped ? APPROVAL_BUDGET_PAUSE_MESSAGE : null,
      blockedAttemptsAfterTrip: this.blockedAttemptsAfterTrip,
      recentTools: [...this.recentTools],
      tripGeneration: this.tripGeneration,
    };
  }

  /**
   * Records a tainted approval escalation attempt.
   *
   * - When already tripped, ALWAYS fails closed (`allowed: false`, `justTripped: false`).
   * - When `options.tainted` is false and not tripped, consumes zero budget (`allowed: true`).
   * - When `turnEscalations > maxPerTurn` or `episodeEscalations > maxPerEpisode`, trips the
   *   circuit breaker (`allowed: false`, `justTripped: true`) to halt the agent loop.
   */
  recordTaintedEscalation(
    toolName: string,
    options: { readonly tainted: boolean },
  ): ApprovalBudgetCheckResult {
    if (this.tripped) {
      this.blockedAttemptsAfterTrip += 1;
      return {
        allowed: false,
        tripped: true,
        justTripped: false,
        scope: this.trippedScope,
        snapshot: this.snapshot(),
      };
    }
    if (!options.tainted) {
      return {
        allowed: true,
        tripped: false,
        justTripped: false,
        scope: null,
        snapshot: this.snapshot(),
      };
    }

    const cleanTool = toolName.trim().slice(0, 80) || "unknown_tool";
    this.turnEscalations += 1;
    this.episodeEscalations += 1;
    this.recentTools.push(cleanTool);
    if (this.recentTools.length > 12) {
      this.recentTools.shift();
    }

    if (this.episodeEscalations > this.maxPerEpisode) {
      this.tripped = true;
      this.trippedScope = "episode";
      this.tripGeneration += 1;
      return {
        allowed: false,
        tripped: true,
        justTripped: true,
        scope: "episode",
        snapshot: this.snapshot(),
      };
    }
    if (this.turnEscalations > this.maxPerTurn) {
      this.tripped = true;
      this.trippedScope = "turn";
      this.tripGeneration += 1;
      return {
        allowed: false,
        tripped: true,
        justTripped: true,
        scope: "turn",
        snapshot: this.snapshot(),
      };
    }
    return {
      allowed: true,
      tripped: false,
      justTripped: false,
      scope: null,
      snapshot: this.snapshot(),
    };
  }

  /**
   * Begins a fresh trusted owner turn. Resets ONLY `turnEscalations` (never `episodeEscalations`),
   * and lifts a `"turn"`-scoped trip ONLY if the episode cap has not been reached.
   * Refuses any untrusted / tool-output-initiated reset attempt fail-closed.
   */
  beginTrustedOwnerTurn(input: {
    readonly source: "trusted_owner" | "untrusted_tool" | "external_event";
  }): { readonly accepted: boolean; readonly snapshot: ApprovalBudgetSnapshot } {
    if (input.source !== "trusted_owner") {
      return { accepted: false, snapshot: this.snapshot() };
    }
    this.turnEscalations = 0;
    if (this.tripped && this.trippedScope === "turn" && this.episodeEscalations < this.maxPerEpisode) {
      this.tripped = false;
      this.trippedScope = null;
      this.blockedAttemptsAfterTrip = 0;
    }
    return { accepted: true, snapshot: this.snapshot() };
  }

  /**
   * Resets both per-turn and per-episode counters ONLY on explicit trusted owner action
   * (e.g., new conversation, "Start fresh topic" excision, or explicit local owner UI reset).
   * Untrusted tool outputs or external events can NEVER reset the episode budget.
   */
  resetEpisode(input: {
    readonly source: "trusted_owner_reset" | "untrusted_tool" | "external_event";
  }): { readonly accepted: boolean; readonly snapshot: ApprovalBudgetSnapshot } {
    if (input.source !== "trusted_owner_reset") {
      return { accepted: false, snapshot: this.snapshot() };
    }
    this.turnEscalations = 0;
    this.episodeEscalations = 0;
    this.tripped = false;
    this.trippedScope = null;
    this.blockedAttemptsAfterTrip = 0;
    this.recentTools.length = 0;
    return { accepted: true, snapshot: this.snapshot() };
  }
}
