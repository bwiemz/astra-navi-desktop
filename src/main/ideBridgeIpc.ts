import { ipcMain } from "electron";
import type { IdeBridgeServer } from "../core/ideBridge.ts";
import type { IdeCanOpenAnswer, IdeOpenAnswer } from "../shared/ipc.ts";
import { DETAIL_JUMPS_MAX, type DetailJumps, UNKNOWN_JUMP } from "./detailJumps.ts";

/**
 * Trusted-window IPC wiring for Astra Navi's local IDE Bridge.
 *
 * Her own window may ask about and open the jumps under her cards, by id.
 * Never exposes the bridge bearer token to renderer processes.
 */

export interface IdeBridgeIpcDeps {
  bridge(): IdeBridgeServer | null;
  workspaceDir(): string;
  fromTrustedWindow(event: Electron.IpcMainInvokeEvent): boolean;
  /** Her own window: the only one the two jump channels answer (8B-3b). */
  fromMainWindow(event: Electron.IpcMainInvokeEvent): boolean;
  /** The jump ids desktop main issued for the cards under her replies. */
  jumps: DetailJumps;
}

/** Longer than any id `DetailJumps` issues. */
const MAX_JUMP_ID_CHARS = 64;

function isJumpId(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length > 0 && raw.length <= MAX_JUMP_ID_CHARS;
}

export function registerIdeBridgeIpc(deps: IdeBridgeIpcDeps): void {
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
