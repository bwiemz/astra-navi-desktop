import { ipcMain } from "electron";
import type {
  IdeBridgeServer,
  IdeConnectedClientView,
  IdeCursorResponse,
  IdeDiagnosticsResponse,
  IdeDiagnosticSeverity,
  IdeTestRunResult,
} from "../core/ideBridge.ts";
import type { IdeCanOpenAnswer, IdeOpenAnswer } from "../shared/ipc.ts";
import { DETAIL_JUMPS_MAX, type DetailJumps, UNKNOWN_JUMP } from "./detailJumps.ts";

/**
 * Trusted-window IPC wiring for Astra Navi's local IDE Bridge.
 *
 * Exposes read-only bridge status, workspace-contained live diagnostics, cursor symbol
 * context, and user-initiated test execution. Never exposes the bridge bearer token to
 * renderer processes. Her own window may also ask about and open the jumps under her cards, by id.
 */

export interface IdeBridgeStatusView {
  running: boolean;
  port: number | null;
  clients: IdeConnectedClientView[];
  workspaces: string[];
}

export interface IdeBridgeIpcDeps {
  bridge(): IdeBridgeServer | null;
  workspaceDir(): string;
  fromTrustedWindow(event: Electron.IpcMainInvokeEvent): boolean;
  /** Her own window: the only one the two jump channels answer (8B-3b). */
  fromMainWindow(event: Electron.IpcMainInvokeEvent): boolean;
  /** The jump ids desktop main issued for the cards under her replies. */
  jumps: DetailJumps;
}

const VALID_SEVERITIES = new Set<IdeDiagnosticSeverity>(["error", "warning", "info", "hint"]);

function strField(raw: unknown, key: string, max = 512): string | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const val = (raw as Record<string, unknown>)[key];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > max) return undefined;
  return trimmed;
}

/** Longer than any id `DetailJumps` issues. */
const MAX_JUMP_ID_CHARS = 64;

function isJumpId(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length > 0 && raw.length <= MAX_JUMP_ID_CHARS;
}

function numField(raw: unknown, key: string): number | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const val = (raw as Record<string, unknown>)[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

export function registerIdeBridgeIpc(deps: IdeBridgeIpcDeps): void {
  const assertTrusted = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.fromTrustedWindow(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  ipcMain.handle("ide-bridge:status", (event): IdeBridgeStatusView => {
    assertTrusted(event);
    const bridge = deps.bridge();
    if (!bridge || !bridge.isRunning()) {
      return { running: false, port: null, clients: [], workspaces: [] };
    }
    return {
      running: true,
      port: bridge.port,
      clients: bridge.listClients(),
      workspaces: bridge.listWorkspaces(),
    };
  });

  ipcMain.handle(
    "ide-bridge:diagnostics",
    async (event, raw: unknown = {}): Promise<IdeDiagnosticsResponse> => {
      assertTrusted(event);
      const bridge = deps.bridge();
      if (!bridge || !bridge.isRunning()) {
        return {
          ok: false,
          diagnostics: [],
          total: 0,
          errors: 0,
          warnings: 0,
          info: 0,
          hints: 0,
          source: "none",
          reason: "IDE Bridge is not running.",
        };
      }
      const file = strField(raw, "file", 1024);
      const sevRaw = strField(raw, "severity", 16) as IdeDiagnosticSeverity | undefined;
      const severity = sevRaw && VALID_SEVERITIES.has(sevRaw) ? sevRaw : undefined;
      return bridge.getDiagnostics({
        workspace: deps.workspaceDir(),
        ...(file ? { file } : {}),
        ...(severity ? { severity } : {}),
      });
    },
  );

  ipcMain.handle("ide-bridge:cursor", async (event): Promise<IdeCursorResponse> => {
    assertTrusted(event);
    const bridge = deps.bridge();
    if (!bridge || !bridge.isRunning()) {
      return {
        ok: false,
        cursor: null,
        source: "none",
        reason: "IDE Bridge is not running.",
      };
    }
    return bridge.getCursorContext({
      workspace: deps.workspaceDir(),
      includeHover: true,
      includeDefinitions: true,
    });
  });

  ipcMain.handle(
    "ide-bridge:run-tests",
    async (event, raw: unknown = {}): Promise<IdeTestRunResult> => {
      assertTrusted(event);
      const bridge = deps.bridge();
      if (!bridge || !bridge.isRunning()) {
        return {
          ok: false,
          runner: "none",
          exitCode: -1,
          passed: 0,
          failed: 0,
          skipped: 0,
          durationMs: 0,
          failures: [],
          output: "",
          summary: "IDE Bridge is not running.",
          via: "direct",
        };
      }
      const target = strField(raw, "target", 260);
      const filter = strField(raw, "filter", 200);
      const command = strField(raw, "command", 200);
      const timeoutMs = numField(raw, "timeoutMs");
      return bridge.runTests({
        workspace: deps.workspaceDir(),
        ...(target ? { target } : {}),
        ...(filter ? { filter } : {}),
        ...(command ? { command } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    },
  );

  // The two jump channels answer her own window only, each checking for itself.
  ipcMain.handle("ide-bridge:can-open", (event, raw: unknown): IdeCanOpenAnswer => {
    if (!deps.fromMainWindow(event)) throw new Error("Not allowed from here.");
    const ids =
      Array.isArray(raw) && raw.length <= DETAIL_JUMPS_MAX && raw.every(isJumpId) ? raw : null;
    return ids ? deps.jumps.canOpen(ids) : {};
  });

  ipcMain.handle(
    "ide-bridge:open-location",
    async (event, raw: unknown): Promise<IdeOpenAnswer> => {
      if (!deps.fromMainWindow(event)) throw new Error("Not allowed from here.");
      return isJumpId(raw) ? deps.jumps.open(raw) : { ok: false, reason: UNKNOWN_JUMP };
    },
  );
}
