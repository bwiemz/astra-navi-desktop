import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { EncryptedStore } from "../encryptedStore.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "../sealedSince.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  COLOUR_CODES,
  MAX_ARTIFACT_BYTES,
  MAX_STEP_ARTIFACTS,
  clipUtf8,
  tidy,
} from "./planningAndViews.ts";
import type { DurableMission, MissionArtifact, MissionStep, StepResult } from "./types.ts";

/**
 * Keeps the missions and carries them out, one step of one mission at a time per
 * mission, each mission by itself.
 */
export const SEALED_ARTIFACT_PREFIX = "mission-artifact.";

/**
 * A step artifact's name among the store's files, which are kept in one folder so that a
 * key rotation re-seals them with the rest: `mission-artifact.<mission>.<file>.enc`.
 */
export function sealedArtifactName(missionId: string, file: string): string {
  return `${SEALED_ARTIFACT_PREFIX}${missionId}.${file}`.replace(/\.{2,}/g, ".") + ".enc";
}

export async function writeStepArtifactsImpl(opts: {
  mission: DurableMission;
  stepIndex: number;
  step: MissionStep;
  result: StepResult;
  artifactsDir: string;
  encryptedStore: EncryptedStore | undefined;
  isDisposed: () => boolean;
  now: () => Date;
}): Promise<void> {
  const { mission, stepIndex, step, result, artifactsDir, encryptedStore, isDisposed, now } = opts;
  const items: { name: string; kind: "output" | "file"; content: string }[] = [];
  if (result.output.trim() !== "") {
    items.push({ name: "output.txt", kind: "output", content: result.output });
  }
  for (const extra of result.artifacts ?? []) {
    if (extra && typeof extra.content === "string" && extra.content.length > 0) {
      items.push({
        name: tidy(extra.name, 80) || "artifact.txt",
        kind: "file",
        content: extra.content,
      });
    }
  }
  if (items.length === 0 || isDisposed()) return;

  const enc = encryptedStore ?? null;
  const dir = join(artifactsDir, mission.id);
  if (!enc) {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
    } catch (error) {
      console.warn("[missions] step artifact directory could not be prepared:", error);
      return;
    }
  }

  const baseDir = resolve(dir);
  const list = (step.artifacts ??= []);
  const savedAt = now().toISOString();
  for (const [itemIndex, item] of items.entries()) {
    if (isDisposed()) return;
    const sanitized = withoutSecrets(item.content);
    const bounded = clipUtf8(sanitized, MAX_ARTIFACT_BYTES);
    const safeTail =
      item.kind === "output"
        ? "txt"
        : item.name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 60) ||
          "artifact.txt";
    const file =
      item.kind === "output"
        ? `step-${stepIndex + 1}-try-${step.tried}.txt`
        : `step-${stepIndex + 1}-try-${step.tried}-${itemIndex}-${safeTail}`;
    try {
      if (enc) {
        await enc.writeEncrypted(sealedArtifactName(mission.id, file), bounded);
      } else {
        const target = resolve(baseDir, file);
        if (!target.startsWith(`${baseDir}${sep}`)) continue;
        await writeFile(target, bounded, { encoding: "utf8", mode: 0o600 });
        await chmod(target, 0o600);
      }
      list.push({
        id: `a-${randomBytes(3).toString("hex")}`,
        name: item.name,
        kind: item.kind,
        file,
        bytes: Buffer.byteLength(bounded, "utf8"),
        savedAt,
        preview: tidy(bounded.replace(COLOUR_CODES, ""), 160),
      });
    } catch (error) {
      console.warn("[missions] step artifact could not be saved:", error);
    }
  }
  while (list.length > MAX_STEP_ARTIFACTS) list.shift();
}

export async function readStepArtifactImpl(opts: {
  mission: DurableMission | undefined;
  artifactId: string;
  artifactsDir: string;
  encryptedStore: EncryptedStore | undefined;
}): Promise<string | null> {
  const { mission, artifactId, artifactsDir, encryptedStore } = opts;
  if (!mission) return null;
  let artifact: MissionArtifact | undefined;
  for (const step of mission.steps) {
    artifact = step.artifacts?.find((item) => item.id === artifactId);
    if (artifact) break;
  }
  if (!artifact) return null;
  if (encryptedStore) {
    try {
      return (await encryptedStore.readEncrypted(sealedArtifactName(mission.id, artifact.file))).toString(
        "utf8",
      );
    } catch {
      return null;
    }
  }
  const baseDir = resolve(artifactsDir, mission.id);
  const target = resolve(baseDir, artifact.file);
  if (!target.startsWith(`${baseDir}${sep}`)) return null;
  try {
    return await readFile(target, "utf8");
  } catch {
    return null;
  }
}

/**
 * Step outputs an older version kept in plain files, one folder per mission under
 * `artifactsDir`: each file is sealed under its folder's name, read back and checked, and
 * only then deleted, whether or not the board still names its mission (it may have been
 * lost with an unreadable missions file, kept aside). A folder goes once it is empty; a
 * file that cannot be read or sealed stays where it is.
 *
 * Only a file of hers is (`plainCopyIsHers`: left there when her data was first sealed, as
 * it was then), and never over a sealed output already there. Any other is never read as
 * hers: it is left where it is, unread, and named.
 */
export async function sealPlainArtifactsImpl(artifactsDir: string, enc: EncryptedStore): Promise<void> {
  const root = resolve(artifactsDir);
  let folders: string[];
  try {
    folders = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const folder of folders) {
    const baseDir = join(root, folder);
    let entries: Dirent[];
    try {
      entries = await readdir(baseDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const target = join(baseDir, entry.name);
      try {
        const bytes = await readFile(target);
        if (!plainCopyIsHers(enc, target, bytes)) {
          notePlainCopyLeft(enc, target);
          continue;
        }
        const name = sealedArtifactName(folder, entry.name);
        const already = await enc.readEncrypted(name).catch(() => null);
        if (already === null) {
          await enc.writeEncrypted(name, bytes);
          if (!(await enc.readEncrypted(name)).equals(bytes)) continue;
        }
        noteBroughtIn(enc, target);
        await rm(target, { force: true });
      } catch (error) {
        console.warn(`[missions] a step output could not be sealed; it is left as it is:`, error);
      }
    }
    await rmdir(baseDir).catch(() => undefined);
  }
  await rmdir(root).catch(() => undefined);
}

/** Deletes the sealed step outputs of a mission that is let go. */
export async function dropSealedArtifactsImpl(enc: EncryptedStore, missionId: string): Promise<void> {
  const prefix = `${SEALED_ARTIFACT_PREFIX}${missionId}.`;
  for (const name of await readdir(enc.dataDir)) {
    if (name.startsWith(prefix) && name.endsWith(".enc")) {
      await rm(join(enc.dataDir, name), { force: true });
    }
  }
}
