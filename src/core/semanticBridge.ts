import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { connect, isIP } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { CoActHybridRouter } from "./coactRouter.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import type { IdeBridgeServer, IdeDiagnostic } from "./ideBridge.ts";
import {
  forbiddenBrowserAction,
  isBankingOrFinancialOrigin,
} from "./operateRules.ts";
import { isPrivateIpv4, type PolicyContext } from "./permissions.ts";
import {
  isBankingWindowTitle,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import type { ToolSequenceGuard } from "./riskRules.ts";
import type { McpCallResult, McpHub } from "./mcpClient.ts";
import {
  reResolveUnifiedTargetBinding,
  type ReResolveUnifiedBindingOptions,
  type ReResolveUnifiedBindingResult,
  type UnifiedTargetBinding,
} from "./unifiedTargetBinding.ts";
import {
  WebMcpPolicyBridge,
  type RawWebMcpToolDescriptor,
  type WebMcpInvocationRequest,
  type WebMcpInvocationResult,
  type WebMcpRegisterPageToolsResult,
  type WebMcpSessionBinding,
} from "./webMcpBridge.ts";

const execFileAsync = promisify(execFile);

/** Strict M4 priority routing tiers: OS API -> App Connector/MCP/DOM/LSP -> Accessibility -> Screenshot. */
export type PriorityTier = "os_api" | "connector_mcp" | "accessibility" | "screenshot";

export const PRIORITY_TIERS: readonly PriorityTier[] = [
  "os_api",
  "connector_mcp",
  "accessibility",
  "screenshot",
];

export interface TierTraceEntry {
  tier: PriorityTier;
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
 * OS API -> Connector / MCP -> Accessibility Tree -> Screenshot.
 */
export class SemanticResolver {
  private lastTrace: TierTraceEntry[] = [];

  getLastTrace(): readonly TierTraceEntry[] {
    return this.lastTrace.map((entry) => ({ ...entry }));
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

  /**
   * Re-resolves a canonical `UnifiedTargetBinding` fresh through strict `PRIORITY_TIERS` order
   * (`os_api -> connector_mcp -> accessibility -> screenshot`), verifying window/control identity,
   * permissions, revisions, and safe layout drift without ever reusing stale coordinates.
   */
  async resolveUnifiedBinding(
    binding: UnifiedTargetBinding,
    options: Omit<ReResolveUnifiedBindingOptions, "resolver">,
  ): Promise<ReResolveUnifiedBindingResult> {
    return reResolveUnifiedTargetBinding(binding, {
      ...options,
      resolver: this,
    });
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

export interface PipeWireAudioStreamInfo {
  id: number;
  name: string;
  app: string;
  mediaClass: string;
  direction: "output" | "input" | "sink" | "source" | "other";
  capturing: boolean;
}

export interface PipeWireAudioBridgeOptions {
  /** When true (O-1a default in `createLiveSemanticBridgeStack`), disallows volume mutations. */
  readOnly?: boolean;
}

export class PipeWireAudioBridge {
  readonly readOnly: boolean;
  private readonly run: (program: string, args: readonly string[]) => Promise<string>;

  constructor(
    run?: (program: string, args: readonly string[]) => Promise<string>,
    options?: PipeWireAudioBridgeOptions,
  ) {
    this.readOnly = options?.readOnly === true;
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

  /**
   * Read-only discovery of PipeWire audio playback and microphone capture streams.
   * Returns an empty list gracefully if PipeWire (`pw-dump`) is unavailable.
   */
  async listAudioStreams(): Promise<PipeWireAudioStreamInfo[]> {
    let snap: { nodes: PipeWireNodeInfo[]; links: PipeWireLinkInfo[] };
    try {
      snap = await this.snapshot();
    } catch {
      return [];
    }
    const streams: PipeWireAudioStreamInfo[] = [];
    for (const node of snap.nodes) {
      const mc = node.mediaClass;
      let direction: PipeWireAudioStreamInfo["direction"] = "other";
      if (/^Stream\/Output\/Audio/i.test(mc)) direction = "output";
      else if (/^Stream\/Input\/Audio/i.test(mc)) direction = "input";
      else if (/^Audio\/Sink/i.test(mc)) direction = "sink";
      else if (/^Audio\/Source/i.test(mc)) direction = "source";
      else if (!/Audio/i.test(mc)) continue;
      streams.push({
        id: node.id,
        name: node.name,
        app: node.app,
        mediaClass: mc,
        direction,
        capturing: direction === "input" || direction === "source",
      });
    }
    return streams;
  }

  async setNodeVolume(nodeId: number, percent: number): Promise<void> {
    if (this.readOnly) {
      throw new Error("PipeWireAudioBridge is in read-only mode; volume mutations are disabled.");
    }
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

export type IdeBridgeDiagnosticsSource = Pick<
  IdeBridgeServer,
  "getDiagnostics" | "listClients" | "isRunning"
> & {
  getCachedDiagnostics?: () => IdeDiagnostic[];
  onDiagnosticsChanged?: (listener: (diagnostics: readonly IdeDiagnostic[]) => void) => () => void;
};

export interface EditorLspBridgeOptions {
  ideBridge?: IdeBridgeDiagnosticsSource;
  exclusionPolicy?: ExclusionPolicy;
}

function ideDiagnosticToEditorDiagnostic(diag: IdeDiagnostic): EditorDiagnostic {
  let uri = diag.uri?.trim() || "";
  if (!uri) {
    try {
      uri = isAbsolute(diag.file) ? pathToFileURL(diag.file).href : diag.file;
    } catch {
      uri = diag.file;
    }
  }
  const severity: EditorDiagnostic["severity"] =
    diag.severity === "error" ? "error" : diag.severity === "warning" ? "warning" : "info";
  return {
    uri,
    line: Math.max(1, Math.trunc(diag.line)),
    severity,
    message: diag.message.slice(0, 400),
  };
}

export class EditorLspBridge implements SemanticBridgeProvider<
  { method: "diagnostics"; uri?: string },
  EditorDiagnostic[]
> {
  readonly kind = "editor-lsp" as const;
  readonly name = "Editor LSP";
  private readonly diagnosticsByUri = new Map<string, EditorDiagnostic[]>();
  private ideDiagnosticsByUri = new Map<string, EditorDiagnostic[]>();
  private ideBridge: IdeBridgeDiagnosticsSource | undefined;
  private exclusionPolicy: ExclusionPolicy | undefined;
  private unsubscribeIde: (() => void) | null = null;

  constructor(options?: EditorLspBridgeOptions) {
    this.exclusionPolicy = options?.exclusionPolicy;
    if (options?.ideBridge) {
      this.attachIdeBridge(options.ideBridge, options.exclusionPolicy);
    }
  }

  supports(target: string): boolean {
    return /(code|vscode|codium|zed|kate|neovim|nvim|cursor|windsurf)/i.test(target);
  }

  private isUriExcluded(uriOrPath: string): boolean {
    if (!this.exclusionPolicy) return false;
    return this.exclusionPolicy.isExcluded({ path: uriOrPath, url: uriOrPath });
  }

  private syncFromIdeSnapshot(diagnostics: readonly IdeDiagnostic[]): void {
    const grouped = new Map<string, EditorDiagnostic[]>();
    for (const diag of diagnostics) {
      if (this.isUriExcluded(diag.file) || (diag.uri && this.isUriExcluded(diag.uri))) {
        continue;
      }
      const mapped = ideDiagnosticToEditorDiagnostic(diag);
      const list = grouped.get(mapped.uri) ?? [];
      list.push(mapped);
      grouped.set(mapped.uri, list);
    }
    this.ideDiagnosticsByUri = grouped;
  }

  attachIdeBridge(
    ideBridge: IdeBridgeDiagnosticsSource,
    exclusionPolicy?: ExclusionPolicy,
  ): () => void {
    this.detachIdeBridge();
    this.ideBridge = ideBridge;
    if (exclusionPolicy !== undefined) {
      this.exclusionPolicy = exclusionPolicy;
    }
    if (typeof ideBridge.getCachedDiagnostics === "function") {
      this.syncFromIdeSnapshot(ideBridge.getCachedDiagnostics());
    }
    if (typeof ideBridge.onDiagnosticsChanged === "function") {
      this.unsubscribeIde = ideBridge.onDiagnosticsChanged((diags) => {
        this.syncFromIdeSnapshot(diags);
      });
    }
    return () => this.detachIdeBridge();
  }

  detachIdeBridge(): void {
    if (this.unsubscribeIde) {
      this.unsubscribeIde();
      this.unsubscribeIde = null;
    }
    this.ideBridge = undefined;
    this.ideDiagnosticsByUri.clear();
  }

  dispose(): void {
    this.detachIdeBridge();
  }

  ingestNotification(msg: Record<string, unknown>): void {
    if (msg["method"] !== "textDocument/publishDiagnostics") return;
    const params = msg["params"] as Record<string, unknown> | undefined;
    const uri = typeof params?.["uri"] === "string" ? params["uri"] : "";
    const list = Array.isArray(params?.["diagnostics"]) ? params["diagnostics"] : [];
    if (!uri) return;
    if (this.isUriExcluded(uri)) {
      this.diagnosticsByUri.delete(uri);
      return;
    }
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
    if (request.uri && this.isUriExcluded(request.uri)) {
      return [];
    }
    if (this.ideBridge && this.ideBridge.isRunning()) {
      if (typeof this.ideBridge.getCachedDiagnostics === "function") {
        this.syncFromIdeSnapshot(this.ideBridge.getCachedDiagnostics());
      } else if (this.ideBridge.listClients().length > 0) {
        try {
          const live = await this.ideBridge.getDiagnostics(
            request.uri ? { file: request.uri } : {},
          );
          if (live.ok) {
            this.syncFromIdeSnapshot(live.diagnostics);
          }
        } catch {
          // Fall back gracefully to cached notifications if live IDE RPC times out.
        }
      }
    }
    if (request.uri) {
      return [
        ...(this.diagnosticsByUri.get(request.uri) ?? []),
        ...(this.ideDiagnosticsByUri.get(request.uri) ?? []),
      ].filter((d) => !this.isUriExcluded(d.uri));
    }
    return [
      ...[...this.diagnosticsByUri.values()].flat(),
      ...[...this.ideDiagnosticsByUri.values()].flat(),
    ].filter((d) => !this.isUriExcluded(d.uri));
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

export const INTERACTIVE_BROWSER_ACTIONS = ["click", "fill", "navigate"] as const;
export type InteractiveBrowserAction = (typeof INTERACTIVE_BROWSER_ACTIONS)[number];

export interface BrowserDomState {
  url: string;
  title: string;
  articleText: string;
  selection?: string;
  incognito?: boolean;
  mediaPlaying?: {
    title: string;
    paused: boolean;
    playing?: boolean;
    artist?: string;
    currentTime?: number;
    duration?: number;
  } | null;
}

export type TaggedBrowserDomState = BrowserDomState & {
  /** Always true: returned DOM content is attacker-controlled untrusted outside text (`O-1b`). */
  readonly outsideText: true;
  readonly outsideTextTainted: true;
  readonly provenanceClass: "outside_tainted";
};

export interface BrowserOutsideTextEvent {
  url: string;
  title: string;
  action: "read-page" | InteractiveBrowserAction;
}

export interface BrowserStepUpRequest {
  action: InteractiveBrowserAction;
  url: string;
  reason: string;
  severity: "none" | "high" | "critical";
  pair?: string;
}

export interface BrowserInteractiveActionBase {
  /** Current page URL (must match allowlist and pass ExclusionPolicy & operateRules). */
  url: string;
  /** Optional current tab title for privacy/sign-in/banking checks. */
  title?: string;
  /** True when operating on a private/incognito tab (always refused). */
  incognito?: boolean;
  /** True when the action should execute in a non-focus-stealing background tab (`O-6`). */
  backgroundTab?: boolean;
  /** True when the turn/session already read outside text (enforces MAX_TYPED_CHARS on fill). */
  readOutsideText?: boolean;
  /** Optional per-call ToolSequenceGuard override (defaults to client's configured guard). */
  sequenceGuard?: ToolSequenceGuard;
  /** Optional ToolSequenceGuard session key. */
  sequenceSession?: string;
  /** Optional per-call step-up confirmation handler when ToolSequenceGuard flags toxic egress. */
  confirmStepUp?: (req: BrowserStepUpRequest) => Promise<boolean> | boolean;
  /** Mark this call as sensitive for ToolSequenceGuard classification. */
  sensitive?: boolean;
}

export interface BrowserClickRequest extends BrowserInteractiveActionBase {
  /** Element selector cue (CSS / ARIA / semantic descriptor). */
  selector: string;
  inputType?: string;
  inputName?: string;
  inputId?: string;
  autocomplete?: string;
  ariaLabel?: string;
  placeholder?: string;
}

export interface BrowserFillRequest extends BrowserInteractiveActionBase {
  /** Target input selector cue. */
  selector: string;
  /** Text to type/fill into the element. */
  text: string;
  inputType?: string;
  inputName?: string;
  inputId?: string;
  autocomplete?: string;
  ariaLabel?: string;
  placeholder?: string;
}

export interface BrowserNavigateRequest extends BrowserInteractiveActionBase {
  /** Destination URL (defaults to `url` when omitted). */
  targetUrl?: string;
}

export interface BrowserInteractiveActionResult {
  ok: boolean;
  action: InteractiveBrowserAction;
  url: string;
  /** Explicit MCP10 role under which this browser write/navigation was evaluated. */
  readonly sequenceGuardRole: "exfil_egress";
  /** Always true: any DOM context returned by a browser action is untrusted outside text. */
  readonly outsideText: true;
  readonly outsideTextTainted: true;
  readonly provenanceClass: "outside_tainted";
  backgroundTab: boolean;
  page: TaggedBrowserDomState | null;
  detail?: string;
}

export interface NativeBrowserBridgeRequest {
  id: string;
  action:
    | "read-page"
    | "ping"
    | "webmcp-discover"
    | "webmcp-invoke"
    | InteractiveBrowserAction;
  url?: string;
  targetUrl?: string;
  selector?: string;
  text?: string;
  backgroundTab?: boolean;
  active?: boolean;
  tabId?: number;
  frameId?: number;
  expectedOrigin?: string;
  documentSessionNonce?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
}

export interface NativeBrowserBridgeResponse {
  ok: boolean;
  data?: BrowserDomState | Record<string, unknown> | null;
  detail?: string;
  error?: string;
  errorCode?: string;
}

function tagBrowserDomState(page: BrowserDomState): TaggedBrowserDomState {
  return {
    ...page,
    outsideText: true,
    outsideTextTainted: true,
    provenanceClass: "outside_tainted",
  };
}

function attachNonEnumerableOutsideTextProvenance(page: BrowserDomState): BrowserDomState {
  // Non-enumerable provenance tags preserve exact enumerable `toEqual` shape for read-only
  // `BrowserDomState` callers while ensuring runtime provenance inspection sees outsideText=true.
  const copy: BrowserDomState = { ...page };
  Object.defineProperties(copy, {
    outsideText: { value: true, enumerable: false, configurable: false },
    outsideTextTainted: { value: true, enumerable: false, configurable: false },
    provenanceClass: { value: "outside_tainted", enumerable: false, configurable: false },
  });
  return copy;
}

export class BrowserDomBridge {
  private readonly allowlist: () => readonly string[];
  private readonly queryExtension: (url: string) => Promise<BrowserDomState | null>;
  private readonly exclusionPolicy: ExclusionPolicy | undefined;
  private readonly onOutsideText: ((event: BrowserOutsideTextEvent) => void) | undefined;

  constructor(options: {
    allowlist: () => readonly string[];
    queryExtension: (url: string) => Promise<BrowserDomState | null>;
    exclusionPolicy?: ExclusionPolicy;
    onOutsideText?: (event: BrowserOutsideTextEvent) => void;
  }) {
    this.allowlist = options.allowlist;
    this.queryExtension = options.queryExtension;
    this.exclusionPolicy = options.exclusionPolicy;
    this.onOutsideText = options.onOutsideText;
  }

  async readPage(url: string): Promise<BrowserDomState | null> {
    if (this.exclusionPolicy?.isExcluded({ url })) {
      throw new Error(`Browser DOM bridge refused excluded URL: ${url}`);
    }
    if (isBankingOrFinancialOrigin(url)) {
      throw new Error(`Browser DOM bridge refused banking/financial URL: ${url}`);
    }
    if (!isBrowserOriginAllowed(url, this.allowlist())) {
      throw new Error(`Browser DOM bridge refused unlisted or restricted origin: ${url}`);
    }
    const page = await this.queryExtension(url);
    if (!page) return null;
    if (page.incognito === true) {
      throw new Error("Private browsing tabs are excluded from local DOM inspection.");
    }
    if (
      this.exclusionPolicy?.isExcluded({
        url: page.url || url,
        title: page.title,
      })
    ) {
      throw new Error("Browser DOM bridge refused excluded page title or URL.");
    }
    if (
      isBankingOrFinancialOrigin(page.url || url) ||
      isPrivateWindowTitle(page.title) ||
      isBankingWindowTitle(page.title)
    ) {
      throw new Error("Browser DOM bridge refused private or banking page.");
    }
    this.onOutsideText?.({
      url: page.url || url,
      title: page.title,
      action: "read-page",
    });
    return attachNonEnumerableOutsideTextProvenance(page);
  }
}

/**
 * Returns the standard cross-platform Chrome/Chromium/Brave/Edge/Firefox native messaging
 * host manifest paths where `app.astranavi.dom_bridge` is registered (`browser-bridge/install-host.mjs`).
 */
export function nativeBrowserDomManifestPaths(options: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  configHome?: string;
  localAppData?: string;
} = {}): string[] {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  if (platform === "win32") {
    const localAppData =
      options.localAppData ?? process.env["LOCALAPPDATA"] ?? join(home, "AppData", "Local");
    const manifestDir = join(localAppData, "AstraNavi", "BrowserBridge");
    return [
      join(manifestDir, `${NATIVE_HOST_NAME}.chrome.json`),
      join(manifestDir, `${NATIVE_HOST_NAME}.firefox.json`),
    ];
  }
  if (platform === "darwin") {
    const lib = join(home, "Library", "Application Support");
    return [
      join(lib, "Google", "Chrome", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
      join(lib, "Chromium", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
      join(lib, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
      join(lib, "Microsoft Edge", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
      join(lib, "Mozilla", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
    ];
  }
  const configHome = options.configHome ?? process.env["XDG_CONFIG_HOME"] ?? join(home, ".config");
  return [
    join(configHome, "google-chrome", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
    join(configHome, "chromium", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
    join(configHome, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
    join(configHome, "microsoft-edge", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
    join(home, ".mozilla", "native-messaging-hosts", `${NATIVE_HOST_NAME}.json`),
  ];
}

/**
 * Detects whether the `app.astranavi.dom_bridge` native messaging host is registered on disk
 * (or its runtime socket already exists) without ever throwing when uninstalled.
 */
export function detectNativeBrowserDomHost(options: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  configHome?: string;
  localAppData?: string;
  socketPath?: string;
} = {}): { registered: boolean; manifestPaths: string[]; socketPresent: boolean } {
  const platform = options.platform ?? process.platform;
  const candidates = nativeBrowserDomManifestPaths(options);
  const found: string[] = [];
  for (const path of candidates) {
    try {
      if (existsSync(path)) found.push(path);
    } catch {
      // ignore permission/probe errors
    }
  }
  let socketPresent = false;
  if (platform !== "win32") {
    const sock = options.socketPath ?? defaultDomBridgeSocketPath(platform);
    try {
      socketPresent = existsSync(sock);
    } catch {
      socketPresent = false;
    }
  }
  return {
    registered: found.length > 0 || socketPresent,
    manifestPaths: found,
    socketPresent,
  };
}

/**
 * Where the browser's native-messaging host listens: a socket, never under the data folder.
 * It is `$XDG_RUNTIME_DIR/astra-navi/dom-bridge.sock` where the session has a runtime folder
 * (Linux), else in the user's cache folder (`~/Library/Caches/astra-navi` on macOS,
 * `$XDG_CACHE_HOME/astra-navi` or `~/.cache/astra-navi` elsewhere); a named pipe on Windows.
 * `browser-bridge/native-host.mjs` works out the same path: keep the two alike.
 */
export function defaultDomBridgeSocketPath(platform = process.platform): string {
  const override = process.env["ASTRA_NAVI_DOM_SOCKET"];
  if (override) return override;
  if (platform === "win32") return "\\\\.\\pipe\\astra-navi-dom-bridge";
  const runtime = process.env["XDG_RUNTIME_DIR"];
  if (runtime && isAbsolute(runtime)) return join(runtime, "astra-navi", "dom-bridge.sock");
  if (platform === "darwin") {
    return join(homedir(), "Library", "Caches", "astra-navi", "dom-bridge.sock");
  }
  const cache = process.env["XDG_CACHE_HOME"];
  const base = cache && isAbsolute(cache) ? cache : join(homedir(), ".cache");
  return join(base, "astra-navi", "dom-bridge.sock");
}

/**
 * Connects over local Native Messaging IPC socket/pipe (`native-host.mjs`) to request
 * read-only page state (`O-1a`) or explicit opt-in interactive actions (`O-1b`: `click`,
 * `fill`, `navigate`) from the browser extension.
 *
 * Security invariants (`O-1b`):
 * - Interactive browser writes remain strictly default-OFF unless explicitly opted in via
 *   `interactiveBrowserActionsEnabled: true` (or `allowInteractiveActions: true`).
 * - Every write/navigation enforces `ExclusionPolicy`, exact origin allowlist, `operateRules`
 *   hard blocks (password/sign-in inputs, banking/financial origins, incognito/private tabs),
 *   and `ToolSequenceGuard` `exfil_egress` classification BEFORE execution.
 * - Every returned DOM context is tagged with `outsideText` provenance (`outside_tainted`).
 */
export class NativeBrowserDomClient {
  private readonly isInteractiveEnabled: () => boolean;
  private readonly allowlist: () => readonly string[];
  private readonly socketPath: () => string;
  private readonly timeoutMs: number;
  private readonly exclusionPolicy: ExclusionPolicy | undefined;
  private readonly sequenceGuard: ToolSequenceGuard | undefined;
  private readonly sequenceSession: string | undefined;
  private readonly onOutsideText: ((event: BrowserOutsideTextEvent) => void) | undefined;
  private readonly confirmStepUp:
    | ((req: BrowserStepUpRequest) => Promise<boolean> | boolean)
    | undefined;
  private readonly userAddress: string | undefined;
  private readonly transport:
    | ((req: NativeBrowserBridgeRequest) => Promise<NativeBrowserBridgeResponse>)
    | undefined;
  private readonly bridge: BrowserDomBridge;
  readonly webMcp: WebMcpPolicyBridge;

  constructor(options: {
    allowlist: () => readonly string[];
    socketPath?: () => string;
    timeoutMs?: number;
    exclusionPolicy?: ExclusionPolicy;
    /** Separate explicit default-OFF opt-in for O-1b `click`/`fill`/`navigate` writes (static or dynamic getter). */
    interactiveBrowserActionsEnabled?: boolean | (() => boolean);
    /** Legacy alias for `interactiveBrowserActionsEnabled` (still strictly default-OFF). */
    allowInteractiveActions?: boolean | (() => boolean);
    /** OWASP MCP10 sequence guard classifying interactive browser writes as `exfil_egress`. */
    sequenceGuard?: ToolSequenceGuard;
    sequenceSession?: string;
    /** Provenance hook invoked whenever DOM text/context is returned from the browser. */
    onOutsideText?: (event: BrowserOutsideTextEvent) => void;
    /** Step-up confirmation hook invoked when `ToolSequenceGuard` flags a toxic read->egress pair. */
    confirmStepUp?: (req: BrowserStepUpRequest) => Promise<boolean> | boolean;
    userAddress?: string;
    /** Optional transport override for deterministic offline tests or background-tab adapters. */
    transport?: (req: NativeBrowserBridgeRequest) => Promise<NativeBrowserBridgeResponse>;
  }) {
    const rawOpt =
      options.interactiveBrowserActionsEnabled !== undefined
        ? options.interactiveBrowserActionsEnabled
        : options.allowInteractiveActions;
    this.isInteractiveEnabled =
      typeof rawOpt === "function" ? () => rawOpt() === true : () => rawOpt === true;
    this.allowlist = options.allowlist;
    this.socketPath = options.socketPath ?? (() => defaultDomBridgeSocketPath());
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.exclusionPolicy = options.exclusionPolicy;
    this.sequenceGuard = options.sequenceGuard;
    this.sequenceSession = options.sequenceSession;
    this.onOutsideText = options.onOutsideText;
    this.confirmStepUp = options.confirmStepUp;
    this.userAddress = options.userAddress;
    this.transport = options.transport;
    this.bridge = new BrowserDomBridge({
      allowlist: this.allowlist,
      queryExtension: async (url) => {
        const res = await this.sendNativeRequest({
          id: randomUUID(),
          action: "read-page",
          url,
        });
        return (res.data as BrowserDomState | null | undefined) ?? null;
      },
      ...(options.exclusionPolicy ? { exclusionPolicy: options.exclusionPolicy } : {}),
      ...(options.onOutsideText ? { onOutsideText: options.onOutsideText } : {}),
    });
    this.webMcp = new WebMcpPolicyBridge({
      allowedOrigins: this.allowlist,
      ...(options.exclusionPolicy ? { exclusionPolicy: options.exclusionPolicy } : {}),
      ...(options.sequenceGuard ? { sequenceGuard: options.sequenceGuard } : {}),
    });
  }

  /** Dynamic O-1b opt-in status (`false` by default). */
  get interactiveBrowserActionsEnabled(): boolean {
    return this.isInteractiveEnabled();
  }

  /** Legacy alias for `interactiveBrowserActionsEnabled`. */
  get interactiveActionsEnabled(): boolean {
    return this.isInteractiveEnabled();
  }

  /**
   * Fail-closed guard keeping interactive browser `click`/`fill`/`navigate` strictly default-OFF
   * until the user explicitly opts in (`interactiveBrowserActionsEnabled === true`, `O-1b`).
   */
  assertInteractiveActionAllowed(action: InteractiveBrowserAction): void {
    if (!this.interactiveBrowserActionsEnabled) {
      throw new Error(
        `Interactive browser DOM action "${action}" is disabled by default (O-1b opt-in required: interactiveBrowserActionsEnabled must be true).`,
      );
    }
  }

  private sendNativeRequestRaw(
    req: NativeBrowserBridgeRequest,
  ): Promise<NativeBrowserBridgeResponse> {
    if (this.transport) return this.transport(req);
    const primary = this.socketPath();
    const candidates = [primary];
    if (process.platform !== "win32") {
      try {
        const dir = dirname(primary);
        const prefix = `${basename(primary, ".sock")}.`;
        const siblings = readdirSync(dir)
          .filter((f) => f.startsWith(prefix) && f.endsWith(".sock"))
          .map((f) => ({ p: join(dir, f), m: statSync(join(dir, f)).mtimeMs }))
          .sort((a, b) => b.m - a.m)
          .map((e) => e.p);
        candidates.push(...siblings);
      } catch {
        // missing dir or unreadable siblings: try primary only
      }
    }
    const tryOne = (targetSocket: string): Promise<NativeBrowserBridgeResponse> =>
      new Promise((resolve, reject) => {
        const socket = connect(targetSocket);
        let recv = Buffer.alloc(0);
        let settled = false;
        const finish = (err: Error | null, value: NativeBrowserBridgeResponse | null): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          if (err) reject(err);
          else resolve(value ?? { ok: false, error: "Empty browser bridge response." });
        };
        const timer = setTimeout(
          () => finish(new Error(`Browser DOM bridge timed out waiting for ${NATIVE_HOST_NAME}.`), null),
          this.timeoutMs,
        );
        socket.on("connect", () => { socket.write(encodeNativeMessage(req)); });
        socket.on("data", (chunk: Buffer) => {
          recv = Buffer.concat([recv, chunk]);
          const decoded = decodeNativeMessages(recv);
          recv = Buffer.from(decoded.rest);
          for (const msg of decoded.messages) {
            if (typeof msg !== "object" || msg === null) continue;
            const record = msg as Record<string, unknown>;
            if (record["id"] !== req.id) continue;
            if (record["ok"] !== true) {
              finish(null, {
                ok: false,
                error: String(record["error"] ?? "Browser DOM bridge failed."),
                ...(typeof record["errorCode"] === "string" ? { errorCode: record["errorCode"] } : {}),
              });
              return;
            }
            const data = record["data"] as BrowserDomState | Record<string, unknown> | undefined;
            const detail = typeof record["detail"] === "string" ? record["detail"] : undefined;
            finish(null, { ok: true, data: data ?? null, ...(detail ? { detail } : {}) });
            return;
          }
        });
        socket.on("error", (err) => finish(err, null));
        socket.on("end", () => finish(new Error("Browser DOM bridge disconnected before replying."), null));
      });
    return (async () => {
      let lastErr: unknown;
      for (const candidate of candidates) {
        try {
          return await tryOne(candidate);
        } catch (err) {
          lastErr = err;
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code !== "ENOENT" && code !== "ECONNREFUSED") throw err;
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error("Browser DOM bridge unavailable.");
    })();
  }

  private async sendNativeRequest(
    req: NativeBrowserBridgeRequest,
  ): Promise<NativeBrowserBridgeResponse> {
    const res = await this.sendNativeRequestRaw(req);
    if (!res.ok) {
      throw new Error(res.error ?? "Browser DOM bridge failed.");
    }
    return res;
  }

  /**
   * Discovers `navigator.modelContext` (`WebMCP`) tools on the active allowlisted tab via the
   * native-messaging extension bridge and registers them linearly in `WebMcpPolicyBridge`.
   */
  async discoverWebMcpTools(url: string): Promise<WebMcpRegisterPageToolsResult> {
    const expectedOrigin = new URL(url).origin;
    const res = await this.sendNativeRequestRaw({
      id: randomUUID(),
      action: "webmcp-discover",
      url,
      frameId: 0,
      expectedOrigin,
    });
    if (!res.ok || !res.data || typeof res.data !== "object") {
      return {
        ok: false,
        registeredTools: [],
        rejectedTools: [],
        schemaLevelTurnTaint: false,
        errorCode:
          res.errorCode === "CROSS_ORIGIN_IFRAME"
            ? "WEBMCP_CROSS_ORIGIN_IFRAME"
            : "WEBMCP_ORIGIN_MISMATCH",
        reason: res.error ?? "WebMCP discovery failed.",
      };
    }
    const payload = res.data as Record<string, unknown>;
    const binding: WebMcpSessionBinding = {
      tabId: typeof payload["tabId"] === "number" ? payload["tabId"] : -1,
      frameId: typeof payload["frameId"] === "number" ? payload["frameId"] : 0,
      exactOrigin:
        typeof payload["exactOrigin"] === "string" ? payload["exactOrigin"] : expectedOrigin,
      documentSessionNonce:
        typeof payload["documentSessionNonce"] === "string"
          ? payload["documentSessionNonce"]
          : "",
      url: typeof payload["url"] === "string" ? payload["url"] : url,
      ...(typeof payload["apiSurface"] === "string"
        ? {
            apiSurface: payload["apiSurface"] as WebMcpSessionBinding["apiSurface"],
          }
        : {}),
      incognito: false,
    };
    const tools = Array.isArray(payload["tools"])
      ? (payload["tools"] as RawWebMcpToolDescriptor[])
      : [];
    return this.webMcp.registerPageTools(binding, tools);
  }

  /**
   * Invokes a registered WebMCP tool through `WebMcpPolicyBridge` -> `native-host.mjs` ->
   * `background.js` -> `content.js`, enforcing origin/nonce binding, kill-switch auto-disable,
   * MCP10, AgentSpec, and mandatory `untrusted_external` IFC labeling.
   */
  async invokeWebMcpTool(
    options: Omit<WebMcpInvocationRequest, "executePageTool">,
  ): Promise<WebMcpInvocationResult> {
    return this.webMcp.invokePageTool({
      ...options,
      executePageTool: async ({ toolName, args, binding }) => {
        const res = await this.sendNativeRequestRaw({
          id: randomUUID(),
          action: "webmcp-invoke",
          tabId: binding.tabId,
          frameId: binding.frameId,
          expectedOrigin: binding.exactOrigin,
          documentSessionNonce: binding.documentSessionNonce,
          toolName,
          arguments: args,
        });
        if (!res.ok) {
          return {
            ok: false,
            ...(res.errorCode ? { errorCode: res.errorCode } : {}),
            error: res.error ?? "Native WebMCP bridge execution failed.",
          };
        }
        const data =
          res.data && typeof res.data === "object"
            ? (res.data as Record<string, unknown>)
            : {};
        return { ok: true, result: data["result"] ?? data };
      },
    });
  }

  async ping(): Promise<boolean> {
    try {
      await this.sendNativeRequest({ id: randomUUID(), action: "ping" });
      return true;
    } catch {
      return false;
    }
  }

  async readPage(url: string): Promise<BrowserDomState | null> {
    return this.bridge.readPage(url);
  }

  /**
   * Read-only DOM extraction returning explicit enumerable `outsideText` provenance tags.
   */
  async readPageWithProvenance(url: string): Promise<{
    page: TaggedBrowserDomState | null;
    readonly outsideText: true;
    readonly outsideTextTainted: true;
    readonly provenanceClass: "outside_tainted";
  }> {
    const page = await this.readPage(url);
    return {
      page: page ? tagBrowserDomState(page) : null,
      outsideText: true,
      outsideTextTainted: true,
      provenanceClass: "outside_tainted",
    };
  }

  private async executeInteractiveAction(
    action: InteractiveBrowserAction,
    request: BrowserInteractiveActionBase & {
      targetUrl?: string;
      selector?: string;
      text?: string;
      inputType?: string;
      inputName?: string;
      inputId?: string;
      autocomplete?: string;
      ariaLabel?: string;
      placeholder?: string;
    },
  ): Promise<BrowserInteractiveActionResult> {
    // 1. Separate explicit default-OFF opt-in check
    this.assertInteractiveActionAllowed(action);

    const currentUrl = request.url.trim();
    const destinationUrl =
      action === "navigate" ? (request.targetUrl?.trim() || currentUrl) : currentUrl;

    // 2. ExclusionPolicy check on source URL, destination URL, and title BEFORE anything runs
    if (
      this.exclusionPolicy?.isExcluded({
        url: currentUrl,
        ...(request.title ? { title: request.title } : {}),
      })
    ) {
      throw new Error(`Browser DOM ${action} refused excluded URL or title: ${currentUrl}`);
    }
    if (
      destinationUrl !== currentUrl &&
      this.exclusionPolicy?.isExcluded({ url: destinationUrl })
    ) {
      throw new Error(`Browser DOM ${action} refused excluded destination URL: ${destinationUrl}`);
    }

    // 3. Hard-block rules from operateRules (incognito, banking/financial, password/sign-in, scheme, MAX_TYPED_CHARS)
    const refusal = forbiddenBrowserAction(
      {
        action,
        url: currentUrl,
        ...(action === "navigate" ? { targetUrl: destinationUrl } : {}),
        ...(request.title !== undefined ? { title: request.title } : {}),
        ...(request.incognito !== undefined ? { incognito: request.incognito } : {}),
        ...(request.selector !== undefined ? { selector: request.selector } : {}),
        ...(request.inputType !== undefined ? { inputType: request.inputType } : {}),
        ...(request.inputName !== undefined ? { inputName: request.inputName } : {}),
        ...(request.inputId !== undefined ? { inputId: request.inputId } : {}),
        ...(request.autocomplete !== undefined ? { autocomplete: request.autocomplete } : {}),
        ...(request.ariaLabel !== undefined ? { ariaLabel: request.ariaLabel } : {}),
        ...(request.placeholder !== undefined ? { placeholder: request.placeholder } : {}),
        ...(request.text !== undefined ? { text: request.text } : {}),
        ...(request.readOutsideText !== undefined ? { readOutsideText: request.readOutsideText } : {}),
      },
      this.userAddress,
    );
    if (refusal) {
      throw new Error(refusal);
    }

    // 4. Exact origin allowlist enforcement on both source and destination URLs
    const allowed = this.allowlist();
    if (!isBrowserOriginAllowed(currentUrl, allowed)) {
      throw new Error(`Browser DOM ${action} refused unlisted or restricted origin: ${currentUrl}`);
    }
    if (destinationUrl !== currentUrl && !isBrowserOriginAllowed(destinationUrl, allowed)) {
      throw new Error(
        `Browser DOM ${action} refused unlisted or restricted destination origin: ${destinationUrl}`,
      );
    }

    if ((action === "click" || action === "fill") && !request.selector?.trim()) {
      throw new Error(`Browser DOM ${action} requires a non-empty element selector.`);
    }

    // 5. OWASP MCP10 ToolSequenceGuard `exfil_egress` classification BEFORE executing write/navigation
    const guard = request.sequenceGuard ?? this.sequenceGuard;
    const guardOrigin = new URL(destinationUrl).origin;
    const sequenceClassification = {
      role: "exfil_egress" as const,
      sensitive: action === "fill" || request.sensitive === true,
      target: destinationUrl,
      what: `browser ${action} on ${guardOrigin}`,
    };
    const sequenceToolName = `browser_dom:${action}`;
    const sequenceSession = request.sequenceSession ?? this.sequenceSession;
    const sequenceInput = {
      action,
      url: destinationUrl,
      ...(request.selector ? { selector: request.selector } : {}),
    };

    if (guard) {
      const evaluation = guard.evaluate(sequenceToolName, sequenceInput, {
        classified: sequenceClassification,
        ...(sequenceSession !== undefined ? { session: sequenceSession } : {}),
      });
      if (evaluation.blocked) {
        throw new Error(
          evaluation.reason ??
            `Blocked interactive browser ${action} on ${guardOrigin} by ToolSequenceGuard [MCP10].`,
        );
      }
      if (evaluation.stepUpRequired) {
        const confirmFn = request.confirmStepUp ?? this.confirmStepUp;
        const confirmed = confirmFn
          ? await confirmFn({
              action,
              url: destinationUrl,
              reason:
                evaluation.reason ??
                `Step-up confirmation required before browser ${action} on ${guardOrigin} [MCP10].`,
              severity: evaluation.severity,
              ...(evaluation.pair ? { pair: evaluation.pair } : {}),
            })
          : false;
        if (!confirmed) {
          throw new Error(
            evaluation.reason ??
              `Step-up confirmation declined or missing for browser ${action} on ${guardOrigin} [MCP10].`,
          );
        }
      }
      guard.record(sequenceToolName, sequenceInput, {
        classified: sequenceClassification,
        ...(sequenceSession !== undefined ? { session: sequenceSession } : {}),
      });
    }

    // 6. Execute over local native messaging host (or injected transport)
    const response = await this.sendNativeRequest({
      id: randomUUID(),
      action,
      url: currentUrl,
      ...(action === "navigate" ? { targetUrl: destinationUrl } : {}),
      ...(request.selector ? { selector: request.selector.trim() } : {}),
      ...(action === "fill" ? { text: request.text ?? "" } : {}),
      ...(request.backgroundTab === true ? { backgroundTab: true, active: false } : {}),
    });

    // 7. Post-action validation on returned DOM context (blocks redirects into incognito/banking/excluded origins)
    const rawPage = (response.data as BrowserDomState | null | undefined) ?? null;
    if (rawPage) {
      const returnedUrl = rawPage.url || destinationUrl;
      if (rawPage.incognito === true) {
        throw new Error("Private browsing tabs are excluded from interactive browser actions.");
      }
      if (
        this.exclusionPolicy?.isExcluded({
          url: returnedUrl,
          title: rawPage.title,
        })
      ) {
        throw new Error("Browser DOM action landed on an excluded page title or URL.");
      }
      if (!isBrowserOriginAllowed(returnedUrl, allowed)) {
        throw new Error(
          `Browser DOM action redirected to an unlisted or restricted origin: ${returnedUrl}`,
        );
      }
      const postRefusal = forbiddenBrowserAction(
        {
          action,
          url: returnedUrl,
          title: rawPage.title,
          incognito: rawPage.incognito,
        },
        this.userAddress,
      );
      if (postRefusal) {
        throw new Error(postRefusal);
      }
    }

    const finalUrl = rawPage?.url || destinationUrl;
    const taggedPage = rawPage ? tagBrowserDomState(rawPage) : null;
    this.onOutsideText?.({
      url: finalUrl,
      title: rawPage?.title ?? request.title ?? "",
      action,
    });

    return {
      ok: true,
      action,
      url: finalUrl,
      sequenceGuardRole: "exfil_egress",
      outsideText: true,
      outsideTextTainted: true,
      provenanceClass: "outside_tainted",
      backgroundTab: request.backgroundTab === true,
      page: taggedPage,
      ...(response.detail ? { detail: response.detail } : {}),
    };
  }

  /** Opt-in (`O-1b`) interactive browser element click with full policy, MCP10, and outsideText tagging. */
  async click(request: BrowserClickRequest): Promise<BrowserInteractiveActionResult> {
    return this.executeInteractiveAction("click", request);
  }

  /** Opt-in (`O-1b`) interactive browser field fill with password/sign-in hard-blocks and MCP10 gating. */
  async fill(request: BrowserFillRequest): Promise<BrowserInteractiveActionResult> {
    return this.executeInteractiveAction("fill", request);
  }

  /** Opt-in (`O-1b`) interactive browser tab navigation with allowlist, banking, and MCP10 gating. */
  async navigate(request: BrowserNavigateRequest): Promise<BrowserInteractiveActionResult> {
    return this.executeInteractiveAction("navigate", request);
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
  /**
   * Optional dynamic map of lowercase app aliases (e.g. `"explorer.exe"`, `"file explorer"`,
   * `"systemsettings.exe"`, `"windows settings"`) to approved & connected MCP server IDs
   * (such as Windows ODR built-in connectors) so Tier 2 structured MCP routes short-circuit
   * before GUI scraping.
   */
  appAliases?: () => Readonly<Record<string, string>>;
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

    const aliases = this.options?.appAliases?.() ?? {};
    const aliasedServerId = aliases[bare]?.trim().toLowerCase() ?? null;

    const tokens = new Set(bare.split(/[\s./:_-]+/).filter((token) => token.length >= 3));
    const candidates = aliasedServerId
      ? tools.filter((entry) => entry.serverId.toLowerCase() === aliasedServerId)
      : tools.filter((entry) => {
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
  kwinTopology?: () => Promise<string | null>;
}

export interface LiveSemanticBridgeAvailability {
  browserDom: {
    available: boolean;
    installed: boolean;
    readOnly: boolean;
    interactiveActionsEnabled: boolean;
    interactiveBrowserActionsEnabled: boolean;
    manifestPaths: string[];
    reason?: string;
  };
  pipeWire: {
    available: boolean;
    readOnly: true;
    reason?: string;
  };
  kwinTopology: {
    available: boolean;
    readOnly: true;
    reason?: string;
  };
  editorLsp: {
    available: boolean;
    backedByIdeBridge: boolean;
  };
  mcpBridge: {
    available: boolean;
  };
}

export interface LiveSemanticBridgeStackOptions {
  platform?: NodeJS.Platform;
  ideBridge?: IdeBridgeDiagnosticsSource | null;
  exclusionPolicy?: ExclusionPolicy;
  browserAllowlist?: () => readonly string[];
  domSocketPath?: () => string;
  domTimeoutMs?: number;
  /** Optional override for deterministic offline tests instead of probing host manifest dirs. */
  nativeHostRegistered?: boolean;
  homeDir?: string;
  configHome?: string;
  localAppData?: string;
  /** Optional desktop environment map override (defaults to `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Optional runner override for `PipeWireAudioBridge`. */
  pipeWireRunner?: (program: string, args: readonly string[]) => Promise<string>;
  /** Optional KWin topology reader override (for tests or custom KDE sessions). */
  kwinTopologyReader?: () => Promise<string | null>;
  /** Optional KWin D-Bus command runner override for testing. */
  kwinExecRunner?: (program: string, args: readonly string[]) => Promise<string>;
  mcpHub?: McpHub;
  mcpBridgeOptions?: McpSemanticBridgeOptions;
  /**
   * Separate explicit default-OFF opt-in for O-1b interactive browser `click`/`fill`/`navigate`.
   * Accepts a boolean or live getter so runtime Settings toggles apply without restarting.
   */
  interactiveBrowserActionsEnabled?: boolean | (() => boolean);
  /** Legacy alias for `interactiveBrowserActionsEnabled` (strictly default-OFF). */
  allowInteractiveBrowserActions?: boolean | (() => boolean);
  /** OWASP MCP10 sequence guard applied to opt-in interactive browser writes (`O-1b`). */
  sequenceGuard?: ToolSequenceGuard;
  sequenceSession?: string;
  /** Provenance latch invoked whenever Browser DOM returns outside page text. */
  onBrowserOutsideText?: (event: BrowserOutsideTextEvent) => void;
  /** Step-up confirmation hook when MCP10 flags a toxic read -> browser write sequence. */
  confirmBrowserStepUp?: (req: BrowserStepUpRequest) => Promise<boolean> | boolean;
  userAddress?: string;
}

export interface LiveSemanticBridgeStack extends SemanticBridgeBundle {
  readonly platform: NodeJS.Platform;
  readonly interactiveBrowserActionsEnabled: boolean;
  readonly availability: LiveSemanticBridgeAvailability;
  readonly coact: CoActHybridRouter;
  dispose(): void;
}

function isKdePlasmaSession(env: Readonly<Record<string, string | undefined>>): boolean {
  const desktop = `${env["XDG_CURRENT_DESKTOP"] ?? ""} ${env["DESKTOP_SESSION"] ?? ""}`.toLowerCase();
  return desktop.includes("kde") || desktop.includes("plasma") || env["KDE_FULL_SESSION"] === "true";
}

/**
 * Builds a live read-only KWin virtual-desktop and activity topology reader using standard
 * D-Bus CLI queries (`qdbus6`/`qdbus`) with zero KWin JS journal output. Returns `null`
 * gracefully whenever KWin or D-Bus utilities are unavailable.
 */
export function createLiveKWinTopologyReader(options: {
  run?: (program: string, args: readonly string[]) => Promise<string>;
} = {}): () => Promise<string | null> {
  const exec =
    options.run ??
    (async (program, args) => {
      const res = await execFileAsync(program, args, {
        timeout: 2_500,
        encoding: "utf8",
        maxBuffer: 256 * 1024,
      });
      return res.stdout;
    });

  const queryQdbus = async (args: readonly string[]): Promise<string | null> => {
    for (const bin of ["qdbus6", "qdbus"]) {
      try {
        const out = (await exec(bin, args)).trim();
        if (out) return out;
      } catch {
        // try next binary
      }
    }
    return null;
  };

  return async (): Promise<string | null> => {
    const currentRaw = await queryQdbus(["org.kde.KWin", "/KWin", "org.kde.KWin.currentDesktop"]);
    if (!currentRaw) return null;
    const currentDesktop = Number.parseInt(currentRaw.trim(), 10);
    if (!Number.isInteger(currentDesktop) || currentDesktop < 1) return null;

    const countRaw =
      (await queryQdbus([
        "org.kde.KWin",
        "/VirtualDesktopManager",
        "org.kde.KWin.VirtualDesktopManager.count",
      ])) ?? String(currentDesktop);
    const parsedCount = Number.parseInt(countRaw.trim(), 10);
    const desktopCount =
      Number.isInteger(parsedCount) && parsedCount >= 1 ? parsedCount : currentDesktop;

    const activeActivity =
      (await queryQdbus([
        "org.kde.ActivityManager",
        "/ActivityManager/Activities",
        "org.kde.ActivityManager.Activities.CurrentActivity",
      ])) ?? "";
    const activitiesRaw =
      (await queryQdbus([
        "org.kde.ActivityManager",
        "/ActivityManager/Activities",
        "org.kde.ActivityManager.Activities.ListActivities",
      ])) ?? "";
    const activities = activitiesRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const payload: KWinTopology = {
      desktopCount,
      currentDesktop,
      activeActivity: activeActivity.trim(),
      activities,
    };
    return JSON.stringify(payload);
  };
}

/**
 * Phase 1 `O-1a` factory: instantiates & connects the live read-only `SemanticBridge` stack
 * (`NativeBrowserDomClient`, `PipeWireAudioBridge`, `kwinTopology`, `EditorLspBridge`, and
 * optional `McpSemanticBridge`).
 *
 * - Gracefully detects registered `app.astranavi.dom_bridge` without throwing when uninstalled.
 * - Keeps `PipeWireAudioBridge` strictly read-only for audio/mic stream discovery on Linux.
 * - Backs `EditorLspBridge` with `IdeBridgeServer` + `ExclusionPolicy` filtering.
 * - Keeps interactive browser `click`/`fill`/`navigate` strictly default-OFF (deferred to P2 `O-1b`).
 */
export function createLiveSemanticBridgeStack(
  options: LiveSemanticBridgeStackOptions = {},
): LiveSemanticBridgeStack {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const rawInteractiveOpt =
    options.interactiveBrowserActionsEnabled !== undefined
      ? options.interactiveBrowserActionsEnabled
      : options.allowInteractiveBrowserActions;
  const isInteractiveBrowserActionsEnabled =
    typeof rawInteractiveOpt === "function"
      ? () => rawInteractiveOpt() === true
      : () => rawInteractiveOpt === true;
  const resolver = new SemanticResolver();
  const coact = new CoActHybridRouter();

  const domProbe =
    options.nativeHostRegistered !== undefined
      ? {
          registered: options.nativeHostRegistered,
          manifestPaths: options.nativeHostRegistered ? [`<injected>/${NATIVE_HOST_NAME}.json`] : [],
          socketPresent: options.nativeHostRegistered,
        }
      : detectNativeBrowserDomHost({
          platform,
          homeDir: options.homeDir,
          configHome: options.configHome,
          localAppData: options.localAppData,
          socketPath: options.domSocketPath?.(),
        });

  const browserDom = domProbe.registered
    ? new NativeBrowserDomClient({
        allowlist: options.browserAllowlist ?? (() => []),
        socketPath: options.domSocketPath ?? (() => defaultDomBridgeSocketPath(platform)),
        timeoutMs: options.domTimeoutMs ?? 5_000,
        exclusionPolicy: options.exclusionPolicy,
        interactiveBrowserActionsEnabled: isInteractiveBrowserActionsEnabled,
        ...(options.sequenceGuard ? { sequenceGuard: options.sequenceGuard } : {}),
        ...(options.sequenceSession !== undefined
          ? { sequenceSession: options.sequenceSession }
          : {}),
        ...(options.onBrowserOutsideText ? { onOutsideText: options.onBrowserOutsideText } : {}),
        ...(options.confirmBrowserStepUp ? { confirmStepUp: options.confirmBrowserStepUp } : {}),
        ...(options.userAddress !== undefined ? { userAddress: options.userAddress } : {}),
      })
    : undefined;

  const pipeWireEnabled = platform === "linux" || options.pipeWireRunner !== undefined;
  const pipeWire = pipeWireEnabled
    ? new PipeWireAudioBridge(options.pipeWireRunner, { readOnly: true })
    : undefined;

  const kwinEnabled =
    options.kwinTopologyReader !== undefined ||
    options.kwinExecRunner !== undefined ||
    (platform === "linux" && isKdePlasmaSession(env));
  const kwinTopology = kwinEnabled
    ? (options.kwinTopologyReader ??
      createLiveKWinTopologyReader(
        options.kwinExecRunner ? { run: options.kwinExecRunner } : undefined,
      ))
    : undefined;

  const editorLsp = new EditorLspBridge({
    ...(options.ideBridge ? { ideBridge: options.ideBridge } : {}),
    ...(options.exclusionPolicy ? { exclusionPolicy: options.exclusionPolicy } : {}),
  });

  const mcpBridge = options.mcpHub
    ? new McpSemanticBridge(options.mcpHub, options.mcpBridgeOptions)
    : undefined;

  const availability: LiveSemanticBridgeAvailability = {
    browserDom: {
      available: browserDom !== undefined,
      installed: domProbe.registered,
      get readOnly(): boolean {
        return !isInteractiveBrowserActionsEnabled();
      },
      get interactiveActionsEnabled(): boolean {
        return isInteractiveBrowserActionsEnabled();
      },
      get interactiveBrowserActionsEnabled(): boolean {
        return isInteractiveBrowserActionsEnabled();
      },
      manifestPaths: domProbe.manifestPaths,
      ...(!domProbe.registered
        ? { reason: `Native messaging host ${NATIVE_HOST_NAME} is not registered.` }
        : {}),
    },
    pipeWire: {
      available: pipeWire !== undefined,
      readOnly: true,
      ...(!pipeWire ? { reason: `PipeWire bridge is Linux-only (current platform: ${platform}).` } : {}),
    },
    kwinTopology: {
      available: kwinTopology !== undefined,
      readOnly: true,
      ...(!kwinTopology
        ? { reason: "KWin topology bridge is active only on Linux KDE Plasma sessions." }
        : {}),
    },
    editorLsp: {
      available: true,
      backedByIdeBridge: Boolean(options.ideBridge),
    },
    mcpBridge: {
      available: mcpBridge !== undefined,
    },
  };

  return {
    platform,
    resolver,
    ...(pipeWire ? { pipeWire } : {}),
    editorLsp,
    ...(browserDom ? { browserDom } : {}),
    ...(kwinTopology ? { kwinTopology } : {}),
    ...(mcpBridge ? { mcpBridge } : {}),
    get interactiveBrowserActionsEnabled(): boolean {
      return isInteractiveBrowserActionsEnabled();
    },
    availability,
    coact,
    dispose: () => {
      editorLsp.dispose();
    },
  };
}
