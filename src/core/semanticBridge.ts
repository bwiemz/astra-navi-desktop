import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { connect, isIP } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isPrivateIpv4, type PolicyContext } from "./permissions.ts";
import type { McpCallResult, McpHub } from "./mcpClient.ts";

const execFileAsync = promisify(execFile);

/** Deterministic four-tier application inspection and control priority ladder (Spec §4.1). */
export type ResolutionTier = "semantic-bridge" | "at-spi" | "som-ocr" | "raw-input";

/** Strict M4 priority routing tiers: OS API -> App Connector/MCP/DOM/LSP -> Accessibility -> Screenshot. */
export type PriorityTier = "os_api" | "connector_mcp" | "accessibility" | "screenshot";

export const PRIORITY_TIERS: readonly PriorityTier[] = [
  "os_api",
  "connector_mcp",
  "accessibility",
  "screenshot",
];

export interface TierTraceEntry {
  tier: PriorityTier | ResolutionTier;
  status: "hit" | "miss" | "skipped" | "error";
  durationMs: number;
  detail?: string;
}

export interface TargetBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ResolveTargetQuery<T = unknown> {
  action:
    | "inspect"
    | "controls"
    | "press"
    | "click"
    | "fill"
    | "type"
    | "key"
    | "scroll"
    | "audio"
    | "dom"
    | "diagnostics";
  target: string;
  window?: { id?: string; app?: string; title?: string; pid?: number };
  url?: string;
  uri?: string;
  mcpTool?: string;
  mcpArgs?: Record<string, unknown>;
  /** Optional explicit tier handlers; evaluated strictly in PRIORITY_TIERS order. */
  osApi?: () => Promise<T | null>;
  connectorMcp?: () => Promise<T | null>;
  accessibility?: () => Promise<T | null>;
  screenshot?: () => Promise<T | null>;
  /** Optional allowlist of tiers; unknown tier names throw immediately (fail closed). */
  allowedTiers?: readonly PriorityTier[];
}

export interface ResolveTargetResult<T = unknown> {
  ok: boolean;
  tier: PriorityTier | null;
  target: T | null;
  bounds?: TargetBounds;
  confidence?: number;
  outsideTextTainted?: boolean;
  reason?: string;
  trace: TierTraceEntry[];
}

export type SemanticAppKind = "kwin" | "editor-lsp" | "browser-dom" | "pipewire" | "mcp";

export interface SemanticBridgeProvider<TReq = unknown, TRes = unknown> {
  readonly kind: SemanticAppKind;
  readonly name: string;
  supports(target: string): boolean;
  execute(request: TReq): Promise<TRes | null>;
}

export interface LadderHandlers<T> {
  semanticBridge?(): Promise<T | null>;
  atSpi?(): Promise<T | null>;
  somOcr?(): Promise<T | null>;
  rawInput?(): Promise<T | null>;
}

export type LadderResult<T> =
  | { ok: true; tierUsed: ResolutionTier; result: T }
  | { ok: false; tierUsed: null; reason: string };

const PRIORITY_TIER_SET = new Set<string>(PRIORITY_TIERS);

function extractOptionalBounds(value: unknown): TargetBounds | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const b = (value as Record<string, unknown>)["bounds"];
  if (typeof b !== "object" || b === null) return undefined;
  const rec = b as Record<string, unknown>;
  if (
    typeof rec["x"] === "number" &&
    typeof rec["y"] === "number" &&
    typeof rec["width"] === "number" &&
    typeof rec["height"] === "number"
  ) {
    return { x: rec["x"], y: rec["y"], width: rec["width"], height: rec["height"] };
  }
  return undefined;
}

function extractOptionalConfidence(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const c = (value as Record<string, unknown>)["confidence"];
  return typeof c === "number" && Number.isFinite(c) ? c : undefined;
}

