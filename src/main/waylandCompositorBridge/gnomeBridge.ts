import { PRIVATE_WINDOW_TITLE } from "../../core/desktop.ts";
import {
  DBUS_INTERFACE,
  DBUS_PATH,
  DBUS_SERVICE,
  openSessionBus,
  type SessionBus,
} from "../../core/sessionBus.ts";
import type { PerchDisplay, PerchPoint, PerchRect } from "../../shared/windowPerching.ts";
import {
  computeDesktopSizeFromDisplays,
  DEFAULT_IPC_TIMEOUT_MS,
  finiteNumber,
  redactCompositorWindowTitle,
  validateBoundedCoordinate,
} from "./common.ts";
import type {
  GnomeExtensionPerchBridgeOptions,
  WaylandActiveWindow,
  WaylandCompositorEvent,
  WaylandCompositorPerchBridge,
  WaylandDegradationMode,
} from "./types.ts";

// ---------- Backend 3: Optional GNOME 48–50 Shell Extension (`app.astranavi.WindowBridge`) ----------

export const GNOME_WINDOW_BRIDGE_SERVICE = "app.astranavi.WindowBridge" as const;
export const GNOME_WINDOW_BRIDGE_PATH = "/app/astranavi/WindowBridge" as const;
export const GNOME_WINDOW_BRIDGE_INTERFACE = "app.astranavi.WindowBridge" as const;

