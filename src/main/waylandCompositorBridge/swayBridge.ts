import { createConnection, type Socket } from "node:net";
import { posix } from "node:path";
import type { PerchDisplay, PerchRect } from "../../shared/windowPerching.ts";
import type { InputRect } from "../linuxInputRegion.ts";
import {
  buildSwayLayerCommand,
  buildSwayMoveCommand,
  computeDesktopSizeFromDisplays,
  DEFAULT_IPC_TIMEOUT_MS,
  DEFAULT_OWN_APPS,
  DEFAULT_RECONNECT_INITIAL_MS,
  DEFAULT_RECONNECT_MAX_ATTEMPTS,
  DEFAULT_RECONNECT_MAX_MS,
  finiteNumber,
  isCompanionMatch,
  isOwnAppWindow,
  normalizeSwayConId,
  redactCompositorWindowTitle,
  validateBoundedCoordinate,
} from "./common.ts";
import type {
  I3IpcFrame,
  SwayWlrootsPerchBridgeOptions,
  WaylandActiveWindow,
  WaylandCompositorEvent,
  WaylandCompositorPerchBridge,
  WaylandDegradationMode,
  WlrLayerShellDescriptor,
  WlrLayerShellRole,
} from "./types.ts";

// ---------- Backend 2: Sway / wlroots Binary i3-ipc & wlr-layer-shell ----------

export const I3_IPC_MAGIC = "i3-ipc" as const;
const I3_IPC_MAGIC_BUF = Buffer.from(I3_IPC_MAGIC, "ascii");
export const I3_IPC_HEADER_BYTES = 14 as const;
const MAX_I3_IPC_PAYLOAD_BYTES = 8 * 1024 * 1024;

export const I3_IPC_MSG_TYPE = {
  RUN_COMMAND: 0,
  GET_WORKSPACES: 1,
  SUBSCRIBE: 2,
  GET_OUTPUTS: 3,
  GET_TREE: 4,
  GET_MARKS: 5,
  GET_BAR_CONFIG: 6,
  GET_VERSION: 7,
} as const;

export const I3_IPC_EVENT_TYPE = {
  WORKSPACE: 0x80000000,
  OUTPUT: 0x80000001,
  MODE: 0x80000002,
  WINDOW: 0x80000003,
  SHUTDOWN: 0x80000006,
} as const;

/** Encodes a binary `i3-ipc` wire frame (`"i3-ipc"` + uint32 LE length + uint32 LE type + UTF-8 payload). */
export function encodeI3IpcMessage(type: number, payload = ""): Buffer {
  const payloadBuf = Buffer.from(payload, "utf8");
  const frame = Buffer.allocUnsafe(I3_IPC_HEADER_BYTES + payloadBuf.length);
  I3_IPC_MAGIC_BUF.copy(frame, 0);
  frame.writeUInt32LE(payloadBuf.length >>> 0, 6);
  frame.writeUInt32LE(type >>> 0, 10);
  payloadBuf.copy(frame, I3_IPC_HEADER_BYTES);
  return frame;
}

/** Decodes zero or more complete `i3-ipc` frames from a byte stream buffer, returning unconsumed trailing bytes. */
export function decodeI3IpcFrames(buffer: Buffer): { frames: I3IpcFrame[]; remainder: Buffer } {
  const frames: I3IpcFrame[] = [];
  let offset = 0;

  while (buffer.length - offset >= I3_IPC_HEADER_BYTES) {
    if (!buffer.subarray(offset, offset + 6).equals(I3_IPC_MAGIC_BUF)) {
      throw new Error("Invalid i3-ipc magic header.");
    }
    const payloadLength = buffer.readUInt32LE(offset + 6);
    if (payloadLength > MAX_I3_IPC_PAYLOAD_BYTES) {
      throw new Error("i3-ipc payload length exceeded safety ceiling.");
    }
    const totalLength = I3_IPC_HEADER_BYTES + payloadLength;
    if (buffer.length - offset < totalLength) break;

    const msgType = buffer.readUInt32LE(offset + 10);
    const payload = buffer.toString("utf8", offset + I3_IPC_HEADER_BYTES, offset + totalLength);
    frames.push({ type: msgType, payload });
    offset += totalLength;
  }

  return {
    frames,
    remainder: offset > 0 ? buffer.subarray(offset) : buffer,
  };
}