function extractOptionalTaint(value: unknown, tier: PriorityTier): boolean | undefined {
  if (tier === "screenshot") return true;
  if (typeof value !== "object" || value === null) return undefined;
  const t = (value as Record<string, unknown>)["outsideTextTainted"];
  return typeof t === "boolean" ? t : undefined;
}

/**
 * Resolves an application read or control request strictly down the 4-tier ladder:
 * - v1 (`resolve`): Semantic Bridge -> AT-SPI -> SoM OCR -> Raw Input
 * - v2 (`resolveTarget`): OS API -> Connector / MCP -> Accessibility Tree -> Screenshot
 */
export class SemanticResolver {
  enabled: boolean;
  private lastTrace: TierTraceEntry[] = [];

  constructor(enabled = false) {
    this.enabled = enabled;
  }

  getLastTrace(): readonly TierTraceEntry[] {
    return this.lastTrace.map((entry) => ({ ...entry }));
  }

  async resolve<T>(handlers: LadderHandlers<T>): Promise<LadderResult<T>> {
    const steps: readonly [ResolutionTier, (() => Promise<T | null>) | undefined][] = [
      ["semantic-bridge", this.enabled ? handlers.semanticBridge : undefined],
      ["at-spi", handlers.atSpi],
      ["som-ocr", handlers.somOcr],
      ["raw-input", handlers.rawInput],
    ];
    const trace: TierTraceEntry[] = [];
    let lastError = "";
    for (const [tier, fn] of steps) {
      if (!fn) {
        trace.push({ tier, status: "skipped", durationMs: 0 });
        continue;
      }
      const started = Date.now();
      try {
        const result = await fn();
        const durationMs = Math.max(0, Date.now() - started);
        if (result !== null) {
          trace.push({ tier, status: "hit", durationMs });
          this.lastTrace = trace;
          return { ok: true, tierUsed: tier, result };
        }
        trace.push({ tier, status: "miss", durationMs });
      } catch (error) {
        const durationMs = Math.max(0, Date.now() - started);
        lastError = error instanceof Error ? error.message : String(error);
        trace.push({ tier, status: "error", durationMs, detail: lastError });
      }
    }
    this.lastTrace = trace;
    return {
      ok: false,
      tierUsed: null,
      reason: lastError || "No resolution tier was able to handle the request.",
    };
  }

  /**
   * Strict priority target resolution:
   * 1. `os_api` -> 2. `connector_mcp` -> 3. `accessibility` -> 4. `screenshot` (last resort).
   * Immediately short-circuits on the first non-null/non-undefined hit without invoking lower tiers.
   */
  async resolveTarget<T>(query: ResolveTargetQuery<T>): Promise<ResolveTargetResult<T>> {
    if (query.allowedTiers !== undefined) {
      for (const tier of query.allowedTiers) {
        if (!PRIORITY_TIER_SET.has(tier)) {
          throw new Error(`Unknown priority tier "${String(tier)}".`);
        }
      }
    }

    const allowSet = query.allowedTiers ? new Set<PriorityTier>(query.allowedTiers) : null;
    const handlers: readonly [PriorityTier, (() => Promise<T | null>) | undefined][] = [
      ["os_api", query.osApi],
      ["connector_mcp", query.connectorMcp],
      ["accessibility", query.accessibility],
      ["screenshot", query.screenshot],
    ];

    const trace: TierTraceEntry[] = [];
    let lastError = "";

    for (const [tier, fn] of handlers) {
      if ((allowSet && !allowSet.has(tier)) || !fn) {
        trace.push({
          tier,
          status: "skipped",
          durationMs: 0,
          ...(allowSet && !allowSet.has(tier) ? { detail: "excluded by allowedTiers" } : {}),
        });
        continue;
      }

      const started = Date.now();
      try {
        const result = await fn();
        const durationMs = Math.max(0, Date.now() - started);
        if (result !== null && result !== undefined) {
          trace.push({ tier, status: "hit", durationMs });
          this.lastTrace = trace;
          const bounds = extractOptionalBounds(result);
          const confidence = extractOptionalConfidence(result);
          const outsideTextTainted = extractOptionalTaint(result, tier);
          return {
            ok: true,
            tier,
            target: result,
            ...(bounds ? { bounds } : {}),
            ...(confidence !== undefined ? { confidence } : {}),
            ...(outsideTextTainted !== undefined ? { outsideTextTainted } : {}),
            trace,
          };
        }
        trace.push({ tier, status: "miss", durationMs });
      } catch (error) {
        const durationMs = Math.max(0, Date.now() - started);
        lastError = error instanceof Error ? error.message : String(error);
        trace.push({ tier, status: "error", durationMs, detail: lastError });
      }
    }

    this.lastTrace = trace;
    return {
      ok: false,
      tier: null,
      target: null,
      reason: lastError || "All resolution tiers failed.",
      trace,
    };
  }
}

