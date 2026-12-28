import { join } from "node:path";
import { recommendHardwareTier, type HardwareProfile } from "./hardwareTuner.ts";
import {
  BRAIN_MODELS,
  findCatalogEntry,
  isDownloadedSync,
  listCatalogDownloadAssets,
  resolveBrain,
  type BrainChoice,
  type BrainModel,
  type ResolvedModel,
} from "./models.ts";
import { ensureFileMatchesPin } from "./pinnedDigest.ts";
import type { VramBudgetProfileSetting } from "./resourceGovernor.ts";

const GIB = 1024 ** 3;

/**
 * Under "auto", the brains that may stand in for a chosen one that is not on disk, largest first:
 * those that fit the card. The small one may always.
 */
export function autoBrainStandIns(
  modelsDir: string,
  totalVramBytes: number | null,
): ResolvedModel[] {
  const cardGb = (totalVramBytes ?? 0) / GIB;
  const tiers: readonly BrainModel["id"][] = ["large", "standard", "small"];
  return tiers
    .map((tier) => resolveBrain(tier, modelsDir, totalVramBytes))
    .filter(
      (brain, at) =>
        tiers[at] === "small" || cardGb <= 0 || (brain.download?.vramGb ?? 0) <= cardGb,
    );
}

/**
 * The file of the brain the setting stands for, for the managed server, by the same rules as the
 * built-in engine (`loadLocalModel`). A named brain is named whether or not it is here. "auto" is
 * only ever one that is on disk already: null when none is, or when this PC has not been measured
 * yet, and the built-in engine, which asks before it downloads, keeps the replies. Custom files
 * are left to the built-in engine as well: only the app's own brains are tried on the server.
 */
export function brainFileForServer(input: {
  choice: BrainChoice;
  modelsDir: string;
  hardware: HardwareProfile | null;
  vramBudget: VramBudgetProfileSetting;
  /** A game has the graphics card, so the server runs on the processor. */
  gameRunning: boolean;
  onDisk?: (brain: ResolvedModel) => boolean;
}): string | null {
  const { choice, modelsDir, hardware } = input;
  const onDisk = input.onDisk ?? isDownloadedSync;
  if (choice !== "auto") {
    const known = Object.hasOwn(BRAIN_MODELS, choice) || findCatalogEntry(choice) !== null;
    return known ? resolveBrain(choice, modelsDir, null).path : null;
  }
  if (hardware === null) return null;
  const card = hardware.totalVramBytes > 0 ? hardware.totalVramBytes : null;
  const { tier } = recommendHardwareTier(hardware, "auto", input.vramBudget);
  const wanted = [resolveBrain(tier, modelsDir, card), ...autoBrainStandIns(modelsDir, card)];
  if (input.gameRunning) wanted.unshift(resolveBrain("small", modelsDir, card));
  return wanted.find((brain) => onDisk(brain))?.path ?? null;
}

/**
 * Lets one of the app's own brains be used only when it is the file pinned for it, as the built-in
 * engine does before it loads one: another is removed, and this throws the reason.
 */
export async function checkBrainFile(path: string, modelsDir: string): Promise<void> {
  const pinned = listCatalogDownloadAssets().find((one) => join(modelsDir, one.fileName) === path);
  if (pinned) await ensureFileMatchesPin(path, { sha256: pinned.sha256 }, pinned.label);
}
