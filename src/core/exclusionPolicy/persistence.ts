import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileDurablySync } from "../durableFile.ts";
import { readFileNoFollowSync, type EncryptedStore } from "../encryptedStore.ts";
import { assertDataDirWritable } from "../dataDirFreeze.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "../sealedSince.ts";
import type { ExclusionRule } from "./types.ts";

const PersistedRuleSchema = z.object({
  id: z.string().min(1).max(120),
  apps: z.array(z.string()).default([]),
  urls: z.array(z.string()).default([]),
  paths: z.array(z.string()).default([]),
  reason: z.string().max(240).optional(),
  createdAt: z.string(),
});

const PersistedExclusionsSchema = z.object({
  version: z.literal(1),
  rules: z.array(PersistedRuleSchema),
});

export type PersistedExclusionsData = z.infer<typeof PersistedExclusionsSchema>;

export interface ExclusionPersistenceContext {
  readonly dataDir: string | null;
  readonly exclusionsFile: string | null;
  readonly sealedFileName: string;
  readonly encryptedStore: EncryptedStore | null;
}

/** The readable file as an older version left it, or null. Never read through a link. */
export function readPlainExclusionsFile(file: string | null): Buffer | null {
  if (!file || !existsSync(file)) return null;
  const st = lstatSync(file);
  if (st.isSymbolicLink()) {
    throw new Error(`Refused symlinked exclusions file "${file}".`);
  }
  // Opened without following a link, so one swapped in after the look is refused too.
  return readFileNoFollowSync(file);
}

/**
 * Deletes the temporary copies a crash while writing the readable file left (`<12 hex>.tmp`
 * in older versions, `<16 hex>.tmp` now), and with `main` the readable file itself (only
 * ever one that is hers: see `readPersistedExclusions`).
 */
export function dropPlainExclusionsFiles(
  dataDir: string | null,
  file: string | null,
  main: boolean,
): void {
  if (!file || !dataDir) return;
  if (main) rmSync(file, { force: true });
  let names: string[];
  try {
    names = readdirSync(dataDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (/^exclusions\.json\.(?:[0-9a-f]{12}|[0-9a-f]{16})\.tmp$/.test(name)) {
      rmSync(join(dataDir, name), { force: true });
    }
  }
}

export function parsePersistedExclusions(raw: string, from: string): PersistedExclusionsData {
  const parsed = PersistedExclusionsSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(`Invalid exclusions file "${from}": ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * The rules as kept. Sealed, a copy that is there but does not open (her data is locked,
 * or the file is damaged) throws: she does not go on with fewer exclusions than the user
 * set, nor write over them. The readable file an older version left when her data was
 * first sealed (`sealedSince.ts`) is returned with `moveIn`, which seals it, reads it back
 * and only then deletes it (called once its rules have been checked). Any other readable
 * file (an older version's after a downgrade, or one put there) is never read: it is left
 * where it is and named. One beside the sealed copy that is hers, or holds exactly the same,
 * is deleted.
 */
export function readPersistedExclusions(ctx: ExclusionPersistenceContext): {
  data: PersistedExclusionsData;
  moveIn?: () => void;
} | null {
  const enc = ctx.encryptedStore;
  if (!enc) {
    const raw = readPlainExclusionsFile(ctx.exclusionsFile);
    return raw === null
      ? null
      : { data: parsePersistedExclusions(raw.toString("utf8"), ctx.exclusionsFile ?? "") };
  }
  const file = ctx.exclusionsFile;
  let sealed: Buffer | null = null;
  try {
    sealed = enc.readEncryptedSync(ctx.sealedFileName);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const legacy = readPlainExclusionsFile(file);
  const hers = legacy !== null && file !== null && plainCopyIsHers(enc, file, legacy);
  if (legacy !== null && file !== null && !hers && !(sealed !== null && legacy.equals(sealed))) {
    notePlainCopyLeft(enc, file);
  }
  if (sealed !== null) {
    const data = parsePersistedExclusions(sealed.toString("utf8"), ctx.sealedFileName);
    const same = legacy !== null && legacy.equals(sealed);
    if ((hers || same) && file !== null) noteBroughtIn(enc, file);
    dropPlainExclusionsFiles(ctx.dataDir, file, hers || same);
    return { data };
  }
  if (legacy === null || !hers || file === null) {
    dropPlainExclusionsFiles(ctx.dataDir, file, false);
    return null;
  }
  const legacyText = legacy.toString("utf8");
  return {
    data: parsePersistedExclusions(legacyText, file),
    moveIn: () => {
      enc.writeEncryptedSync(ctx.sealedFileName, legacy);
      if (!enc.readEncryptedSync(ctx.sealedFileName).equals(legacy)) {
        throw new Error(`Could not verify the sealed copy "${ctx.sealedFileName}".`);
      }
      noteBroughtIn(enc, file);
      dropPlainExclusionsFiles(ctx.dataDir, file, true);
    },
  };
}

export function persistExclusions(
  ctx: ExclusionPersistenceContext,
  customRules: readonly ExclusionRule[],
): void {
  const file = ctx.exclusionsFile;
  if (!file || !ctx.dataDir) return;
  const payload = JSON.stringify(
    {
      version: 1,
      rules: customRules.map((r) => ({
        id: r.id,
        apps: r.apps,
        urls: r.urls,
        paths: r.paths,
        ...(r.reason !== undefined ? { reason: r.reason } : {}),
        createdAt: r.createdAt,
      })),
    },
    null,
    2,
  );
  assertDataDirWritable(file);
  if (ctx.encryptedStore) {
    ctx.encryptedStore.writeEncryptedSync(ctx.sealedFileName, payload);
    dropPlainExclusionsFiles(ctx.dataDir, file, false);
    return;
  }
  mkdirSync(ctx.dataDir, { recursive: true, mode: 0o700 });
  writeFileDurablySync(file, payload);
}