// ---------- 1. PipeWire Audio Graph Bridge ----------

export interface PipeWireNodeInfo {
  id: number;
  name: string;
  app: string;
  mediaClass: string;
}

export interface PipeWireLinkInfo {
  id: number;
  outputNode: number;
  inputNode: number;
}

/** Parses `pw-dump` JSON array into normalized audio nodes and graph links. */
export function parsePipeWireDump(rawJson: string): {
  nodes: PipeWireNodeInfo[];
  links: PipeWireLinkInfo[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { nodes: [], links: [] };
  }
  if (!Array.isArray(parsed)) return { nodes: [], links: [] };

  const nodes: PipeWireNodeInfo[] = [];
  const links: PipeWireLinkInfo[] = [];

  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const obj = item as Record<string, unknown>;
    const type = obj["type"];
    const id = typeof obj["id"] === "number" ? obj["id"] : -1;
    const info = obj["info"] as Record<string, unknown> | undefined;
    if (id < 0 || !info) continue;

    if (type === "PipeWire:Interface:Node") {
      const props = info["props"] as Record<string, unknown> | undefined;
      if (!props) continue;
      nodes.push({
        id,
        name: String(props["node.name"] ?? ""),
        app: String(props["application.name"] ?? props["node.description"] ?? props["node.name"] ?? ""),
        mediaClass: String(props["media.class"] ?? ""),
      });
    } else if (type === "PipeWire:Interface:Link") {
      const outId = Number(info["output-node-id"]);
      const inId = Number(info["input-node-id"]);
      if (Number.isInteger(outId) && Number.isInteger(inId)) {
        links.push({ id, outputNode: outId, inputNode: inId });
      }
    }
  }
  return { nodes, links };
}

export class PipeWireAudioBridge {
  private readonly run: (program: string, args: readonly string[]) => Promise<string>;

  constructor(run?: (program: string, args: readonly string[]) => Promise<string>) {
    this.run =
      run ??
      (async (program, args) => {
        const res = await execFileAsync(program, args, {
          timeout: 5_000,
          encoding: "utf8",
          maxBuffer: 4 * 1024 * 1024,
        });
        return res.stdout;
      });
  }

  async snapshot(): Promise<{ nodes: PipeWireNodeInfo[]; links: PipeWireLinkInfo[] }> {
    return parsePipeWireDump(await this.run("pw-dump", []));
  }

  async setNodeVolume(nodeId: number, percent: number): Promise<void> {
    if (!Number.isInteger(nodeId) || nodeId <= 0) {
      throw new Error("Give a positive PipeWire node id.");
    }
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    await this.run("wpctl", ["set-volume", String(nodeId), `${clamped}%`]);
  }
}

// ---------- 2. Editor LSP JSON-RPC Framing Bridge ----------

