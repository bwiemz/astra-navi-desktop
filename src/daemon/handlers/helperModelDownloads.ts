import { join } from "node:path";
import type { ConfigStore } from "../../core/config.ts";
import {
  LocalEmbedder,
  RECALL_MODEL_NAME,
  RECALL_MODEL_SIZE_MB,
  type EmbedderStatus,
} from "../../core/embedder.ts";
import { downloadHelperModel } from "../../core/helperModelDownload.ts";
import {
  aboutSize,
  describeHelperModel,
  HELPER_MODEL_KEYS,
  HELPER_MODELS,
  helperDownloadCommand,
  helperModelSizeMb,
  type HelperModelDirs,
  type HelperModelKey,
  type HelperModelProgress,
  type HelperModelStatus,
  type MayDownloadHelper,
} from "../../core/helperModels.ts";
import { modelsDir } from "../../core/paths.ts";
import type { Recall } from "../../core/recall.ts";

/**
 * The small models beside her brain (recall, hearing, voice): what is there, and fetching them
 * once he said yes.
 */

/** Whether her notes are found by meaning (the recall model) or by their words only. */
export interface RecallModelStatus {
  model: string;
  sizeMb: number;
  /** The user's yes to fetching it from Hugging Face. */
  downloadAllowed: boolean;
  onDisk: boolean;
  state: EmbedderStatus;
  matching: "meaning" | "words";
  detail: string;
}

export interface HelperModelDownloadDeps {
  config: ConfigStore;
  dataPath: string;
  getRecall: () => Recall | null;
  showNotice: (text: string) => void;
}

export interface HelperModelDownloads {
  mayDownloadHelper: MayDownloadHelper;
  recallModelStatus(): RecallModelStatus;
  allowRecallModelDownload(options?: { wait?: boolean }): Promise<RecallModelStatus>;
  helperModelStatus(): HelperModelStatus[];
  allowHelperModelDownload(
    keys: readonly HelperModelKey[],
    options?: { wait?: boolean },
  ): Promise<HelperModelStatus[]>;
  noteHelperModelsNeeded(what: string, keys: readonly HelperModelKey[]): void;
}