// ---------- wlr-layer-shell Overlay Anchor Descriptors ----------

/**
 * Builds an input-only `zwlr_layer_shell_v1` overlay descriptor for wlroots compositors
 * (Sway, River, Wayfire, Labwc, Hyprland):
 * - `"subtitles-bottom-center"`: bottom-anchored, click-through (`inputRegion: []`), `keyboardInteractivity: "none"`.
 * - `"coach-fullscreen-clickthrough"`: all-edge fullscreen overlay (`exclusiveZone: -1`), empty input region, zero focus theft.
 * - `"companion-perch"`: top-left positioned companion overlay with caller-supplied padded input regions.
 */
export function buildWlrLayerShellDescriptor(
  role: WlrLayerShellRole,
  options?: {
    bottomMarginPx?: number;
    x?: number;
    y?: number;
    clickThrough?: boolean;
    inputRegion?: readonly InputRect[];
  },
): WlrLayerShellDescriptor {
  if (role === "subtitles-bottom-center") {
    const bottomMargin = Math.max(8, Math.round(finiteNumber(options?.bottomMarginPx, 48)));
    return {
      protocol: "zwlr_layer_shell_v1",
      role,
      namespace: "astra-navi-subtitles",
      layer: "overlay",
      anchor: ["bottom"],
      exclusiveZone: 0,
      margin: { top: 0, right: 0, bottom: bottomMargin, left: 0 },
      keyboardInteractivity: "none",
      clickThrough: true,
      inputRegion: [],
      usesVisualSetShape: false,
    };
  }

  if (role === "coach-fullscreen-clickthrough") {
    return {
      protocol: "zwlr_layer_shell_v1",
      role,
      namespace: "astra-navi-coach-overlay",
      layer: "overlay",
      anchor: ["top", "bottom", "left", "right"],
      exclusiveZone: -1,
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
      keyboardInteractivity: "none",
      clickThrough: true,
      inputRegion: [],
      usesVisualSetShape: false,
    };
  }

  const left = Math.max(0, validateBoundedCoordinate(options?.x ?? 0) ?? 0);
  const top = Math.max(0, validateBoundedCoordinate(options?.y ?? 0) ?? 0);
  const clickThrough = options?.clickThrough === true;
  return {
    protocol: "zwlr_layer_shell_v1",
    role: "companion-perch",
    namespace: "astra-navi-companion",
    layer: "top",
    anchor: ["top", "left"],
    exclusiveZone: 0,
    margin: { top, right: 0, bottom: 0, left: left },
    keyboardInteractivity: clickThrough ? "none" : "on-demand",
    clickThrough,
    inputRegion: clickThrough ? [] : (options?.inputRegion ?? []).map((r) => ({ ...r })),
    usesVisualSetShape: false,
  };
}

export function parseSwayOutputs(rawJson: string): PerchDisplay[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const displays: PerchDisplay[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const entry = parsed[i];
    if (!entry || typeof entry !== "object") continue;
    const o = entry as Record<string, unknown>;
    if (o["active"] === false) continue;
    const rect = o["rect"] as Record<string, unknown> | undefined;
    if (!rect || typeof rect !== "object") continue;
    const w = Math.round(finiteNumber(rect["width"], 0));
    const h = Math.round(finiteNumber(rect["height"], 0));
    if (w <= 0 || h <= 0) continue;
    const x = Math.round(finiteNumber(rect["x"], 0));
    const y = Math.round(finiteNumber(rect["y"], 0));
    const scale = finiteNumber(o["scale"], 1);
    const bounds: PerchRect = { x, y, width: w, height: h };
    const name = typeof o["name"] === "string" && o["name"].trim() ? o["name"].trim() : `output-${i}`;
    displays.push({
      id: name,
      workArea: { ...bounds },
      bounds,
      scaleFactor: scale > 0 ? scale : 1,
      primary: displays.length === 0,
    });
  }
  return displays;
}

