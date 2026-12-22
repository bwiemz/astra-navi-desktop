import { createConnection, type Socket } from "node:net";
import type { PerchDisplay, PerchPoint, PerchRect } from "../../shared/windowPerching.ts";
import {
  buildHyprlandMoveCommand,
  computeDesktopSizeFromDisplays,
  DEFAULT_IPC_TIMEOUT_MS,
  DEFAULT_OWN_APPS,
  DEFAULT_RECONNECT_INITIAL_MS,
  DEFAULT_RECONNECT_MAX_ATTEMPTS,
  DEFAULT_RECONNECT_MAX_MS,
  finiteNumber,
  isCompanionMatch,
  isOwnAppWindow,
  MAX_EVENT_LINE_BYTES,
  MAX_SOCKET_RESPONSE_BYTES,
  normalizeHyprlandAddress,
  redactCompositorWindowTitle,
  resolveHyprlandSocketPaths,
  validateBoundedCoordinate,
} from "./common.ts";
import type {
  HyprlandIpcPerchBridgeOptions,
  HyprlandSocket2Event,
  WaylandActiveWindow,
  WaylandCompositorEvent,
  WaylandCompositorPerchBridge,
  WaylandDegradationMode,
} from "./types.ts";

// ---------- Backend 1: Hyprland IPC (.socket2.sock + .socket.sock) ----------

/** Parses one newline-delimited Hyprland `.socket2.sock` frame (`EVENT>>DATA`). */
export function parseHyprlandSocket2Line(line: string): HyprlandSocket2Event | null {
  const trimmed = line.replace(/\r$/, "");
  const sep = trimmed.indexOf(">>");
  if (sep <= 0) return null;
  return {
    event: trimmed.slice(0, sep),
    data: trimmed.slice(sep + 2),
  };
}

export function parseHyprlandMonitors(rawJson: string): PerchDisplay[] {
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
    const m = entry as Record<string, unknown>;
    const rawW = finiteNumber(m["width"], 0);
    const rawH = finiteNumber(m["height"], 0);
    if (rawW <= 0 || rawH <= 0) continue;

    const scale = finiteNumber(m["scale"], 1);
    const safeScale = scale > 0 ? scale : 1;
    const transform = finiteNumber(m["transform"], 0);
    const rotated = Math.abs(Math.trunc(transform)) % 2 === 1;
    const logicalW = Math.max(1, Math.round((rotated ? rawH : rawW) / safeScale));
    const logicalH = Math.max(1, Math.round((rotated ? rawW : rawH) / safeScale));
    const x = Math.round(finiteNumber(m["x"], 0));
    const y = Math.round(finiteNumber(m["y"], 0));

    const reserved = Array.isArray(m["reserved"]) ? (m["reserved"] as unknown[]) : [];
    const resLeft = Math.max(0, Math.round(finiteNumber(reserved[0], 0)));
    const resTop = Math.max(0, Math.round(finiteNumber(reserved[1], 0)));
    const resRight = Math.max(0, Math.round(finiteNumber(reserved[2], 0)));
    const resBottom = Math.max(0, Math.round(finiteNumber(reserved[3], 0)));

    const bounds: PerchRect = { x, y, width: logicalW, height: logicalH };
    const workArea: PerchRect = {
      x: x + resLeft,
      y: y + resTop,
      width: Math.max(1, logicalW - resLeft - resRight),
      height: Math.max(1, logicalH - resTop - resBottom),
    };
    const name = typeof m["name"] === "string" && m["name"].trim() ? m["name"].trim() : `monitor-${i}`;
    displays.push({
      id: name,
      workArea,
      bounds,
      scaleFactor: safeScale,
      primary: i === 0,
    });
  }
  return displays;
}

interface ParsedHyprlandClient {
  readonly address: string;
  readonly rawApp: string;
  readonly rawTitle: string;
  readonly activeWindow: WaylandActiveWindow;
  readonly focusHistoryId: number;
}

