import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Config, ConfigStore } from "../../core/config.ts";
import {
  deleteDraftFile,
  describeFasterReplies,
  draftForBrain,
  draftLeftBy,
  serverKnowsDraft,
  type DraftForBrain,
  type FasterRepliesFacts,
  type FasterRepliesServer,
  type FasterRepliesStatus,
} from "../../core/fasterReplies.ts";
import {
  probeLlamaServerCapabilities,
  type ManagedLlamaServerBackend,
} from "../../core/llamaServerBackend.ts";
import { draftMayRunFrom } from "../../core/llamaServerBackend/speculativeAndBatch.ts";
import type { UnusedDraft } from "../../core/llamaServerBackend/types.ts";
import { downloadModelResumable, probeDiskSpace } from "../../core/modelBundle.ts";
import type { PinnedSpeculativeDraftAsset } from "../../core/models.ts";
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
  /** The files of the brain in `brainPath` were deleted: its helper goes too, unless still used. */
  brainRemoved(brainPath: string): Promise<void>;
  /** Stops a download; what it fetched is kept, and a later yes goes on from there. */
  dispose(): Promise<void>;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

interface Download {
  readonly draft: PinnedSpeculativeDraftAsset;
  readonly abort: AbortController;
  percent: number;
  failure: string | null;
  done: Promise<void>;
}

export function createFasterReplies(deps: FasterRepliesDeps): FasterRepliesController {
  const dir = modelsDir(deps.dataPath);
  /** The download that runs or, once it failed, how the last one ended. */
  let download: Download | null = null;
  const running = (): Download | null => (download?.failure === null ? download : null);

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
    const serverNow = deps.getServer()?.status() ?? null;
    const disk = await probeDiskSpace(dir, found?.draft.sizeBytes ?? 0);
    return describeFasterReplies({
      server,
      draft: found?.draft ?? null,
      draftOnDisk: found?.onDisk ?? false,
      neededVramGb: found?.neededVramGb ?? null,
      fitsCard: found?.fitsCard ?? false,
      totalVramBytes,
      folderAllowed: found !== null && draftMayRunFrom(found.path),
      serverKnowsDraft: found !== null && serverKnowsDraft(found.draft, caps),
      choice: draftChoice(managed),
      running: serverNow?.running
        ? {
            specType: serverNow.activeSpecType ?? null,
            draftPath: serverNow.activeDraftModelPath ?? null,
          }
        : null,
      unused: found ? whyUnused(found.path, serverNow?.unusedDraft ?? null) : null,
      download: downloadFacts(found?.draft ?? null),
      handsOff: cfg.handsOff,
      offline: deps.isOffline(),
      disk,
    });
  }

  function downloadFacts(shown: PinnedSpeculativeDraftAsset | null): FasterRepliesFacts["download"] {
    if (download === null) return null;
    const { draft, percent, failure } = download;
    if (failure === null) return { draft, percent };
    return draft.id === shown?.id ? { failure } : null;
  }

  async function currentDraft(): Promise<DraftForBrain | null> {
    const { modelPath } = serverFor(deps.config.value);
    return modelPath ? draftForBrain(modelPath, dir, await deps.totalVramBytes()) : null;
  }

  async function allow(
    id: string,
    options: { wait?: boolean } = {},
  ): Promise<FasterRepliesStatus> {
    const other = running();
    if (other !== null && other.draft.id !== id) {
      throw new Error(
        "The helper of another brain is still downloading. Stop it, or try again after that.",
      );
    }
    const now = await status();
    if (now.id !== id) {
      throw new Error("Her brain has changed since this was offered. Look at the offer again.");
    }
    if (now.state === "offered" || now.state === "failed") {
      if (now.blocked !== null) throw new Error(now.blocked);
      const found = await currentDraft();
      // Another yes may have started one while this one looked.
      if (running() === null && found?.draft.id === id) start(found);
    } else if (now.state === "off") {
      throw new Error(now.detail);
    }
    if (options.wait) await download?.done;
    return status();
  }

  function start(found: DraftForBrain): void {
    const { draft, path } = found;
    const run: Download = {
      draft,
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
    // A download may belong to a brain she had before: it can be stopped all the same.
    const draft = download?.draft.id === id ? download.draft : (await currentDraft())?.draft;
    if (draft?.id !== id) {
      throw new Error("Her brain has changed since this was shown. Look at it again.");
    }
    await discard(draft);
    return status();
  }

  async function discard(draft: PinnedSpeculativeDraftAsset): Promise<void> {
    const run = download?.draft.id === draft.id ? download : null;
    if (run) {
      run.abort.abort();
      await run.done;
      if (download === run) download = null;
    }
    const path = join(dir, draft.fileName);
    await stopUsing(path);
    await deleteDraftFile(path);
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

  async function brainRemoved(brainPath: string): Promise<void> {
    const cfg = deps.config.value;
    const managed = cfg.inference.managedLlamaServer;
    const draft = draftLeftBy(brainPath, dir, {
      brains: [
        deps.serverChoice(cfg).modelPath ?? "",
        managed?.modelPath ?? "",
        ...cfg.customBrain.models.map((model) => model.localPath ?? ""),
      ],
      draftPath: managed?.draftModelPath?.trim() ?? "",
    });
    if (!draft) return;
    try {
      await discard(draft);
    } catch (error) {
      console.warn(`[models] kept ${draft.fileName}:`, error instanceof Error ? error.message : error);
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
    brainRemoved,
    dispose,
    buildRpcHandlers: () => ({
      "model.faster.status": () => status(),
      "model.faster.allow": (params) => allow(idFrom("model.faster.allow", params)),
      "model.faster.remove": (params) => remove(idFrom("model.faster.remove", params)),
    }),
  };
}

/** What her server says about leaving out this helper, unless that was about another file. */
function whyUnused(path: string, unused: UnusedDraft | null): UnusedDraft["why"] | null {
  if (!unused || basename(unused.draftPath) !== basename(path)) return null;
  const writtenAtMs = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null;
  return unused.why === "damaged" && unused.writtenAtMs !== writtenAtMs ? null : unused.why;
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
