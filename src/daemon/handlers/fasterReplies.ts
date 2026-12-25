import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import type { Config, ConfigStore } from "../../core/config.ts";
import {
  deleteDraftFile,
  describeFasterReplies,
  draftForBrain,
  draftsWithoutBrain,
  serverKnowsDraft,
  type DraftForBrain,
  type FasterRepliesServer,
  type FasterRepliesStatus,
} from "../../core/fasterReplies.ts";
import {
  probeLlamaServerCapabilities,
  type ManagedLlamaServerBackend,
} from "../../core/llamaServerBackend.ts";
import { downloadModelResumable, probeDiskSpace } from "../../core/modelBundle.ts";
import { modelsDir } from "../../core/paths.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

export interface FasterRepliesDeps {
  config: ConfigStore;
  dataPath: string;
  fetchImpl?: typeof fetch;
  /** What the managed server would run with these settings, found the way it finds it. */
  serverChoice(cfg: Config): {
    useManaged: boolean;
    binaryPath: string | null;
    modelPath: string | null;
  };
  getServer(): ManagedLlamaServerBackend | null;
  isStandInActive(): boolean;
  isTurnActive(): boolean;
  isOffline(): boolean;
  /** The card's memory once it was read; null with no card. */
  totalVramBytes(): Promise<number | null>;
  probeCapabilities?: typeof probeLlamaServerCapabilities;
  download?: typeof downloadModelResumable;
}