function parseHyprlandClientRecord(
  rec: Record<string, unknown>,
  monitorNamesById: ReadonlyMap<number, string>,
): ParsedHyprlandClient | null {
  const rawAddr = typeof rec["address"] === "string" ? rec["address"] : "";
  const address = normalizeHyprlandAddress(rawAddr);
  if (!address) return null;

  const at = Array.isArray(rec["at"]) ? (rec["at"] as unknown[]) : null;
  const size = Array.isArray(rec["size"]) ? (rec["size"] as unknown[]) : null;
  if (!at || !size) return null;

  const width = Math.round(finiteNumber(size[0], 0));
  const height = Math.round(finiteNumber(size[1], 0));
  if (width <= 0 || height <= 0) return null;

  const x = Math.round(finiteNumber(at[0], 0));
  const y = Math.round(finiteNumber(at[1], 0));

  const app =
    (typeof rec["class"] === "string" && rec["class"].trim()) ||
    (typeof rec["initialClass"] === "string" && rec["initialClass"].trim()) ||
    "";
  const rawTitle =
    (typeof rec["title"] === "string" ? rec["title"] : "") ||
    (typeof rec["initialTitle"] === "string" ? rec["initialTitle"] : "");
  const redacted = redactCompositorWindowTitle(app, rawTitle);

  const rawFs = rec["fullscreen"];
  const fsMode = typeof rec["fullscreenMode"] === "number" ? rec["fullscreenMode"] : undefined;
  let fullScreen = false;
  let maximized = false;
  if (typeof rawFs === "boolean") {
    if (rawFs && fsMode === 1) maximized = true;
    else fullScreen = rawFs;
  } else if (typeof rawFs === "number") {
    if (rawFs === 1 && fsMode === 1) maximized = true;
    else if (rawFs >= 1) fullScreen = true;
  }
  if (rec["fullscreenClient"] === 2) fullScreen = true;

  const monitorRaw = rec["monitor"];
  let displayId: string | null = null;
  if (typeof monitorRaw === "string" && monitorRaw.trim()) {
    displayId = monitorRaw.trim();
  } else if (typeof monitorRaw === "number") {
    displayId = monitorNamesById.get(monitorRaw) ?? `monitor-${monitorRaw}`;
  }

  const activeWindow: WaylandActiveWindow = {
    id: address,
    app,
    title: redacted.title,
    privateInKwin: redacted.isPrivate,
    pid: Math.trunc(finiteNumber(rec["pid"], -1)),
    fullScreen,
    minimized: rec["mapped"] === false || rec["hidden"] === true,
    maximized,
    dialog: rec["floating"] === true && Boolean(rec["transient"]),
    normalWindow: true,
    displayId,
    rect: { x, y, width, height },
  };

  return {
    address,
    rawApp: app,
    rawTitle,
    activeWindow,
    focusHistoryId: finiteNumber(rec["focusHistoryID"], Number.MAX_SAFE_INTEGER),
  };
}

/**
 * Event-driven Hyprland IPC bridge (`.socket2.sock` events + `.socket.sock` JSON queries &
 * validated `movewindowpixel` dispatch). Zero idle polling and zero shell interpolation.
 */
export class HyprlandIpcPerchBridge implements WaylandCompositorPerchBridge {
  readonly compositorKind = "hyprland-ipc" as const;
  readonly usesVisualSetShape = false as const;

  private readonly options: HyprlandIpcPerchBridgeOptions;
  private readonly ownPid: number;
  private readonly ownApps: readonly string[];
  private readonly commandSocketPath: string | null;
  private readonly eventSocketPath: string | null;
  private readonly ipcTimeoutMs: number;
  private readonly reconnectInitialMs: number;
  private readonly reconnectMaxMs: number;
  private readonly maxReconnectAttempts: number;

  private started = false;
  private stopping = false;
  private eventSocket: Socket | null = null;
  private eventBuffer = "";
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private readonly activeCommandSockets = new Set<Socket>();

  private companionAddress: string | null = null;
  private companionRect: PerchRect | null = null;
  private displays: PerchDisplay[] = [];
  private monitorNamesById = new Map<number, string>();
  private lastCursor: PerchPoint | null = null;
  private lastActive: WaylandActiveWindow | null = null;
  private activeFullscreenOverride: boolean | null = null;

  private moveInFlight = false;
  private queuedMove: { x: number; y: number } | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private refreshPendingType: WaylandCompositorEvent["type"] | null = null;