export function createHelperModelDownloads(deps: HelperModelDownloadDeps): HelperModelDownloads {
  const helperDownloads = new Map<HelperModelKey, HelperModelProgress>();
  const helperNoticesShown = new Set<HelperModelKey>();

  const mayDownloadHelper: MayDownloadHelper = (key) => deps.config.value.helperModels[key] === true;

  function helperModelDirs(): HelperModelDirs {
    const models = modelsDir(deps.dataPath);
    return { hub: join(models, "speech"), pythonVoice: join(models, "voice-hf") };
  }

  function helperProgress(key: HelperModelKey): HelperModelProgress | undefined {
    const embedder = key === "recall" ? deps.getRecall()?.embedder : undefined;
    if (embedder instanceof LocalEmbedder) {
      return { downloading: embedder.status() === "downloading", failure: embedder.lastFailure() };
    }
    return helperDownloads.get(key);
  }

  async function fetchRecallModel(): Promise<void> {
    const recall = deps.getRecall();
    const embedder = recall?.embedder;
    if (embedder instanceof LocalEmbedder) await embedder.prepare();
    await recall?.warm();
  }

  function recallModelStatus(): RecallModelStatus {
    const embedder = deps.getRecall()?.embedder;
    const local = embedder instanceof LocalEmbedder ? embedder : null;
    const state: EmbedderStatus = embedder?.status?.() ?? "unavailable";
    const downloadAllowed = deps.config.value.helperModels.recall;
    const usual =
      state === "ready"
        ? "Notes are found by meaning."
        : state === "downloading"
          ? "The recall model is loading (the first time, downloading); notes are found by their words meanwhile."
          : state === "not-downloaded"
            ? `The recall model is not on this computer and has not been allowed to download, so notes are found by their words only. Allow it (about ${RECALL_MODEL_SIZE_MB} MB from Hugging Face) with \`astra models recall download\` or in Settings.`
            : downloadAllowed
              ? "The recall model is not loaded yet; it loads (or downloads) the next time she looks something up."
              : "The recall model is on this computer and loads the next time she looks something up.";
    const failure = state === "unavailable" ? (embedder?.lastFailure?.() ?? null) : null;
    const detail =
      failure === null
        ? usual
        : `The recall model could not be loaded (${failure}), so notes are found by their words. Try again with \`astra models recall download\` or in Settings.`;
    return {
      model: RECALL_MODEL_NAME,
      sizeMb: RECALL_MODEL_SIZE_MB,
      downloadAllowed,
      onDisk: local?.isOnDisk() ?? false,
      state,
      matching: state === "ready" ? "meaning" : "words",
      detail,
    };
  }

  async function allowRecallModelDownload(
    options: { wait?: boolean } = {},
  ): Promise<RecallModelStatus> {
    await deps.config.update({
      helperModels: { ...deps.config.value.helperModels, recall: true },
    });
    const fetching = fetchRecallModel();
    if (options.wait) {
      try {
        await fetching;
      } catch (error) {
        return {
          ...recallModelStatus(),
          detail: `Downloading the recall model failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    } else {
      fetching.catch((error: unknown) => {
        console.warn("[recall] could not fetch the recall model:", error);
      });
    }
    return recallModelStatus();
  }

  function helperModelStatus(): HelperModelStatus[] {
    const dirs = helperModelDirs();
    const allowed = deps.config.value.helperModels;
    return HELPER_MODEL_KEYS.map((key) =>
      describeHelperModel(key, allowed[key] === true, dirs, helperProgress(key)),
    );
  }

  async function allowHelperModelDownload(
    keys: readonly HelperModelKey[],
    options: { wait?: boolean } = {},
  ): Promise<HelperModelStatus[]> {
    const wanted = [...new Set(keys)];
    if (wanted.length === 0) return helperModelStatus();
    await deps.config.update({
      helperModels: {
        ...deps.config.value.helperModels,
        ...Object.fromEntries(wanted.map((key) => [key, true])),
      },
    });
    const hub = helperModelDirs().hub;
    const runs = wanted
      .filter((key) => helperDownloads.get(key)?.downloading !== true)
      .map((key) => {
        helperDownloads.set(key, { downloading: true, failure: null });
        const run = key === "recall" ? fetchRecallModel() : downloadHelperModel(key, hub);
        return run.then(
          () => {
            helperDownloads.set(key, { downloading: false, failure: null });
          },
          (error: unknown) => {
            const failure = error instanceof Error ? error.message : String(error);
            helperDownloads.set(key, { downloading: false, failure });
            console.warn(`[models] could not fetch ${HELPER_MODELS[key].name}:`, error);
          },
        );
      });
    if (options.wait) await Promise.all(runs);
    return helperModelStatus();
  }

  function noteHelperModelsNeeded(what: string, keys: readonly HelperModelKey[]): void {
    const raised = deps.config.value.alertsRaised;
    const fresh = keys.filter(
      (key) => !helperNoticesShown.has(key) && raised[`helper-model:${key}`] === undefined,
    );
    if (fresh.length === 0) return;
    const now = Date.now();
    for (const key of fresh) helperNoticesShown.add(key);
    void deps.config
      .update({
        alertsRaised: {
          ...deps.config.value.alertsRaised,
          ...Object.fromEntries(fresh.map((key) => [`helper-model:${key}`, now])),
        },
      })
      .catch(() => undefined);
    const megabytes = fresh.reduce((sum, key) => sum + helperModelSizeMb(key), 0);
    const names = fresh.map((key) => HELPER_MODELS[key].name).join(" and ");
    deps.showNotice(
      `${what} needs a one-time download of ${aboutSize(megabytes)} from Hugging Face ` +
        `(${names}). Allow it in Settings under "Helper models", or run ` +
        `\`${helperDownloadCommand(fresh)}\`.`,
    );
  }

  return {
    mayDownloadHelper,
    recallModelStatus,
    allowRecallModelDownload,
    helperModelStatus,
    allowHelperModelDownload,
    noteHelperModelsNeeded,
  };
}