export interface FasterRepliesController {
  status(): Promise<FasterRepliesStatus>;
  /** The owner's yes to fetching the helper named `id`; the download goes on in the background. */
  allow(id: string, options?: { wait?: boolean }): Promise<FasterRepliesStatus>;
  /** Stops its download, or deletes its file. */
  remove(id: string): Promise<FasterRepliesStatus>;
  /** Deletes the helpers whose brain is no longer on this computer. */
  removeWithoutBrain(): Promise<void>;
  /** Stops a download; what it fetched is kept, and a later yes goes on from there. */
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

interface Download {
  readonly id: string;
  readonly path: string;
  readonly abort: AbortController;
  percent: number;
  failure: string | null;
  done: Promise<void>;
}

export function createFasterReplies(deps: FasterRepliesDeps): FasterRepliesController {
  const dir = modelsDir(deps.dataPath);
  /** The download that runs or, once it failed, how the last one ended. */
  let download: Download | null = null;

  function serverFor(cfg: Config): {
    server: FasterRepliesServer;
    binaryPath: string | null;
    modelPath: string | null;
  } {
    const choice = deps.serverChoice(cfg);
    const { inference } = cfg;
    const is = (server: FasterRepliesServer): ReturnType<typeof serverFor> => ({
      server,
      binaryPath: choice.binaryPath,
      modelPath: choice.modelPath,
    });
    if (inference.provider !== "local") return is("other-provider");
    if (
      inference.localEngine === "node-llama-cpp" ||
      (inference.localEngine === undefined && inference.managedLlamaServer?.enabled === false)
    ) {
      return is("built-in-engine");
    }
    if (!choice.binaryPath) return is("no-program");
    if (!choice.modelPath) {
      return is(cfg.brain.startsWith("custom:") ? "added-brain" : "unnamed-brain");
    }
    if (!choice.useManaged || !existsSync(choice.modelPath)) return is("no-brain-file");
    return is(deps.isStandInActive() ? "stand-in" : "own-server");
  }

  async function status(): Promise<FasterRepliesStatus> {
    const cfg = deps.config.value;
    const { server, binaryPath, modelPath } = serverFor(cfg);
    const totalVramBytes = await deps.totalVramBytes();
    const found = modelPath ? draftForBrain(modelPath, dir, totalVramBytes) : null;
    const managed = cfg.inference.managedLlamaServer;
    const caps =
      found && binaryPath && server === "own-server"
        ? await (deps.probeCapabilities ?? probeLlamaServerCapabilities)(binaryPath)
        : null;
    const running = deps.getServer()?.status() ?? null;
    const own = found && download?.id === found.draft.id ? download : null;
    const disk = await probeDiskSpace(dir, found?.draft.sizeBytes ?? 0);
    return describeFasterReplies({
      server,
      draft: found?.draft ?? null,
      draftOnDisk: found?.onDisk ?? false,
      neededVramGb: found?.neededVramGb ?? null,
      fitsCard: found?.fitsCard ?? false,
      totalVramBytes,
      serverKnowsDraft: found !== null && serverKnowsDraft(found.draft, caps),
      choice: draftChoice(managed),
      running: running?.running
        ? {
            specType: running.activeSpecType ?? null,
            draftPath: running.activeDraftModelPath ?? null,
          }
        : null,
      download: own
        ? own.failure === null
          ? { percent: own.percent }
          : { failure: own.failure }
        : null,
      handsOff: cfg.handsOff,
      offline: deps.isOffline(),
      disk,
    });
  }

  async function currentDraft(): Promise<DraftForBrain | null> {
    const { modelPath } = serverFor(deps.config.value);
    return modelPath ? draftForBrain(modelPath, dir, await deps.totalVramBytes()) : null;
  }

  async function allow(
    id: string,
    options: { wait?: boolean } = {},
  ): Promise<FasterRepliesStatus> {
    const now = await status();
    if (now.id !== id) {
      throw new Error("Her brain has changed since this was offered. Look at the offer again.");
    }
    if (now.state === "offered" || now.state === "failed") {
      if (now.blocked !== null) throw new Error(now.blocked);
      const found = await currentDraft();
      if (download !== null && download.failure === null) {
        if (download.id !== id) {
          throw new Error("The helper of another brain is still downloading. Try again after that.");
        }
      } else if (found?.draft.id === id) {
        start(found);
      }
    } else if (now.state === "off") {
      throw new Error(now.detail);
    }
    if (options.wait) await download?.done;
    return status();
  }

  function start(found: DraftForBrain): void {
    const { draft, path } = found;
    const run: Download = {
      id: draft.id,
      path,
      abort: new AbortController(),
      percent: 0,
      failure: null,
      done: Promise.resolve(),
    };
    download = run;
    run.done = (deps.download ?? downloadModelResumable)({
      url: draft.url,
      destPath: path,
      expectedSizeBytes: draft.sizeBytes,
      expectedSha256: draft.sha256,
      signal: run.abort.signal,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      onProgress: ({ received }) => {
        run.percent = Math.min(99, Math.floor((received / draft.sizeBytes) * 100));
        if (deps.config.value.handsOff) run.abort.abort(new Error("Hands-Off was switched on."));
        else if (deps.isOffline()) run.abort.abort(new Error("She went offline."));
      },
    }).then(
      () => {
        if (download === run) download = null;
      },
      (error: unknown) => {
        const reason: unknown = run.abort.signal.aborted ? run.abort.signal.reason : error;
        run.failure = reason instanceof Error ? reason.message : String(reason);
      },
    );
  }

  async function remove(id: string): Promise<FasterRepliesStatus> {
    const found = await currentDraft();
    if (found?.draft.id !== id) {
      throw new Error("Her brain has changed since this was shown. Look at it again.");
    }
    if (download?.id === id) {
      download.abort.abort();
      await download.done;
      download = null;
    }
    await stopUsing(found.path);
    await deleteDraftFile(found.path);
    return status();
  }

  /** A server that runs with the file has it open: Windows would refuse to delete it. */
  async function stopUsing(path: string): Promise<void> {
    const server = deps.getServer();
    const now = server?.status();
    if (!server || !now?.running || !now.activeDraftModelPath) return;
    if (basename(now.activeDraftModelPath) !== basename(path)) return;
    if (deps.isTurnActive() || (now.activeTurns ?? 0) > 0) {
      throw new Error("She is answering right now. Try again in a moment.");
    }
    await server.stop();
  }

  async function removeWithoutBrain(): Promise<void> {
    const cfg = deps.config.value;
    const elsewhere = [
      cfg.inference.managedLlamaServer?.modelPath ?? "",
      ...cfg.customBrain.models.map((model) => model.localPath ?? ""),
    ];
    for (const draft of draftsWithoutBrain(dir, elsewhere)) {
      const path = join(dir, draft.fileName);
      try {
        await stopUsing(path);
        await deleteDraftFile(path);
      } catch (error) {
        console.warn(`[models] kept ${draft.fileName}:`, error instanceof Error ? error.message : error);
      }
    }
  }

  async function dispose(): Promise<void> {
    download?.abort.abort();
    await download?.done;
  }

  function idFrom(method: string, params: Record<string, unknown>): string {
    const id = params["id"];
    if (typeof id !== "string" || id === "") {
      throw new Error(`${method} needs "id": the helper model.faster.status names.`);
    }
    return id;
  }

  return {
    status,
    allow,
    remove,
    removeWithoutBrain,
    dispose,
    buildRpcHandlers: () => ({
      "model.faster.status": () => status(),
      "model.faster.allow": (params) => allow(idFrom("model.faster.allow", params)),
      "model.faster.remove": (params) => remove(idFrom("model.faster.remove", params)),
    }),
  };
}

function draftChoice(
  managed: Config["inference"]["managedLlamaServer"],
): "auto" | "off" | "own" {
  if (!managed) return "auto";
  if (managed.speculativeMode === "none") return "off";
  const byHand =
    managed.enableMtp ||
    Boolean(managed.draftModelPath?.trim()) ||
    (managed.speculativeMode !== undefined && managed.speculativeMode !== "auto");
  return byHand ? "own" : "auto";
}
