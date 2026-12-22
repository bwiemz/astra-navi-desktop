import {
  MCP_ELICITATION_METHOD,
  McpElicitationController,
  type McpElicitationHandleContext,
  type McpElicitationOutcome,
} from "../mcpElicitation.ts";
import { type McpLockfileToolInput } from "../mcpLockfile.ts";
import {
  MAX_CALL_CONTENT_ITEMS,
  MAX_INPUT_SCHEMA_BYTES,
  MAX_OUTPUT_CHARS,
  MAX_TOOL_DESCRIPTION_CHARS,
  MAX_TOOLS_PER_SERVER,
  MCP_PROTOCOL_VERSION,
  SAFE_TOOL_NAME_RE,
} from "./constants.ts";
import { HttpMcpTransportImpl } from "./httpTransport.ts";
import { validateMcpStdioLauncher } from "./launcherAndOAuth.ts";
import {
  sanitizeInputSchema,
  sanitizeMcpMetadataText,
  sanitizeUntrustedOutput,
} from "./sanitization.ts";
import {
  McpServerConfigSchema,
  type McpServerConfig,
  type McpServerConfigInput,
} from "./schemasAndPolicy.ts";
import { StdioMcpTransportImpl } from "./stdioTransport.ts";
import type {
  McpCallResult,
  McpInitializeResult,
  McpRequestOptions,
  McpResourceDescriptor,
  McpToolAnnotations,
  McpToolDescriptor,
  McpTransport,
  RejectedServerRequest,
} from "./types.ts";

export class McpClientImpl {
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
        ? new StdioMcpTransportImpl(this.config)
        : new HttpMcpTransportImpl(this.config));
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