  constructor(options: HyprlandIpcPerchBridgeOptions) {
    this.options = options;
    this.ownPid = options.ownPid ?? process.pid;
    this.ownApps = (options.ownApps ?? DEFAULT_OWN_APPS).map((a) => a.toLowerCase());
    const resolved = resolveHyprlandSocketPaths(options.env ?? process.env);
    this.commandSocketPath = options.commandSocketPath ?? resolved?.commandSocket ?? null;
    this.eventSocketPath = options.eventSocketPath ?? resolved?.eventSocket ?? null;
    this.ipcTimeoutMs = Math.max(100, options.ipcTimeoutMs ?? DEFAULT_IPC_TIMEOUT_MS);
    this.reconnectInitialMs = Math.max(10, options.reconnectInitialMs ?? DEFAULT_RECONNECT_INITIAL_MS);
    this.reconnectMaxMs = Math.max(this.reconnectInitialMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    this.maxReconnectAttempts = Math.max(0, options.maxReconnectAttempts ?? DEFAULT_RECONNECT_MAX_ATTEMPTS);
  }

  get running(): boolean {
    return this.started && !this.stopping;
  }

  get degradationMode(): WaylandDegradationMode {
    return this.commandSocketPath && this.eventSocketPath ? "native-compositor" : "portal-only";
  }

  /** Exposed for diagnostics and tests. */
  get reconnectCount(): number {
    return this.reconnectAttempts;
  }

  async start(): Promise<boolean> {
    if (this.started) return true;
    if (!this.commandSocketPath || !this.eventSocketPath) return false;
    this.stopping = false;
    this.reconnectAttempts = 0;

    try {
      await this.connectEventSocket();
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

  sendPoll(): void {
    if (!this.running) return;
    void this.pollCursorOnly();
  }

  async stop(restoreTo?: { x: number; y: number } | null): Promise<void> {
    if (!this.started && !this.eventSocket && !this.reconnectTimer) return;
    this.stopping = true;
    this.started = false;
    this.queuedMove = null;
    this.clearReconnectTimer();
    this.cleanupEventSocket();

    if (restoreTo && this.companionAddress) {
      const cmd = buildHyprlandMoveCommand(this.companionAddress, restoreTo.x, restoreTo.y);
      if (cmd) {
        await this.sendCommand(cmd, Math.min(this.ipcTimeoutMs, 600)).catch(() => undefined);
      }
    }

    for (const sock of this.activeCommandSockets) {
      sock.destroy();
    }
    this.activeCommandSockets.clear();
  }

  /** Sends one Hyprland command directly over `.socket.sock` (zero shell). */
  sendCommand(command: string, timeoutMs = this.ipcTimeoutMs): Promise<string> {
    const path = this.commandSocketPath;
    if (!path) return Promise.reject(new Error("Hyprland command socket path is unavailable."));
    if (command.includes("\0") || command.includes("\n") || command.includes("\r")) {
      return Promise.reject(new Error("Invalid control characters in Hyprland IPC command."));
    }
    return new Promise((resolve, reject) => {
      const socket = createConnection({ path });
      this.activeCommandSockets.add(socket);
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const finish = (err: Error | null, payload?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeCommandSockets.delete(socket);
        socket.destroy();
        if (err) reject(err);
        else resolve(payload ?? "");
      };

      const timer = setTimeout(() => {
        finish(new Error("Hyprland IPC command timed out."));
      }, timeoutMs);
      timer.unref();

      socket.once("connect", () => {
        socket.write(command, "utf8");
      });
      socket.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_SOCKET_RESPONSE_BYTES) {
          finish(new Error("Hyprland IPC response exceeded safety ceiling."));
          return;
        }
        chunks.push(chunk);
      });
      socket.once("end", () => {
        finish(null, Buffer.concat(chunks).toString("utf8"));
      });
      socket.once("error", (err) => {
        finish(err);
      });
      socket.once("close", () => {
        if (!settled) {
          finish(null, Buffer.concat(chunks).toString("utf8"));
        }
      });
    });
  }