/** Frames a JSON-RPC 2.0 message with `Content-Length` headers for LSP communication. */
export function encodeLspMessage(payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.from(`Content-Length: ${json.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, json]);
}

/** Incrementally decodes framed LSP JSON-RPC messages from a byte buffer. */
export function decodeLspMessages(chunk: Buffer, state: { buf: Buffer }): unknown[] {
  state.buf = Buffer.concat([state.buf, chunk]);
  const out: unknown[] = [];

  while (true) {
    const sep = state.buf.indexOf("\r\n\r\n");
    if (sep === -1) break;
    const header = state.buf.subarray(0, sep).toString("ascii");
    const lenMatch = /Content-Length:\s*(\d+)/i.exec(header);
    if (!lenMatch?.[1]) {
      state.buf = Buffer.alloc(0);
      break;
    }
    const bodyLen = Number.parseInt(lenMatch[1], 10);
    if (!Number.isFinite(bodyLen) || bodyLen < 0 || bodyLen > 16 * 1024 * 1024) {
      state.buf = Buffer.alloc(0);
      break;
    }
    const bodyStart = sep + 4;
    if (state.buf.length < bodyStart + bodyLen) break;
    const bodyBytes = state.buf.subarray(bodyStart, bodyStart + bodyLen);
    state.buf = state.buf.subarray(bodyStart + bodyLen);
    try {
      out.push(JSON.parse(bodyBytes.toString("utf8")) as unknown);
    } catch {
      // ignore malformed JSON-RPC frame
    }
  }
  return out;
}

export interface EditorDiagnostic {
  uri: string;
  line: number;
  severity: "error" | "warning" | "info";
  message: string;
}

export class EditorLspBridge implements SemanticBridgeProvider<
  { method: "diagnostics"; uri?: string },
  EditorDiagnostic[]
> {
  readonly kind = "editor-lsp" as const;
  readonly name = "Editor LSP";
  private readonly diagnosticsByUri = new Map<string, EditorDiagnostic[]>();

  supports(target: string): boolean {
    return /(code|vscode|codium|zed|kate|neovim|nvim)/i.test(target);
  }

  ingestNotification(msg: Record<string, unknown>): void {
    if (msg["method"] !== "textDocument/publishDiagnostics") return;
    const params = msg["params"] as Record<string, unknown> | undefined;
    const uri = typeof params?.["uri"] === "string" ? params["uri"] : "";
    const list = Array.isArray(params?.["diagnostics"]) ? params["diagnostics"] : [];
    if (!uri) return;
    const parsed: EditorDiagnostic[] = [];
    for (const d of list) {
      if (typeof d !== "object" || d === null) continue;
      const item = d as Record<string, unknown>;
      const range = item["range"] as Record<string, unknown> | undefined;
      const start = range?.["start"] as Record<string, unknown> | undefined;
      const line = typeof start?.["line"] === "number" ? start["line"] + 1 : 1;
      const sevNum = Number(item["severity"] ?? 1);
      const severity: EditorDiagnostic["severity"] =
        sevNum === 1 ? "error" : sevNum === 2 ? "warning" : "info";
      if (typeof item["message"] === "string") {
        parsed.push({ uri, line, severity, message: item["message"].slice(0, 400) });
      }
    }
    this.diagnosticsByUri.set(uri, parsed);
  }

  async execute(request: { method: "diagnostics"; uri?: string }): Promise<EditorDiagnostic[]> {
    if (request.uri) {
      return [...(this.diagnosticsByUri.get(request.uri) ?? [])];
    }
    return [...this.diagnosticsByUri.values()].flat();
  }
}

// ---------- 3. Browser Native Messaging DOM Bridge ----------

const MAX_NATIVE_MSG_BYTES = 1024 * 1024;

/** Encodes a Chrome/Firefox Native Messaging 32-bit LE length-prefixed JSON payload. */
export function encodeNativeMessage(payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  if (json.length > MAX_NATIVE_MSG_BYTES) {
    throw new Error("Native messaging payload exceeded 1 MiB limit.");
  }
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(json.length, 0);
  return Buffer.concat([lenBuf, json]);
}

/** Decodes complete Native Messaging frames, returning remaining partial bytes. */
export function decodeNativeMessages(buffer: Buffer): { messages: unknown[]; rest: Buffer } {
  const messages: unknown[] = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const len = buffer.readUInt32LE(offset);
    if (len > MAX_NATIVE_MSG_BYTES) {
      return { messages, rest: Buffer.alloc(0) };
    }
    if (offset + 4 + len > buffer.length) break;
    const raw = buffer.subarray(offset + 4, offset + 4 + len).toString("utf8");
    offset += 4 + len;
    try {
      messages.push(JSON.parse(raw) as unknown);
    } catch {
      // skip invalid JSON
    }
  }
  return { messages, rest: buffer.subarray(offset) };
}

/** Strict origin allowlist enforcing Spec §4.1 before reading browser DOM state. */
export function isBrowserOriginAllowed(rawUrl: string, allowlist: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const normalizedAllow = new Set(
    allowlist
      .map((entry) => {
        try {
          return new URL(entry).origin;
        } catch {
          return entry.trim().toLowerCase();
        }
      })
      .filter(Boolean),
  );
  if (!normalizedAllow.has(url.origin)) return false;

  // Private/loopback hosts must still match explicit exact origin (not wildcards).
  if (
    host === "localhost" ||
    host === "::1" ||
    (isIP(host) === 4 && isPrivateIpv4(host))
  ) {
    return normalizedAllow.has(url.origin);
  }
  return true;
}

export const NATIVE_HOST_NAME = "app.astranavi.dom_bridge";

export interface BrowserDomState {
  url: string;
  title: string;
  articleText: string;
  selection?: string;
  mediaPlaying?: {
    title: string;
    paused: boolean;
    playing?: boolean;
    artist?: string;
    currentTime?: number;
    duration?: number;
  } | null;
}

export class BrowserDomBridge {
  private readonly allowlist: () => readonly string[];
  private readonly queryExtension: (url: string) => Promise<BrowserDomState | null>;

  constructor(options: {
    allowlist: () => readonly string[];
    queryExtension: (url: string) => Promise<BrowserDomState | null>;
  }) {
    this.allowlist = options.allowlist;
    this.queryExtension = options.queryExtension;
  }

  async readPage(url: string): Promise<BrowserDomState | null> {
    if (!isBrowserOriginAllowed(url, this.allowlist())) {
      throw new Error(`Browser DOM bridge refused unlisted or restricted origin: ${url}`);
    }
    return this.queryExtension(url);
  }
}

export function defaultDomBridgeSocketPath(platform = process.platform): string {
  const override = process.env["ASTRA_NAVI_DOM_SOCKET"];
  if (override) return override;
  if (platform === "win32") return "\\\\.\\pipe\\astra-navi-dom-bridge";
  const xdg = process.env["XDG_DATA_HOME"];
  const base = xdg && xdg.length > 0 ? xdg : join(homedir(), ".local", "share");
  const primary = join(base, "astra-navi");
  const legacy = join(base, "ai-chan");
  const dataRoot = !existsSync(primary) && existsSync(legacy) ? legacy : primary;
  return join(dataRoot, "scratch", "dom-bridge.sock");
}

/**
 * Connects over local Native Messaging IPC socket/pipe (`native-host.mjs`) to request
 * read-only page state from the browser extension, gated strictly by `allowlist`.
 */
export class NativeBrowserDomClient {
  private readonly allowlist: () => readonly string[];
  private readonly socketPath: () => string;
  private readonly timeoutMs: number;
  private readonly bridge: BrowserDomBridge;

  constructor(options: {
    allowlist: () => readonly string[];
    socketPath?: () => string;
    timeoutMs?: number;
  }) {
    this.allowlist = options.allowlist;
    this.socketPath = options.socketPath ?? (() => defaultDomBridgeSocketPath());
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.bridge = new BrowserDomBridge({
      allowlist: this.allowlist,
      queryExtension: (url) => this.requestNative("read-page", url),
    });
  }

  private requestNative(action: "read-page" | "ping", url?: string): Promise<BrowserDomState | null> {
    return new Promise((resolve, reject) => {
      const targetSocket = this.socketPath();
      const id = randomUUID();
      const socket = connect(targetSocket);
      let recv = Buffer.alloc(0);
      let settled = false;

      const finish = (err: Error | null, value: BrowserDomState | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) reject(err);
        else resolve(value);
      };

      const timer = setTimeout(
        () => finish(new Error(`Browser DOM bridge timed out waiting for ${NATIVE_HOST_NAME}.`), null),
        this.timeoutMs,
      );

      socket.on("connect", () => {
        socket.write(encodeNativeMessage({ id, action, ...(url ? { url } : {}) }));
      });
      socket.on("data", (chunk: Buffer) => {
        const combined = Buffer.concat([recv, chunk]);
        const decoded = decodeNativeMessages(combined);
        recv = Buffer.from(decoded.rest);
        for (const msg of decoded.messages) {
          if (typeof msg !== "object" || msg === null) continue;
          const record = msg as Record<string, unknown>;
          if (record["id"] !== id) continue;
          if (record["ok"] !== true) {
            finish(new Error(String(record["error"] ?? "Browser DOM bridge failed.")), null);
            return;
          }
          const data = record["data"] as BrowserDomState | undefined;
          finish(null, data ?? null);
          return;
        }
      });
      socket.on("error", (err) => finish(err, null));
      socket.on("end", () => finish(new Error("Browser DOM bridge disconnected before replying."), null));
    });
  }

  async ping(): Promise<boolean> {
    try {
      await this.requestNative("ping");
      return true;
    } catch {
      return false;
    }
  }

  async readPage(url: string): Promise<BrowserDomState | null> {
    return this.bridge.readPage(url);
  }
}

// ---------- 4. KWin Topology Bridge ----------

export interface KWinTopology {
  desktopCount: number;
  currentDesktop: number;
  activeActivity: string;
  activities: string[];
}

export function parseKWinTopology(rawJson: string): KWinTopology | null {
  try {
    const obj = JSON.parse(rawJson) as Record<string, unknown>;
    const desktopCount = Number(obj["desktopCount"]);
    const currentDesktop = Number(obj["currentDesktop"]);
    if (!Number.isInteger(desktopCount) || desktopCount < 1) return null;
    if (!Number.isInteger(currentDesktop) || currentDesktop < 1) return null;
    const activities = Array.isArray(obj["activities"])
      ? obj["activities"].filter((a): a is string => typeof a === "string")
      : [];
    return {
      desktopCount,
      currentDesktop,
      activeActivity: typeof obj["activeActivity"] === "string" ? obj["activeActivity"] : "",
      activities,
    };
  } catch {
    return null;
  }
}

// ---------- 5. Native MCP Semantic Bridge ----------

export interface McpBridgeRequest {
  tool: string;
  args?: Record<string, unknown>;
}

export interface McpSemanticBridgeOptions {
  onOutsideText?: () => void;
  policyContext?: () => PolicyContext;
  confirm?: (reason: string, sensitive: boolean) => Promise<boolean>;
}

/** Exposes connected MCP servers as a first-class Semantic Bridge provider. */
export class McpSemanticBridge implements SemanticBridgeProvider<McpBridgeRequest, McpCallResult> {
  readonly kind: SemanticAppKind = "mcp";
  readonly name = "Native MCP Client Bridge";
  private readonly hub: McpHub;
  private readonly options?: McpSemanticBridgeOptions;

  constructor(hub: McpHub, options?: McpSemanticBridgeOptions) {
    this.hub = hub;
    this.options = options;
  }

  resolveTool(
    target: string,
    preferredAction: "inspect" | "controls" | "click" = "inspect",
  ): string | null {
    const raw = target.trim();
    if (!raw) return null;
    const clean = raw.startsWith("mcp:") ? raw : `mcp:${raw}`;
    const tools = this.hub.listPrefixedTools();
    const exact = tools.find((entry) => entry.fullName === clean);
    if (exact) return exact.fullName;

    const bare = (raw.startsWith("mcp:") ? raw.slice(4) : raw).trim().toLowerCase();
    if (!bare) return null;

    // If caller explicitly named <serverId>.<toolName> for a connected server, fail closed on unknown tool.
    const dotIdx = bare.indexOf(".");
    if (dotIdx > 0) {
      const prefix = bare.slice(0, dotIdx);
      if (tools.some((entry) => entry.serverId.toLowerCase() === prefix)) {
        return null;
      }
    }

    const tokens = new Set(bare.split(/[\s./:_-]+/).filter((token) => token.length >= 3));
    const candidates = tools.filter((entry) => {
      const sid = entry.serverId.toLowerCase();
      if (sid === bare) return true;
      return sid.length >= 3 && tokens.has(sid);
    });
    if (candidates.length === 0) return null;

    const actionHints: Record<"inspect" | "controls" | "click", RegExp> = {
      inspect: /(inspect|read|get|view|state|snapshot|list|status|query)/i,
      controls: /(controls|list|tree|elements|widgets|nodes|get|read|inspect)/i,
      click: /(click|press|trigger|invoke|activate|run|export|submit|action)/i,
    };
    const hintRe = actionHints[preferredAction];
    const score = (entry: (typeof candidates)[number]): number => {
      const name = entry.tool.name;
      const ro = entry.tool.annotations?.readOnlyHint === true;
      const destr = entry.tool.annotations?.destructiveHint === true;
      let s = 0;
      if (hintRe.test(name)) s += 10;
      if (preferredAction !== "click" && ro) s += 5;
      if (preferredAction !== "click" && destr) s -= 20;
      if (preferredAction === "click" && destr) s -= 2;
      return s;
    };
    const sorted = [...candidates].sort((a, b) => score(b) - score(a));
    const best = sorted[0];
    if (!best) return null;
    if (
      preferredAction !== "click" &&
      best.tool.annotations?.destructiveHint === true &&
      candidates.length > 1
    ) {
      const nonDestructive = sorted.find((entry) => entry.tool.annotations?.destructiveHint !== true);
      if (nonDestructive) return nonDestructive.fullName;
    }
    return best.fullName;
  }

  supports(target: string): boolean {
    return this.resolveTool(target) !== null;
  }

  async execute(
    request: McpBridgeRequest,
    preferredAction: "inspect" | "controls" | "click" = "inspect",
  ): Promise<McpCallResult | null> {
    const resolved = this.resolveTool(request.tool, preferredAction);
    if (!resolved) return null;
    const result = await this.hub.callPrefixedTool(resolved, request.args ?? {}, {
      ...(this.options?.policyContext ? { policyContext: this.options.policyContext() } : {}),
      ...(this.options?.confirm ? { confirm: this.options.confirm } : {}),
      ...(this.options?.onOutsideText ? { onOutsideText: this.options.onOutsideText } : {}),
    });
    return result;
  }

  snapshot(): {
    servers: number;
    connectedTools: { fullName: string; serverId: string; description: string }[];
  } {
    const tools = this.hub.listPrefixedTools();
    return {
      servers: this.hub.listServers().length,
      connectedTools: tools.map((entry) => ({
        fullName: entry.fullName,
        serverId: entry.serverId,
        description: entry.tool.description ?? "",
      })),
    };
  }
}

export interface SemanticBridgeBundle {
  resolver: SemanticResolver;
  pipeWire?: PipeWireAudioBridge;
  editorLsp?: EditorLspBridge;
  browserDom?: NativeBrowserDomClient;
  mcpBridge?: McpSemanticBridge;
}
