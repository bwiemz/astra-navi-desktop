import { askBrainDownload } from "../../core/engine/brainDownloads.ts";
import type { LocalEngine } from "../../core/engine.ts";
import { BRAIN_DOWNLOAD_ACTIONS } from "../../shared/brainDownload.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/** `model.brain.*`: the download of her brain, for the command line and an attached app. */
export function buildBrainDownloadRpcHandlers(
  getEngine: () => LocalEngine | null,
): Record<string, DaemonRpcHandler> {
  return Object.fromEntries(
    BRAIN_DOWNLOAD_ACTIONS.map((action): [string, DaemonRpcHandler] => [
      `model.brain.${action}`,
      (params) => {
        const engine = getEngine();
        if (!engine) throw new Error("Her engine is not running.");
        const { tier, sooner } = params;
        return askBrainDownload(engine, action, {
          ...(typeof tier === "string" ? { tier } : {}),
          sooner: sooner === true,
        });
      },
    ]),
  );
}