function parsePerchRect(raw: unknown): PerchRect | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const x = validateBoundedCoordinate(Number(r["x"]));
  const y = validateBoundedCoordinate(Number(r["y"]));
  const width = Math.round(finiteNumber(r["width"], 0));
  const height = Math.round(finiteNumber(r["height"], 0));
  if (x === null || y === null || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

function parseGnomeActivePayload(
  rawJson: string,
): {
  active: WaylandActiveWindow | null;
  companionRect: PerchRect | null;
  cursor: PerchPoint | null;
  displays: PerchDisplay[];
  desktopSize: { width: number; height: number };
  userDragging: boolean;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;

  const companionRect = parsePerchRect(rec["companionRect"]);
  let cursor: PerchPoint | null = null;
  if (rec["cursor"] && typeof rec["cursor"] === "object") {
    const c = rec["cursor"] as Record<string, unknown>;
    const cx = validateBoundedCoordinate(Number(c["x"]));
    const cy = validateBoundedCoordinate(Number(c["y"]));
    if (cx !== null && cy !== null) cursor = { x: cx, y: cy };
  }

  const displays: PerchDisplay[] = [];
  if (Array.isArray(rec["displays"])) {
    for (let i = 0; i < rec["displays"].length; i += 1) {
      const item = rec["displays"][i];
      if (!item || typeof item !== "object") continue;
      const d = item as Record<string, unknown>;
      const workArea = parsePerchRect(d["workArea"]);
      const bounds = parsePerchRect(d["bounds"]) ?? workArea;
      if (!workArea) continue;
      const scale = finiteNumber(d["scaleFactor"], 1);
      displays.push({
        id: typeof d["id"] === "string" && d["id"].trim() ? d["id"].trim() : `monitor-${i}`,
        workArea,
        ...(bounds ? { bounds } : {}),
        scaleFactor: scale > 0 ? scale : 1,
        primary: d["primary"] === true || i === 0,
      });
    }
  }

  let active: WaylandActiveWindow | null = null;
  if (rec["active"] && typeof rec["active"] === "object") {
    const a = rec["active"] as Record<string, unknown>;
    const rect = parsePerchRect(a["rect"]);
    if (rect) {
      const app = typeof a["app"] === "string" ? a["app"] : "";
      const rawTitle = typeof a["title"] === "string" ? a["title"] : "";
      // Defense-in-depth: redact BOTH in GNOME Shell extension AND on bridge intake.
      const extensionFlaggedPrivate =
        a["privateInCompositor"] === true || a["privateInKwin"] === true;
      const redacted = redactCompositorWindowTitle(app, rawTitle);
      const isPriv = extensionFlaggedPrivate || redacted.isPrivate;
      active = {
        id: typeof a["id"] === "string" && a["id"] ? a["id"] : "gnome-active",
        app,
        title: isPriv ? PRIVATE_WINDOW_TITLE : redacted.title,
        privateInKwin: isPriv,
        pid: Math.trunc(finiteNumber(a["pid"], -1)),
        fullScreen: a["fullScreen"] === true,
        minimized: a["minimized"] === true,
        maximized: a["maximized"] === true,
        dialog: a["dialog"] === true,
        normalWindow: a["normalWindow"] !== false,
        displayId: typeof a["displayId"] === "string" ? a["displayId"] : null,
        rect,
      };
    }
  }

  let desktopSize = computeDesktopSizeFromDisplays(displays);
  if (rec["desktopSize"] && typeof rec["desktopSize"] === "object") {
    const ds = rec["desktopSize"] as Record<string, unknown>;
    const dw = Math.round(finiteNumber(ds["width"], 0));
    const dh = Math.round(finiteNumber(ds["height"], 0));
    if (dw > 0 && dh > 0) desktopSize = { width: dw, height: dh };
  }

  return {
    active,
    companionRect,
    cursor,
    displays,
    desktopSize,
    userDragging: rec["userDragging"] === true,
  };
}

/**
 * Persistent D-Bus (`openSessionBus()`) client for the optional minimal auditable GNOME 48–50
 * Shell extension (`app.astranavi.WindowBridge`).
 *
 * Gracefully degrades to `"portal-only"` with zero crash and zero log spam when the extension is
 * not installed or disabled.
 */
export class GnomeExtensionPerchBridge implements WaylandCompositorPerchBridge {
  readonly compositorKind = "gnome-extension" as const;
  readonly usesVisualSetShape = false as const;

  private readonly options: GnomeExtensionPerchBridgeOptions;
  private readonly pollIntervalMs: number;
  private readonly ipcTimeoutMs: number;

  private bus: SessionBus | null = null;
  private started = false;
  private stopping = false;
  private mode: WaylandDegradationMode = "portal-only";
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private moveInFlight = false;
  private queuedMove: { x: number; y: number } | null = null;
  private lastSnapshotKey = "";

  constructor(options: GnomeExtensionPerchBridgeOptions) {
    this.options = options;
    const rawPoll = options.pollIntervalMs ?? 250;
    this.pollIntervalMs = rawPoll <= 0 ? 0 : Math.max(50, Math.round(rawPoll));
    this.ipcTimeoutMs = Math.max(100, options.ipcTimeoutMs ?? DEFAULT_IPC_TIMEOUT_MS);
  }

  get running(): boolean {
    return this.started && !this.stopping && this.bus !== null;
  }

  get degradationMode(): WaylandDegradationMode {
    return this.mode;
  }

  async start(): Promise<boolean> {
    if (this.started) return true;
    this.stopping = false;
    let bus: SessionBus;
    try {
      bus = await openSessionBus(this.options.env, this.ipcTimeoutMs);
    } catch {
      this.mode = "portal-only";
      return false;
    }

    try {
      const [owner] = await bus.call(
        DBUS_SERVICE,
        DBUS_PATH,
        DBUS_INTERFACE,
        "GetNameOwner",
        "s",
        [GNOME_WINDOW_BRIDGE_SERVICE],
        { timeoutMs: this.ipcTimeoutMs },
      );
      if (typeof owner !== "string" || !owner.trim()) {
        bus.close();
        this.mode = "portal-only";
        return false;
      }

      this.bus = bus;
      this.started = true;
      this.mode = "native-compositor";
      await this.setCompanionLayer(true, true).catch(() => false);
      await this.pollActiveWindow("init");

      if (this.pollIntervalMs > 0 && this.running) {
        this.pollTimer = setInterval(() => {
          if (!this.running) return;
          void this.pollActiveWindow("active");
        }, this.pollIntervalMs);
        this.pollTimer.unref();
      }
      return true;
    } catch {
      bus.close();
      this.bus = null;
      this.started = false;
      this.mode = "portal-only";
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
    void this.pollActiveWindow("active");
  }

  async setCompanionLayer(keepAbove: boolean, skipTaskbar: boolean): Promise<boolean> {
    if (!this.bus || this.stopping) return false;
    try {
      const [applied] = await this.bus.call(
        GNOME_WINDOW_BRIDGE_SERVICE,
        GNOME_WINDOW_BRIDGE_PATH,
        GNOME_WINDOW_BRIDGE_INTERFACE,
        "SetCompanionLayer",
        "bb",
        [Boolean(keepAbove), Boolean(skipTaskbar)],
        { timeoutMs: this.ipcTimeoutMs },
      );
      return applied === true;
    } catch {
      return false;
    }
  }

  async stop(restoreTo?: { x: number; y: number } | null): Promise<void> {
    if (!this.started && !this.bus && !this.pollTimer) return;
    this.stopping = true;
    this.started = false;
    this.queuedMove = null;
    this.stopPollTimer();

    const bus = this.bus;
    if (bus && restoreTo) {
      const nx = validateBoundedCoordinate(restoreTo.x);
      const ny = validateBoundedCoordinate(restoreTo.y);
      if (nx !== null && ny !== null) {
        await bus
          .call(
            GNOME_WINDOW_BRIDGE_SERVICE,
            GNOME_WINDOW_BRIDGE_PATH,
            GNOME_WINDOW_BRIDGE_INTERFACE,
            "MoveCompanionWindow",
            "ii",
            [nx, ny],
            { timeoutMs: Math.min(this.ipcTimeoutMs, 600) },
          )
          .catch(() => undefined);
      }
    }

    this.bus = null;
    if (bus) {
      bus.close();
    }
  }

  private async pollActiveWindow(eventType: WaylandCompositorEvent["type"]): Promise<void> {
    if (!this.bus || this.stopping) return;
    try {
      const [rawJson] = await this.bus.call(
        GNOME_WINDOW_BRIDGE_SERVICE,
        GNOME_WINDOW_BRIDGE_PATH,
        GNOME_WINDOW_BRIDGE_INTERFACE,
        "GetActiveWindow",
        "",
        [],
        { timeoutMs: this.ipcTimeoutMs },
      );
      if (this.stopping || typeof rawJson !== "string") return;
      const parsed = parseGnomeActivePayload(rawJson);
      if (!parsed) return;

      const snapshotKey = JSON.stringify({
        active: parsed.active,
        companionRect: parsed.companionRect,
        cursor: parsed.cursor,
        userDragging: parsed.userDragging,
      });
      if (eventType !== "init" && snapshotKey === this.lastSnapshotKey) {
        return;
      }
      this.lastSnapshotKey = snapshotKey;

      this.options.onEvent({
        type: eventType,
        companionRect: parsed.companionRect,
        userDragging: parsed.userDragging,
        cursor: parsed.cursor,
        displays: parsed.displays,
        desktopSize: parsed.desktopSize,
        active: parsed.active,
      });
    } catch {
      // Extension unloaded or session bus closed -> degrade quietly to portal-only.
      this.stopPollTimer();
      this.started = false;
      this.mode = "portal-only";
      if (this.bus) {
        this.bus.close();
        this.bus = null;
      }
    }
  }

  private async drainMoveQueue(): Promise<void> {
    if (this.moveInFlight || !this.running) return;
    this.moveInFlight = true;
    try {
      while (this.queuedMove && this.running && this.bus) {
        const next = this.queuedMove;
        this.queuedMove = null;
        await this.bus
          .call(
            GNOME_WINDOW_BRIDGE_SERVICE,
            GNOME_WINDOW_BRIDGE_PATH,
            GNOME_WINDOW_BRIDGE_INTERFACE,
            "MoveCompanionWindow",
            "ii",
            [next.x, next.y],
            { timeoutMs: this.ipcTimeoutMs },
          )
          .catch(() => undefined);
      }
    } finally {
      this.moveInFlight = false;
    }
  }

  private stopPollTimer(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