interface ParsedSwayContainer {
  readonly conId: number;
  readonly rawApp: string;
  readonly rawTitle: string;
  readonly focused: boolean;
  readonly activeWindow: WaylandActiveWindow;
}

function parseSwayContainerNode(
  node: Record<string, unknown>,
  outputName: string | null,
): ParsedSwayContainer | null {
  const conId = normalizeSwayConId(Number(node["id"]));
  if (conId === null) return null;
  const rectObj = node["rect"] as Record<string, unknown> | undefined;
  if (!rectObj || typeof rectObj !== "object") return null;
  const width = Math.round(finiteNumber(rectObj["width"], 0));
  const height = Math.round(finiteNumber(rectObj["height"], 0));
  if (width <= 0 || height <= 0) return null;
  const x = Math.round(finiteNumber(rectObj["x"], 0));
  const y = Math.round(finiteNumber(rectObj["y"], 0));

  const winProps = node["window_properties"] as Record<string, unknown> | undefined;
  const app =
    (typeof node["app_id"] === "string" && node["app_id"].trim()) ||
    (typeof winProps?.["class"] === "string" && winProps["class"].trim()) ||
    "";
  const rawTitle = typeof node["name"] === "string" ? node["name"] : "";
  const redacted = redactCompositorWindowTitle(app, rawTitle);

  const fsMode = finiteNumber(node["fullscreen_mode"], 0);
  const typeStr = typeof node["type"] === "string" ? node["type"] : "";
  const visible = node["visible"];

  const activeWindow: WaylandActiveWindow = {
    id: String(conId),
    app,
    title: redacted.title,
    privateInKwin: redacted.isPrivate,
    pid: Math.trunc(finiteNumber(node["pid"], -1)),
    fullScreen: fsMode > 0,
    minimized: visible === false,
    maximized: false,
    dialog: typeStr === "floating_con" && Boolean(winProps?.["transient_for"]),
    normalWindow: true,
    displayId: outputName,
    rect: { x, y, width, height },
  };

  return {
    conId,
    rawApp: app,
    rawTitle,
    focused: node["focused"] === true,
    activeWindow,
  };
}

function walkSwayTree(
  node: unknown,
  currentOutput: string | null,
  out: ParsedSwayContainer[],
): void {
  if (!node || typeof node !== "object") return;
  const rec = node as Record<string, unknown>;
  const nodeType = typeof rec["type"] === "string" ? rec["type"] : "";
  const nextOutput =
    nodeType === "output" && typeof rec["name"] === "string" && rec["name"] !== "__i3"
      ? rec["name"]
      : currentOutput;

  const isLeafWindow =
    (nodeType === "con" || nodeType === "floating_con") &&
    (typeof rec["pid"] === "number" ||
      typeof rec["app_id"] === "string" ||
      typeof rec["window"] === "number");
  if (isLeafWindow) {
    const parsed = parseSwayContainerNode(rec, nextOutput);
    if (parsed) out.push(parsed);
  }

  for (const key of ["nodes", "floating_nodes"] as const) {
    const children = rec[key];
    if (Array.isArray(children)) {
      for (const child of children) {
        walkSwayTree(child, nextOutput, out);
      }
    }
  }
}

/**
 * Native Node binary `i3-ipc` bridge for Sway and wlroots compositors implementing Sway IPC,
 * paired with `zwlr_layer_shell_v1` overlay descriptors. Zero shell exec (`swaymsg` is never
 * spawned) and zero idle polling.
 */
export class SwayWlrootsPerchBridge implements WaylandCompositorPerchBridge {
  readonly compositorKind = "sway-wlroots" as const;
  readonly usesVisualSetShape = false as const;

