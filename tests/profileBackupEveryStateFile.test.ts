import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  exportProfileBackup,
  inspectProfileBackup,
  PROFILE_STATE_FILES,
} from "../src/core/profileBackup.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { rewriteArchive } from "./helpers/anprofArchive.ts";

/**
 * A backup may hold each of her state files once. How many entries an archive may hold is tied
 * to that list, so a state file added to it can never make a full backup unreadable.
 */

const PASSPHRASE = "every-state-file-pass";
const BACKUP_PASSPHRASE = "every-state-file-backup";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("a backup that holds every one of her state files", () => {
  it("is read in full: the most entries an archive may hold is the number of state files", async () => {
    // Each name once, so the list's length is how many an archive can hold.
    expect(new Set(PROFILE_STATE_FILES).size).toBe(PROFILE_STATE_FILES.length);

    const root = await mkdtemp(join(tmpdir(), "astra-every-state-file-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: PASSPHRASE,
    });
    await daemon.start();
    await daemon.stop();
    const archive = join(root, "full.anprof");
    await exportProfileBackup(dataDir, archive, {
      passphrase: BACKUP_PASSPHRASE,
      encryptedStore: new EncryptedStore({ dataDir, passphrase: PASSPHRASE }),
    });
    await rewriteArchive(archive, BACKUP_PASSPHRASE, (files) => {
      for (const name of PROFILE_STATE_FILES) {
        if (!files.has(name)) files.set(name, Buffer.from(`stand-in for ${name}`));
      }
      return files;
    });

    const summary = await inspectProfileBackup(archive, { passphrase: BACKUP_PASSPHRASE });
    expect(summary.files.map((file) => file.name).sort()).toEqual(
      [...PROFILE_STATE_FILES].sort(),
    );
  }, 120_000);
});
