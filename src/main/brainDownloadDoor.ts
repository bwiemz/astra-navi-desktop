import { askBrainDownload } from "../core/engine/brainDownloads.ts";
import type { LocalEngine } from "../core/engine.ts";
import {
  comingBrain,
  NO_BRAIN_DOWNLOAD,
  type BrainDownloadAction,
  type BrainDownloadRequest,
  type ComingBrain,
  type ModelDownloadStatusView,
} from "../shared/brainDownload.ts";
import type { BrainEvent } from "../shared/ipc.ts";

/** Shows how the download stands in the settings, in her window and in the tray. */
export function brainDownloadTeller(app: {
  settings: { sendDownloadProgress(now: ModelDownloadStatusView): void };
  getBrainDownloading: () => ComingBrain | null;
  setBrainDownloading: (coming: ComingBrain | null) => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  appState: (showNotice: boolean) => unknown;
  rebuildTrayMenu: () => void;
}): (now: ModelDownloadStatusView) => void {
  let uses: string | undefined;
  return (now) => {
    app.settings.sendDownloadProgress(now);
    const before = app.getBrainDownloading();
    const coming = comingBrain(now);
    app.setBrainDownloading(coming);
    if (coming) {
      app.sendToWindow("brain:event", {
        type: "setup",
        stage: "downloading",
        ...coming,
      } satisfies BrainEvent);
    } else if (before) {
      app.sendToWindow("brain:event", {
        ...before,
        type: "setup",
        stage: now.state === "ready" ? "ready" : "none",
      } satisfies BrainEvent);
    }
    if ((coming === null) !== (before === null)) app.sendToWindow("app:state", app.appState(false));
    // The tray marks the brain she uses, and she may have changed over to the new one.
    if (uses !== undefined && uses !== now.uses) app.rebuildTrayMenu();
    uses = now.uses;
  };
}

/**
 * A brain picked in the tray. Its line there names the download, so one that is not on this PC is
 * fetched, and she changes over to it once it is here.
 */
export async function pickBrain(
  choice: string,
  app: {
    engine: () => LocalEngine | null;
    chooseBrain: (choice: string) => void;
    rebuildTrayMenu: () => void;
  },
): Promise<void> {
  const engine = app.engine();
  if (!engine || (await engine.checkDiskSpaceFor(choice)).alreadyDownloaded) {
    app.chooseBrain(choice);
    return;
  }
  await askBrainDownload(engine, "download", { tier: choice });
  // The menu had marked it already, and she still uses the other one.
  app.rebuildTrayMenu();
}

export type BrainDownloadDoor = (
  action: BrainDownloadAction,
  request?: BrainDownloadRequest,
) => Promise<ModelDownloadStatusView>;

/** Asks about the download of her brain where her engine runs: in this app, or in the daemon. */
export function brainDownloadDoor(deps: {
  engine: () => LocalEngine | null;
  attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
}): BrainDownloadDoor {
  return async (action, request = {}) => {
    const engine = deps.engine();
    if (engine) return askBrainDownload(engine, action, request);
    const daemon = deps.attachedClient?.();
    if (daemon) {
      return daemon.call<ModelDownloadStatusView>(`model.brain.${action}`, { ...request });
    }
    if (action === "status") return NO_BRAIN_DOWNLOAD;
    throw new Error("She is not running yet. Try again in a moment.");
  };
}
