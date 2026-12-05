import { ipcMain } from "electron";
import type {
  PluginConnectionActionResult,
  PluginConnectionRef,
  PluginConnectionSaveInput,
  PluginConnectionsReply,
  PluginConnectionsView,
} from "../shared/pluginConnections.ts";

/**
 * Settings-window IPC for plugin connections: the addresses (and tokens) the user gives a
 * plugin, and approving a plugin with everything it can reach shown.
 *
 * Only the Settings window may call these, never her chat window or the model. A token goes
 * one way: from the password field to the daemon, which keeps it sealed with the other
 * settings secrets. No reply carries it back (`secretSet` says only whether one is saved),
 * and nothing here logs what it is given. Addresses are checked by the daemon with the rules
 * the plugin network broker enforces, so the page cannot save what a run would be refused.
 */

/** The part of the daemon these handlers use. */
export interface PluginConnectionsHost {
  pluginConnectionsView(): Promise<PluginConnectionsView>;
  savePluginConnection(input: PluginConnectionSaveInput): Promise<PluginConnectionActionResult>;
  removePluginConnection(input: PluginConnectionRef): Promise<PluginConnectionActionResult>;
  testPluginConnection(input: PluginConnectionRef): Promise<PluginConnectionActionResult>;
  approvePlugin(
    pluginId: string,
    fingerprint?: string,
  ): Promise<{ ok: boolean; message: string; fingerprint?: string }>;
  revokePlugin(pluginId: string): Promise<{ ok: boolean; message: string }>;
}

export interface PluginConnectionsIpcDeps {
  /** The running daemon, or null while it is still starting. */
  plugins(): PluginConnectionsHost | null;
  fromSettingsWindow(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean;
}

const NOT_READY = "She is still starting, so plugins cannot be changed yet. Try again in a moment.";
const EMPTY_VIEW: PluginConnectionsView = { plugins: [], offline: false };

const MAX_SECRET = 4000;
const MAX_ADDRESS = 300;
const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/;

/** One field of what the page sent, whatever it is. */
function field(raw: unknown, name: string): unknown {
  return typeof raw === "object" && raw !== null
    ? (raw as Record<string, unknown>)[name]
    : undefined;
}

/** A string field of what the page sent, trimmed; anything else (or too long) is "". */
function text(raw: unknown, name: string, max: number): string {
  const value = field(raw, name);
  return typeof value === "string" && value.length <= max ? value.trim() : "";
}

function refOf(raw: unknown): PluginConnectionRef {
  const address = text(raw, "address", MAX_ADDRESS);
  return {
    pluginId: text(raw, "pluginId", 64),
    key: text(raw, "key", 64),
    ...(address ? { address } : {}),
  };
}

export function registerPluginConnectionsIpc(deps: PluginConnectionsIpcDeps): void {
  const fromSettings = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.fromSettingsWindow(event)) throw new Error("Not allowed from here.");
  };
  /** Runs one action and answers with its result and the view as it is afterwards. */
  const reply = async (
    act: (host: PluginConnectionsHost) => Promise<PluginConnectionActionResult>,
  ): Promise<PluginConnectionsReply> => {
    const host = deps.plugins();
    if (!host) return { ok: false, message: NOT_READY, view: EMPTY_VIEW };
    let result: PluginConnectionActionResult;
    try {
      const done = await act(host);
      result = { ok: done.ok, message: done.message };
    } catch (error) {
      result = {
        ok: false,
        message: `That did not work: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    return { ...result, view: await host.pluginConnectionsView() };
  };

  ipcMain.handle("plugins:view", async (event): Promise<PluginConnectionsReply> => {
    fromSettings(event);
    return reply(async () => ({ ok: true, message: "" }));
  });

  ipcMain.handle(
    "plugins:save-connection",
    async (event, raw: unknown): Promise<PluginConnectionsReply> => {
      fromSettings(event);
      // The token is taken as typed (a space at either end can be part of one), and is not
      // kept in anything here once it is handed on.
      const typed = field(raw, "secret");
      const secret = typeof typed === "string" ? typed : "";
      if (secret.length > MAX_SECRET) {
        return reply(async () => ({
          ok: false,
          message: "This token is too long (4,000 characters at most). Check what was pasted.",
        }));
      }
      const address = field(raw, "address");
      if (typeof address === "string" && address.length > MAX_ADDRESS) {
        return reply(async () => ({
          ok: false,
          message: "This address is too long (300 characters at most). Check what was pasted.",
        }));
      }
      const replaces = text(raw, "replaces", MAX_ADDRESS);
      const input: PluginConnectionSaveInput = {
        pluginId: text(raw, "pluginId", 64),
        key: text(raw, "key", 64),
        address: text(raw, "address", MAX_ADDRESS),
        ...(secret ? { secret } : {}),
        ...(field(raw, "clearSecret") === true ? { clearSecret: true } : {}),
        ...(field(raw, "keepAddress") === true ? { keepAddress: true } : {}),
        ...(replaces ? { replaces } : {}),
      };
      return reply((host) => host.savePluginConnection(input));
    },
  );

  ipcMain.handle(
    "plugins:remove-connection",
    async (event, raw: unknown): Promise<PluginConnectionsReply> => {
      fromSettings(event);
      return reply((host) => host.removePluginConnection(refOf(raw)));
    },
  );

  ipcMain.handle(
    "plugins:test-connection",
    async (event, raw: unknown): Promise<PluginConnectionsReply> => {
      fromSettings(event);
      return reply((host) => host.testPluginConnection(refOf(raw)));
    },
  );

  ipcMain.handle(
    "plugins:approve",
    async (event, pluginId: unknown, fingerprint: unknown): Promise<PluginConnectionsReply> => {
      fromSettings(event);
      const id = typeof pluginId === "string" ? pluginId.trim().slice(0, 64) : "";
      const shown = typeof fingerprint === "string" ? fingerprint.trim().slice(0, 64) : "";
      return reply(async (host) => {
        // Approval is for what the page showed: without its fingerprint nothing is approved.
        if (!shown) {
          return {
            ok: false,
            message:
              "Nothing was approved: this page did not say what it showed. Close Settings, open it again, then approve.",
          };
        }
        const done = await host.approvePlugin(id, shown);
        if (done.ok) {
          const { offline } = await host.pluginConnectionsView();
          return {
            ok: true,
            message: offline
              ? "Approved. Offline mode is on, so what it reaches away from this computer waits."
              : "Approved. It can run now.",
          };
        }
        if (done.fingerprint && done.fingerprint !== shown) {
          return {
            ok: false,
            message:
              "Not approved: what this plugin can reach changed after this page showed it. Read it again below, then approve.",
          };
        }
        return { ok: false, message: done.message };
      });
    },
  );

  ipcMain.handle(
    "plugins:turn-off",
    async (event, pluginId: unknown): Promise<PluginConnectionsReply> => {
      fromSettings(event);
      const id = typeof pluginId === "string" ? pluginId.trim() : "";
      return reply(async (host) => {
        if (!PLUGIN_ID.test(id)) {
          return { ok: false, message: "That is not a plugin on this page. Open Settings again." };
        }
        const done = await host.revokePlugin(id);
        return done.ok
          ? {
              ok: true,
              message: "Turned off. Its connections are kept; approve it to use it again.",
            }
          : done;
      });
    },
  );
}
