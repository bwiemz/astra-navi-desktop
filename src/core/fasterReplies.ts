import { existsSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { Config } from "./config.ts";
import { aboutSize } from "./helperModels.ts";
import type { LlamaServerCapabilities, UnusedDraft } from "./llamaServerBackend/types.ts";
import {
  BRAIN_MODELS,
  MOE_WORKSTATION_MODELS,
  PINNED_SPECULATIVE_DRAFT_ASSETS,
  resolveSpeculativeDraftForModel,
  ROLLING_MODEL_CATALOG,
  type PinnedSpeculativeDraftAsset,
} from "./models.ts";
import { verifiedMarkerPath } from "./pinnedDigest.ts";

/**
 * "Faster replies": the small helper model (a pinned speculative draft) that belongs to a brain.
 * It writes ahead and the brain checks every word, so what she says stays the same. This module
 * says where that stands in plain words; `daemon/handlers/fasterReplies.ts` carries it out.
 */

/** The kinds made for one brain. The small general models other features share are not offered. */
const OWN_DRAFT_KINDS = ["draft-dflash", "draft-dflash2", "draft-mtp"] as const;

const GIB = 1024 ** 3;

export type FasterRepliesState = "on" | "ready" | "offered" | "downloading" | "failed" | "off";

/** What Settings and `model.faster.status` show. A download that runs is shown before all else. */
export interface FasterRepliesStatus {
  readonly state: FasterRepliesState;
  /** What is so and, when her replies are not faster, why. */
  readonly detail: string;
  /** The helper this is about, which a yes or a removal names; null when there is none. */
  readonly id: string | null;
  /** Size of the download, and of the file once it is here. */
  readonly sizeMb: number | null;
  /** Why the download cannot start now; null when it can. */
  readonly blocked: string | null;
  /** Its file is on this computer. */
  readonly onDisk: boolean;
}

/** Whether her own llama-server writes her replies, or what does. */
export type FasterRepliesServer =
  | "own-server"
  | "other-provider"
  | "built-in-engine"
  | "no-program"
  | "unnamed-brain"
  | "added-brain"
  | "no-brain-file"
  | "stand-in";

export interface FasterRepliesFacts {
  readonly server: FasterRepliesServer;
  readonly draft: PinnedSpeculativeDraftAsset | null;
  readonly draftOnDisk: boolean;
  /** The card's memory the brain and its helper need, in GiB (`draftForBrain`). */
  readonly neededVramGb: number | null;
  readonly fitsCard: boolean;
  readonly totalVramBytes: number | null;
  /** The launcher runs a helper from the folder the brains are in (`draftMayRunFrom`). */
  readonly folderAllowed: boolean;
  /** The server on this computer knows this kind of helper; null while it has not said. */
  readonly serverKnowsDraft: boolean | null;
  /** What the settings file says: left to her, switched off, or set by hand. */
  readonly choice: "auto" | "off" | "own";
  /** The server as it runs now; null while it does not. */
  readonly running: {
    readonly specType: string | null;
    readonly draftPath: string | null;
  } | null;
  /** Why this helper was left out when her brain last started; null when nothing is known. */
  readonly unused: UnusedDraft["why"] | null;
  /** The download that runs, also one for a brain she had before, or how this helper's failed. */
  readonly download:
    | { readonly draft: PinnedSpeculativeDraftAsset; readonly percent: number }
    | { readonly failure: string }
    | null;
  readonly handsOff: boolean;
  readonly offline: boolean;
  /** Free disk space where the brains are kept, and what the download needs with some to spare. */
  readonly disk: { readonly availableBytes: number; readonly requiredBytes: number };
}

export interface DraftForBrain {
  readonly draft: PinnedSpeculativeDraftAsset;
  readonly path: string;
  readonly onDisk: boolean;
  /** The card passes the helper's own floor; a card of 8 GB or less never does. */
  readonly fitsCard: boolean;
  readonly neededVramGb: number;
}

/** Whether the pinned file is here in its full size. Its digest is checked before it is run. */
function wholeFileHere(path: string): boolean {
  const pinned = PINNED_SPECULATIVE_DRAFT_ASSETS.find((a) => a.fileName === basename(path));
  try {
    return statSync(path).size === pinned?.sizeBytes;
  } catch {
    return false;
  }
}

/** The helper made for the brain in `brainPath`, or null when there is none. */
export function draftForBrain(
  brainPath: string,
  modelsDir: string,
  totalVramBytes: number | null,
  fileExists: (path: string) => boolean = wholeFileHere,
): DraftForBrain | null {
  const fileName = basename(brainPath);
  const match = resolveSpeculativeDraftForModel(fileName, modelsDir, null, {
    totalVramBytes,
    requireOnDisk: false,
    allowedSpecTypes: OWN_DRAFT_KINDS,
    fileExists,
  });
  if (!match) return null;
  const brainVramGb = brainModels().find((model) => model.fileName === fileName)?.vramGb ?? 0;
  return {
    draft: match.asset,
    path: match.draftPath,
    onDisk: match.onDisk,
    fitsCard: totalVramBytes !== null && match.fitsVram,
    neededVramGb: Math.max(
      match.asset.minTotalVramGb,
      Math.ceil(brainVramGb + match.asset.vramGb + 1),
    ),
  };
}

function brainModels(): { readonly fileName: string; readonly vramGb: number }[] {
  return [
    ...Object.values(BRAIN_MODELS),
    ...Object.values(MOE_WORKSTATION_MODELS),
    ...ROLLING_MODEL_CATALOG.map((entry) => entry.model),
  ];
}

/** Whether the server's `--help` lists this kind of helper; null when it gave no answer. */
export function serverKnowsDraft(
  draft: Pick<PinnedSpeculativeDraftAsset, "specType">,
  caps: LlamaServerCapabilities | null,
): boolean | null {
  if (caps?.probed === false) return null;
  if (!caps?.supportsSpecType || caps.supportsSpecDraftModel === false) return false;
  switch (draft.specType) {
    case "draft-dflash":
      return caps.supportsDflash === true;
    case "draft-dflash2":
      return caps.supportsDflash2 === true || caps.supportsDflash === true;
    case "draft-mtp":
      return caps.supportsMtp === true;
    default:
      return false;
  }
}

/** What still counts on a helper once a brain was removed. */
export interface DraftUses {
  /** The brains she is set to use: chosen, named in the settings file, or added by the owner. */
  readonly brains: readonly string[];
  /** The helper named in the settings file. */
  readonly draftPath: string;
}

/** What his settings still use. `chosenBrain` is the file of the brain they name, if any. */
export function draftUses(
  cfg: Pick<Config, "inference" | "customBrain">,
  chosenBrain: string | null,
): DraftUses {
  const managed = cfg.inference.managedLlamaServer;
  return {
    brains: [
      chosenBrain ?? "",
      managed?.modelPath ?? "",
      ...cfg.customBrain.models.map((model) => model.localPath ?? ""),
    ],
    draftPath: managed?.draftModelPath?.trim() ?? "",
  };
}

/**
 * The helper that belonged to the removed brain and that nothing else on this computer uses, or
 * null. A brain that is set but not here now (another disk, being downloaded again) still counts.
 */
export function draftLeftBy(
  removedBrain: string,
  modelsDir: string,
  uses: DraftUses,
  fileExists: (path: string) => boolean = existsSync,
): PinnedSpeculativeDraftAsset | null {
  const draftOf = (path: string): PinnedSpeculativeDraftAsset | null =>
    draftForBrain(path, modelsDir, null, () => false)?.draft ?? null;
  const left = draftOf(removedBrain);
  if (!left || basename(uses.draftPath).toLowerCase() === left.fileName.toLowerCase()) return null;
  const others = [
    ...brainModels()
      .map((model) => join(modelsDir, model.fileName))
      .filter((path) => fileExists(path) || fileExists(`${path}.part`)),
    ...uses.brains.filter((path) => resolve(path) !== resolve(removedBrain)),
  ];
  return others.some((path) => draftOf(path)?.id === left.id) ? null : left;
}

/** Deletes a helper's file with what was kept beside it (its check, a part of a download). */
export async function deleteDraftFile(path: string): Promise<void> {
  for (const file of [path, verifiedMarkerPath(path), `${path}.part`]) {
    await rm(file, { force: true });
  }
}

function megabytes(bytes: number): number {
  return Math.round(bytes / 1_000_000);
}

const WHAT_IT_DOES =
  "A small helper model writes ahead and her brain checks every word, so her answers stay the same and come faster.";

const NOT_HER_SERVER: Readonly<Record<Exclude<FasterRepliesServer, "own-server">, string>> = {
  "other-provider": "Off: her replies come from another server, which sets its own speed.",
  "built-in-engine":
    "Off: her brain runs on the built-in engine, which cannot do this. It needs the llama-server engine.",
  "no-program": "Off: this needs the llama-server program, and there is none on this computer.",
  "unnamed-brain":
    'Off: this works with a brain you pick by name, not with "Choose for this computer".',
  "added-brain": "Off: a brain you added yourself runs on the built-in engine, which cannot do this.",
  "no-brain-file": "Off: her brain is not downloaded yet.",
  "stand-in": "Off for now: the built-in engine stands in for llama-server.",
};

const downloadSize = (draft: PinnedSpeculativeDraftAsset): string =>
  `${aboutSize(megabytes(draft.sizeBytes))} from Hugging Face`;

export function describeFasterReplies(facts: FasterRepliesFacts): FasterRepliesStatus {
  const { draft, download } = facts;
  if (download && "percent" in download) {
    const what =
      download.draft.id === draft?.id
        ? "Downloading"
        : "Still downloading the helper model of another brain:";
    return {
      state: "downloading",
      detail: `${what} ${downloadSize(download.draft)}, ${download.percent} % done.`,
      id: download.draft.id,
      sizeMb: megabytes(download.draft.sizeBytes),
      blocked: null,
      onDisk: false,
    };
  }
  const base = {
    id: draft?.id ?? null,
    sizeMb: draft ? megabytes(draft.sizeBytes) : null,
    blocked: null,
    onDisk: facts.draftOnDisk,
  };
  const off = (detail: string): FasterRepliesStatus => ({ ...base, state: "off", detail });

  if (facts.server !== "own-server") return off(NOT_HER_SERVER[facts.server]);
  const runs = facts.running?.specType ?? "none";
  if (facts.choice === "off") return off("Off: it is switched off in the settings file.");
  if (facts.choice === "own") {
    return runs === "none"
      ? off("Off: the settings file chooses a helper by hand, and it is not in use now.")
      : { ...base, state: "on", detail: "On, the way the settings file sets it." };
  }
  if (!draft) {
    return runs.includes("draft-mtp")
      ? {
          ...base,
          state: "on",
          detail: "On: this brain writes ahead by itself, so there is nothing to download.",
        }
      : off("Off: there is no helper model for this brain.");
  }
  if (facts.serverKnowsDraft === null) {
    return off(
      "Off for now: the llama-server program did not answer when it was asked whether it can do this. Look here again in a minute, and it is asked once more.",
    );
  }
  if (!facts.serverKnowsDraft) {
    return off("Off: the llama-server program on this computer is too old for this.");
  }
  if (!facts.fitsCard) {
    const needed = `a graphics card with at least ${facts.neededVramGb} GB of memory`;
    return off(
      facts.totalVramBytes === null
        ? `Off: for this brain it needs ${needed}, and none was found.`
        : `Off: for this brain it needs ${needed}. This one has ${Math.round(facts.totalVramBytes / GIB)} GB.`,
    );
  }
  if (!facts.folderAllowed) {
    return off(
      "Off: her brains are kept in a folder that is a link or on another computer, and she runs a helper model only from a plain folder on this one.",
    );
  }
  // Also when its file is gone: fetched again, it would not be used either.
  if (facts.unused === "no-help") {
    return off(
      "Off: too few of the words it wrote ahead were right to make her faster, so she put it aside. She tries it again after the app is restarted or the settings of her brain are changed.",
    );
  }

  if (facts.draftOnDisk) {
    if (facts.running?.draftPath && basename(facts.running.draftPath) === draft.fileName) {
      return { ...base, state: "on", detail: `On. ${WHAT_IT_DOES}` };
    }
    if (facts.unused === "damaged") {
      return off("Off: its file is damaged, so it is not used. Remove it, then download it again.");
    }
    return { ...base, state: "ready", detail: whyNotYet(facts) };
  }

  const failure = download?.failure ?? null;
  const blocked = whyNotNow(facts);
  return {
    ...base,
    state: failure === null ? "offered" : "failed",
    blocked,
    detail: [
      failure === null
        ? `${WHAT_IT_DOES} It needs a one-time download of ${downloadSize(draft)}. Nothing is fetched until you say yes.`
        : `The download did not finish: ${failure}`,
      ...(blocked === null ? [] : [blocked]),
    ].join(" "),
  };
}

/** Why a helper that is here, whole and allowed is not in use at this moment. */
function whyNotYet({ running, unused }: FasterRepliesFacts): string {
  if (unused === "no-room") {
    return "Downloaded, but not in use: the graphics card had too little free memory for it when her brain last started. She tries again the next time her brain starts.";
  }
  if (!running) return "Downloaded. She uses it the next time her brain starts.";
  return unused === "processor"
    ? "Downloaded, but not in use now: her brain runs without the graphics card. She uses it once her brain is back on the card."
    : "Downloaded, but not in use yet: her brain started without it. She uses it the next time her brain starts.";
}

/** What stops a download now, though the owner may say yes to it later. */
function whyNotNow(facts: FasterRepliesFacts): string | null {
  if (facts.handsOff) return "Hands-Off is on, so nothing is downloaded now.";
  if (facts.offline) return "She is offline, so nothing can be downloaded now.";
  const { availableBytes, requiredBytes } = facts.disk;
  return availableBytes < requiredBytes
    ? `There is too little free disk space: it needs ${aboutSize(megabytes(requiredBytes))}, and ${aboutSize(megabytes(availableBytes))} is free.`
    : null;
}