  private readonly options: SwayWlrootsPerchBridgeOptions;
  private readonly ownPid: number;
  private readonly ownApps: readonly string[];
  private readonly socketPath: string | null;
  private readonly ipcTimeoutMs: number;
  private readonly reconnectInitialMs: number;
  private readonly reconnectMaxMs: number;
  private readonly maxReconnectAttempts: number;

  private started = false;
  private stopping = false;
  private eventSocket: Socket | null = null;
  private eventIncoming: Buffer = Buffer.alloc(0);
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private readonly activeCommandSockets = new Set<Socket>();

  private companionConId: number | null = null;
  private companionRect: PerchRect | null = null;
  private displays: PerchDisplay[] = [];
  private lastActive: WaylandActiveWindow | null = null;

  private moveInFlight = false;
  private queuedMove: { x: number; y: number } | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private refreshPendingType: WaylandCompositorEvent["type"] | null = null;

  constructor(options: SwayWlrootsPerchBridgeOptions) {
    this.options = options;
    this.ownPid = options.ownPid ?? process.pid;
    this.ownApps = (options.ownApps ?? DEFAULT_OWN_APPS).map((a) => a.toLowerCase());
    const envSock = ((options.env ?? process.env)["SWAYSOCK"] ?? "").trim();
    this.socketPath = options.socketPath ?? (envSock && posix.isAbsolute(envSock) ? envSock : null);
    this.ipcTimeoutMs = Math.max(100, options.ipcTimeoutMs ?? DEFAULT_IPC_TIMEOUT_MS);
    this.reconnectInitialMs = Math.max(10, options.reconnectInitialMs ?? DEFAULT_RECONNECT_INITIAL_MS);
    this.reconnectMaxMs = Math.max(this.reconnectInitialMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    this.maxReconnectAttempts = Math.max(0, options.maxReconnectAttempts ?? DEFAULT_RECONNECT_MAX_ATTEMPTS);
  }

  get running(): boolean {
    return this.started && !this.stopping;
  }

  get degradationMode(): WaylandDegradationMode {
    return this.socketPath ? "native-compositor" : "portal-only";
  }

  getOverlayDescriptor(
    role: WlrLayerShellRole,
    options?: {
      bottomMarginPx?: number;
      x?: number;
      y?: number;
      clickThrough?: boolean;
      inputRegion?: readonly InputRect[];
    },
  ): WlrLayerShellDescriptor {
    return buildWlrLayerShellDescriptor(role, options);
  }

  async start(): Promise<boolean> {
    if (this.started) return true;
    if (!this.socketPath) return false;
    this.stopping = false;
    this.reconnectAttempts = 0;

    try {
      await this.connectAndSubscribeEvents();
      this.started = true;
      await this.refreshSnapshot("init", true);
      return true;
    } catch {
      this.cleanupEventSocket();
      this.started = false;
      return false;
    }
  }

  sendMove(x: number, y: number): void {
    if (!this.running) return;
    const nx = validateBoundedCoordinate(x);
    const ny = validateBoundedCoordinate(y);
    if (nx === null || ny === null) return;
    this.queuedMove = { x: nx, y: ny };
    void this.drainMoveQueue();
  }

  sendRestore(x: number, y: number): void {
    this.sendMove(x, y);
  }

  async setCompanionLayer(keepAbove: boolean): Promise<boolean> {
    if (!this.running || this.companionConId === null) return false;
    const cmd = buildSwayLayerCommand(this.companionConId, keepAbove);
    if (!cmd) return false;
    try {
      const reply = await this.sendIpcRequest(I3_IPC_MSG_TYPE.RUN_COMMAND, cmd);
      const parsed = JSON.parse(reply.payload) as unknown;
      return Array.isArray(parsed) && parsed.every((item) => (item as { success?: boolean })?.success === true);
    } catch {
      return false;
    }
  }

  async stop(restoreTo?: { x: number; y: number } | null): Promise<void> {
    if (!this.started && !this.eventSocket && !this.reconnectTimer) return;
    this.stopping = true;
    this.started = false;
    this.queuedMove = null;
    this.clearReconnectTimer();
    this.cleanupEventSocket();

    if (restoreTo && this.companionConId !== null) {
      const cmd = buildSwayMoveCommand(this.companionConId, restoreTo.x, restoreTo.y);
      if (cmd) {
        await this.sendIpcRequest(
          I3_IPC_MSG_TYPE.RUN_COMMAND,
          cmd,
          Math.min(this.ipcTimeoutMs, 600),
        ).catch(() => undefined);
      }
    }

    for (const sock of this.activeCommandSockets) {
      sock.destroy();
    }
    this.activeCommandSockets.clear();
  }

  /** Sends one binary `i3-ipc` request and resolves with its single reply frame. */
  sendIpcRequest(type: number, payload = "", timeoutMs = this.ipcTimeoutMs): Promise<I3IpcFrame> {
    const path = this.socketPath;
    if (!path) return Promise.reject(new Error("Sway socket path is unavailable."));

    return new Promise((resolve, reject) => {
      const socket = createConnection({ path });
      this.activeCommandSockets.add(socket);
      let incoming: Buffer = Buffer.alloc(0);
      let settled = false;

      const finish = (err: Error | null, frame?: I3IpcFrame): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeCommandSockets.delete(socket);
        socket.destroy();
        if (err) reject(err);
        else if (frame) resolve(frame);
        else reject(new Error("Sway IPC connection closed without reply."));
      };

      const timer = setTimeout(() => {
        finish(new Error("Sway IPC request timed out."));
      }, timeoutMs);
      timer.unref();

      socket.once("connect", () => {
        socket.write(encodeI3IpcMessage(type, payload));
      });
      socket.on("data", (chunk: Buffer) => {
        incoming = incoming.length > 0 ? Buffer.concat([incoming, chunk]) : chunk;
        try {
          const decoded = decodeI3IpcFrames(incoming);
          incoming = decoded.remainder;
          const first = decoded.frames[0];
          if (first) {
            finish(null, first);
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });
      socket.once("error", (err) => finish(err));
      socket.once("close", () => {
        if (!settled) finish(new Error("Sway IPC socket closed before reply."));
      });
    });
  }

  private connectAndSubscribeEvents(): Promise<void> {
    const path = this.socketPath;
    if (!path) return Promise.reject(new Error("Sway socket path is unavailable."));

    return new Promise((resolve, reject) => {
      const socket = createConnection({ path });
      let subscribed = false;
      let incoming: Buffer = Buffer.alloc(0);

      const timer = setTimeout(() => {
        if (!subscribed) {
          socket.destroy();
          reject(new Error("Timed out subscribing to Sway IPC events."));
        }
      }, this.ipcTimeoutMs);
      timer.unref();

      socket.once("connect", () => {
        socket.write(
          encodeI3IpcMessage(
            I3_IPC_MSG_TYPE.SUBSCRIBE,
            JSON.stringify(["window", "workspace", "output"]),
          ),
        );
      });

      socket.on("data", (chunk: Buffer) => {
        if (this.stopping) return;
        if (!subscribed) {
          incoming = incoming.length > 0 ? Buffer.concat([incoming, chunk]) : chunk;
          try {
            const decoded = decodeI3IpcFrames(incoming);
            incoming = decoded.remainder;
            for (const frame of decoded.frames) {
              if (!subscribed && frame.type === I3_IPC_MSG_TYPE.SUBSCRIBE) {
                const ack = JSON.parse(frame.payload) as { success?: boolean };
                if (ack?.success !== true) {
                  clearTimeout(timer);
                  socket.destroy();
                  reject(new Error("Sway refused IPC event subscription."));
                  return;
                }
                subscribed = true;
                clearTimeout(timer);
                this.eventSocket = socket;
                this.eventIncoming = incoming;
                this.reconnectAttempts = 0;
                resolve();
              } else if (subscribed) {
                this.handleEventFrame(frame);
              }
            }
          } catch (err) {
            clearTimeout(timer);
            socket.destroy();
            reject(err instanceof Error ? err : new Error(String(err)));
          }
          return;
        }

        this.eventIncoming =
          this.eventIncoming.length > 0 ? Buffer.concat([this.eventIncoming, chunk]) : chunk;
        try {
          const decoded = decodeI3IpcFrames(this.eventIncoming);
          this.eventIncoming = decoded.remainder;
          for (const frame of decoded.frames) {
            this.handleEventFrame(frame);
          }
        } catch {
          this.cleanupEventSocket();
          this.handleEventDisconnect();
        }
      });

      socket.on("error", (err) => {
        clearTimeout(timer);
        if (!subscribed) {
          socket.destroy();
          reject(err);
          return;
        }
        this.handleEventDisconnect();
      });

      socket.on("close", () => {
        clearTimeout(timer);
        if (this.eventSocket === socket) {
          this.eventSocket = null;
        }
        if (subscribed) {
          this.handleEventDisconnect();
        }
      });
    });
  }

  private handleEventFrame(frame: I3IpcFrame): void {
    if (!this.running) return;
    if (frame.type === I3_IPC_EVENT_TYPE.OUTPUT) {
      this.scheduleRefresh("screens");
      return;
    }
    if (frame.type === I3_IPC_EVENT_TYPE.WORKSPACE) {
      this.scheduleRefresh("active");
      return;
    }
    if (frame.type === I3_IPC_EVENT_TYPE.WINDOW) {
      let parsed: Record<string, unknown> | null;
      try {
        parsed = JSON.parse(frame.payload) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
      const change = typeof parsed?.["change"] === "string" ? parsed["change"] : "";
      const container = parsed?.["container"] as Record<string, unknown> | undefined;

      if (container && typeof container === "object") {
        const parsedCon = parseSwayContainerNode(container, null);
        if (parsedCon) {
          if (
            isCompanionMatch(
              { pid: parsedCon.activeWindow.pid, app: parsedCon.rawApp, title: parsedCon.rawTitle },
              this.ownPid,
              this.options.appId,
              this.options.title,
            )
          ) {
            this.companionConId = parsedCon.conId;
            this.companionRect = { ...parsedCon.activeWindow.rect };
            if (change === "move" || change === "floating") {
              this.emitCurrent("companion", false);
              return;
            }
          } else if (
            change === "focus" ||
            change === "move" ||
            change === "title" ||
            change === "fullscreen_mode"
          ) {
            if (!isOwnAppWindow(parsedCon.activeWindow, this.ownPid, this.ownApps)) {
              this.lastActive = parsedCon.activeWindow;
              this.emitCurrent(change === "move" ? "geom" : "active", true);
              return;
            }
          }
        }
      }

      if (change === "close") {
        this.scheduleRefresh("active");
      } else if (change === "move") {
        this.scheduleRefresh("geom");
      } else {
        this.scheduleRefresh("active");
      }
      return;
    }
    if (frame.type === I3_IPC_EVENT_TYPE.SHUTDOWN) {
      this.started = false;
      this.cleanupEventSocket();
    }
  }

  private scheduleRefresh(eventType: WaylandCompositorEvent["type"]): void {
    if (!this.running) return;
    if (this.refreshInFlight) {
      if (this.refreshPendingType !== "screens") {
        this.refreshPendingType = eventType;
      }
      return;
    }
    const includeOutputs = eventType === "screens" || eventType === "init" || this.displays.length === 0;
    const run = this.refreshSnapshot(eventType, includeOutputs)
      .catch(() => undefined)
      .finally(() => {
        if (this.refreshInFlight === run) {
          this.refreshInFlight = null;
        }
        const pending = this.refreshPendingType;
        this.refreshPendingType = null;
        if (pending && this.running) {
          this.scheduleRefresh(pending);
        }
      });
    this.refreshInFlight = run;
  }

  private async refreshSnapshot(
    eventType: WaylandCompositorEvent["type"],
    includeOutputs: boolean,
  ): Promise<void> {
    if (this.stopping) return;

    const [outputsFrame, treeFrame] = await Promise.all([
      includeOutputs ? this.sendIpcRequest(I3_IPC_MSG_TYPE.GET_OUTPUTS).catch(() => null) : Promise.resolve(null),
      this.sendIpcRequest(I3_IPC_MSG_TYPE.GET_TREE).catch(() => null),
    ]);
    if (this.stopping) return;

    if (outputsFrame) {
      const displays = parseSwayOutputs(outputsFrame.payload);
      if (displays.length > 0) this.displays = displays;
    }

    if (treeFrame) {
      let root: unknown;
      try {
        root = JSON.parse(treeFrame.payload);
      } catch {
        root = null;
      }
      if (root) {
        const containers: ParsedSwayContainer[] = [];
        walkSwayTree(root, null, containers);

        for (const c of containers) {
          if (
            isCompanionMatch(
              { pid: c.activeWindow.pid, app: c.rawApp, title: c.rawTitle },
              this.ownPid,
              this.options.appId,
              this.options.title,
            )
          ) {
            this.companionConId = c.conId;
            this.companionRect = { ...c.activeWindow.rect };
          }
        }

        const focusedNonOwn = containers.find(
          (c) => c.focused && !isOwnAppWindow(c.activeWindow, this.ownPid, this.ownApps),
        );
        const fallbackNonOwn =
          focusedNonOwn ??
          containers.find(
            (c) =>
              !c.activeWindow.minimized &&
              !isOwnAppWindow(c.activeWindow, this.ownPid, this.ownApps),
          );
        this.lastActive = fallbackNonOwn ? fallbackNonOwn.activeWindow : null;
      }
    }

    this.emitCurrent(eventType, true);
  }

  private emitCurrent(type: WaylandCompositorEvent["type"], includeFull: boolean): void {
    const base: WaylandCompositorEvent = {
      type,
      companionRect: this.companionRect ? { ...this.companionRect } : null,
      userDragging: false,
      cursor: null,
    };
    if (includeFull) {
      base.displays = this.displays.map((d) => ({
        ...d,
        workArea: { ...d.workArea },
        ...(d.bounds ? { bounds: { ...d.bounds } } : {}),
      }));
      base.desktopSize = computeDesktopSizeFromDisplays(this.displays);
      base.active = this.lastActive ? { ...this.lastActive, rect: { ...this.lastActive.rect } } : null;
    }
    this.options.onEvent(base);
  }

  private async drainMoveQueue(): Promise<void> {
    if (this.moveInFlight || !this.running) return;
    this.moveInFlight = true;
    try {
      while (this.queuedMove && this.running) {
        const next = this.queuedMove;
        this.queuedMove = null;
        if (this.companionConId === null) {
          await this.refreshSnapshot("companion", false).catch(() => undefined);
        }
        if (this.companionConId === null) break;
        const cmd = buildSwayMoveCommand(this.companionConId, next.x, next.y);
        if (!cmd) continue;
        await this.sendIpcRequest(I3_IPC_MSG_TYPE.RUN_COMMAND, cmd).catch(() => undefined);
        if (this.companionRect) {
          this.companionRect = { ...this.companionRect, x: next.x, y: next.y };
        }
      }
    } finally {
      this.moveInFlight = false;
    }
  }

  private handleEventDisconnect(): void {
    if (this.stopping || !this.started) return;
    if (this.reconnectTimer !== null) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.started = false;
      return;
    }
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectInitialMs * 2 ** this.reconnectAttempts,
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopping || !this.started) return;
      void this.connectAndSubscribeEvents()
        .then(() => {
          if (this.running) {
            this.scheduleRefresh("init");
          }
        })
        .catch(() => {
          this.handleEventDisconnect();
        });
    }, delay);
    this.reconnectTimer.unref();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private cleanupEventSocket(): void {
    if (this.eventSocket) {
      this.eventSocket.removeAllListeners();
      this.eventSocket.destroy();
      this.eventSocket = null;
    }
    this.eventIncoming = Buffer.alloc(0);
  }
}