  private connectEventSocket(): Promise<void> {
    const path = this.eventSocketPath;
    if (!path) return Promise.reject(new Error("Hyprland event socket path is unavailable."));

    return new Promise((resolve, reject) => {
      const socket = createConnection({ path });
      let connected = false;

      const timer = setTimeout(() => {
        if (!connected) {
          socket.destroy();
          reject(new Error("Timed out connecting to Hyprland .socket2.sock."));
        }
      }, this.ipcTimeoutMs);
      timer.unref();

      socket.once("connect", () => {
        connected = true;
        clearTimeout(timer);
        this.eventSocket = socket;
        this.eventBuffer = "";
        this.reconnectAttempts = 0;
        resolve();
      });

      socket.on("data", (chunk: Buffer) => {
        this.handleEventData(chunk.toString("utf8"));
      });

      socket.on("error", (err) => {
        clearTimeout(timer);
        if (!connected) {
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
        if (connected) {
          this.handleEventDisconnect();
        }
      });
    });
  }

  private handleEventData(text: string): void {
    if (this.stopping) return;
    this.eventBuffer += text;
    if (this.eventBuffer.length > MAX_EVENT_LINE_BYTES) {
      this.eventBuffer = "";
      return;
    }

    for (;;) {
      const nl = this.eventBuffer.indexOf("\n");
      if (nl === -1) break;
      const line = this.eventBuffer.slice(0, nl);
      this.eventBuffer = this.eventBuffer.slice(nl + 1);
      const parsed = parseHyprlandSocket2Line(line);
      if (parsed) {
        this.handleSocket2Event(parsed);
      }
    }
  }

  private handleSocket2Event(ev: HyprlandSocket2Event): void {
    if (!this.running) return;
    switch (ev.event) {
      case "activewindowv2": {
        this.activeFullscreenOverride = null;
        this.scheduleRefresh("active");
        break;
      }
      case "movewindowv2": {
        this.scheduleRefresh("geom");
        break;
      }
      case "fullscreen": {
        const flag = ev.data.trim();
        this.activeFullscreenOverride = flag === "1" || flag === "true";
        if (this.lastActive) {
          this.lastActive = {
            ...this.lastActive,
            fullScreen: this.activeFullscreenOverride,
          };
        }
        this.scheduleRefresh("active");
        break;
      }
      case "monitoradded":
      case "monitoraddedv2":
      case "monitorremoved":
      case "monitorremovedv2": {
        this.scheduleRefresh("screens");
        break;
      }
      case "windowtitlev2": {
        // Re-check active window in case a browser switched to Private Browsing or banking tab.
        const comma = ev.data.indexOf(",");
        const addr = comma > 0 ? normalizeHyprlandAddress(ev.data.slice(0, comma)) : null;
        if (!addr || addr === this.lastActive?.id) {
          this.scheduleRefresh("active");
        }
        break;
      }
      case "closewindow": {
        const closedAddr = normalizeHyprlandAddress(ev.data);
        if (closedAddr && closedAddr === this.companionAddress) {
          this.companionAddress = null;
          this.companionRect = null;
        }
        this.scheduleRefresh("active");
        break;
      }
      default:
        break;
    }
  }

  private scheduleRefresh(eventType: WaylandCompositorEvent["type"]): void {
    if (!this.running) return;
    if (this.refreshInFlight) {
      // Upgrade pending type if screens or init was requested.
      if (this.refreshPendingType !== "screens") {
        this.refreshPendingType = eventType;
      }
      return;
    }
    const includeMonitors = eventType === "screens" || eventType === "init" || this.displays.length === 0;
    const run = this.refreshSnapshot(eventType, includeMonitors)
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
    includeMonitors: boolean,
  ): Promise<void> {
    if (this.stopping) return;

    if (includeMonitors) {
      const monitorsRaw = await this.sendCommand("j/monitors").catch(() => "");
      if (monitorsRaw) {
        this.updateMonitorsFromJson(monitorsRaw);
      }
    }

    const [activeRaw, cursorRaw, clientsRaw] = await Promise.all([
      this.sendCommand("j/activewindow").catch(() => ""),
      this.sendCommand("j/cursorpos").catch(() => ""),
      !this.companionAddress || eventType === "init" || eventType === "geom"
        ? this.sendCommand("j/clients").catch(() => "")
        : Promise.resolve(""),
    ]);
    if (this.stopping) return;

    if (cursorRaw) {
      const parsedCursor = this.parseCursorJson(cursorRaw);
      if (parsedCursor) this.lastCursor = parsedCursor;
    }

    let clients: ParsedHyprlandClient[] = [];
    if (clientsRaw) {
      clients = this.parseClientsJson(clientsRaw);
      this.locateCompanionFromClients(clients);
    }

    let active = this.parseActiveWindowJson(activeRaw);
    if (active && this.activeFullscreenOverride !== null) {
      active = { ...active, fullScreen: this.activeFullscreenOverride };
    }

    if (active && isOwnAppWindow(active, this.ownPid, this.ownApps)) {
      if (isCompanionMatch(active, this.ownPid, this.options.appId, this.options.title)) {
        this.companionAddress = active.id;
        this.companionRect = { ...active.rect };
      }
      // If Astra herself is focused, preserve topmost real non-own window (KWin parity).
      const fallback = this.selectTopNonOwnClient(clients);
      if (fallback) {
        active = fallback;
      }
    }

    this.lastActive = active;

    this.options.onEvent({
      type: eventType,
      companionRect: this.companionRect ? { ...this.companionRect } : null,
      userDragging: false,
      cursor: this.lastCursor ? { ...this.lastCursor } : null,
      displays: this.displays.map((d) => ({
        ...d,
        workArea: { ...d.workArea },
        ...(d.bounds ? { bounds: { ...d.bounds } } : {}),
      })),
      desktopSize: computeDesktopSizeFromDisplays(this.displays),
      active,
    });
  }

  private async pollCursorOnly(): Promise<void> {
    if (!this.running) return;
    const cursorRaw = await this.sendCommand("j/cursorpos").catch(() => "");
    if (!this.running || !cursorRaw) return;
    const cursor = this.parseCursorJson(cursorRaw);
    if (!cursor) return;
    this.lastCursor = cursor;
    this.options.onEvent({
      type: "cursor",
      companionRect: this.companionRect ? { ...this.companionRect } : null,
      userDragging: false,
      cursor: { ...cursor },
    });
  }

  private async drainMoveQueue(): Promise<void> {
    if (this.moveInFlight || !this.running) return;
    this.moveInFlight = true;
    try {
      while (this.queuedMove && this.running) {
        const next = this.queuedMove;
        this.queuedMove = null;
        if (!this.companionAddress) {
          const clientsRaw = await this.sendCommand("j/clients").catch(() => "");
          if (clientsRaw) {
            this.locateCompanionFromClients(this.parseClientsJson(clientsRaw));
          }
        }
        if (!this.companionAddress) break;
        const cmd = buildHyprlandMoveCommand(this.companionAddress, next.x, next.y);
        if (!cmd) continue;
        await this.sendCommand(cmd).catch(() => undefined);
        if (this.companionRect) {
          this.companionRect = { ...this.companionRect, x: next.x, y: next.y };
        }
      }
    } finally {
      this.moveInFlight = false;
    }
  }

  private updateMonitorsFromJson(rawJson: string): void {
    const displays = parseHyprlandMonitors(rawJson);
    if (displays.length > 0) {
      this.displays = displays;
    }
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (Array.isArray(parsed)) {
        this.monitorNamesById.clear();
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (typeof rec["id"] === "number" && typeof rec["name"] === "string") {
            this.monitorNamesById.set(rec["id"], rec["name"]);
          }
        }
      }
    } catch {
      // Ignore malformed monitor ID map.
    }
  }

  private parseCursorJson(rawJson: string): PerchPoint | null {
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (!parsed || typeof parsed !== "object") return null;
      const rec = parsed as Record<string, unknown>;
      const x = validateBoundedCoordinate(Number(rec["x"]));
      const y = validateBoundedCoordinate(Number(rec["y"]));
      if (x === null || y === null) return null;
      return { x, y };
    } catch {
      return null;
    }
  }

  private parseActiveWindowJson(rawJson: string): WaylandActiveWindow | null {
    if (!rawJson.trim()) return null;
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const client = parseHyprlandClientRecord(
        parsed as Record<string, unknown>,
        this.monitorNamesById,
      );
      return client ? client.activeWindow : null;
    } catch {
      return null;
    }
  }

  private parseClientsJson(rawJson: string): ParsedHyprlandClient[] {
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (!Array.isArray(parsed)) return [];
      const out: ParsedHyprlandClient[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const client = parseHyprlandClientRecord(
          item as Record<string, unknown>,
          this.monitorNamesById,
        );
        if (client) out.push(client);
      }
      return out;
    } catch {
      return [];
    }
  }

  private locateCompanionFromClients(clients: readonly ParsedHyprlandClient[]): void {
    for (const c of clients) {
      if (
        isCompanionMatch(
          { pid: c.activeWindow.pid, app: c.rawApp, title: c.rawTitle },
          this.ownPid,
          this.options.appId,
          this.options.title,
        )
      ) {
        this.companionAddress = c.address;
        this.companionRect = { ...c.activeWindow.rect };
        return;
      }
    }
  }

  private selectTopNonOwnClient(clients: readonly ParsedHyprlandClient[]): WaylandActiveWindow | null {
    let best: ParsedHyprlandClient | null = null;
    for (const c of clients) {
      if (c.activeWindow.minimized) continue;
      if (isOwnAppWindow(c.activeWindow, this.ownPid, this.ownApps)) continue;
      if (!best || c.focusHistoryId < best.focusHistoryId) {
        best = c;
      }
    }
    return best ? best.activeWindow : null;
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
      void this.connectEventSocket()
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
    this.eventBuffer = "";
  }
}
