import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * A file in her data folder with a sealed file's name that is not one of her envelopes (a
 * readable file, another program's) stops a restore before anything is replaced, as before;
 * the refusal now says which file it is, by its name alone, never the folder's path.
 */

const PASSPHRASE = "foreign-sealed-name-pass";
const BACKUP_PASSPHRASE = "foreign-sealed-name-backup";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function profileWithBackup(): Promise<{ root: string; dataDir: string; archive: string }> {
  const root = await mkdtemp(join(tmpdir(), "astra-foreign-sealed-name-"));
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
  const archive = join(root, "profile.anprof");
  await exportProfileBackup(dataDir, archive, {
    passphrase: BACKUP_PASSPHRASE,
    encryptedStore: new EncryptedStore({ dataDir, passphrase: PASSPHRASE }),
  });
  return { root, dataDir, archive };
}

function contents(dir: string): Map<string, string> {
  const seen = new Map<string, string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    seen.set(full, createHash("sha256").update(readFileSync(full)).digest("hex"));
  }
  return seen;
}

describe("a restore over a data folder holding a file that is not one of her envelopes", () => {
  for (const [kind, name, bytes] of [
    ["readable text", "jotted-down.enc", Buffer.from("plain words, not sealed\n")],
    ["another program's JSON", "other-app.enc", Buffer.from('{"format":"theirs","data":"x"}')],
    ["another program's bytes", "vault.enc", Buffer.from([0x00, 0xff, 0x13, 0x37, 0x42])],
  ] as const) {
    it(`(${kind}) is refused naming the file, not its path, and nothing is replaced`, async () => {
      const { root, dataDir, archive } = await profileWithBackup();
      const store = new EncryptedStore({ dataDir, passphrase: PASSPHRASE });
      store.verifyKeyAccess();
      writeFileSync(join(dataDir, name), bytes);
      const before = contents(dataDir);

      const refused = await importProfileBackup(archive, dataDir, {
        passphrase: BACKUP_PASSPHRASE,
        targetEncryptedStore: store,
      }).then(
        () => null,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );

      expect(refused).toMatch(
        new RegExp(
          `^"${name.replace(".", "\\.")}" in her data folder does not open as one of her sealed files \\((Invalid|Unsupported) encrypted envelope`,
        ),
      );
      expect(refused).toMatch(/move it out of the folder and try again\. Nothing was changed\.$/);
      expect(refused).not.toContain(root);
      expect(contents(dataDir)).toEqual(before);
      expect(existsSync(join(dataDir, "pre-restore-backups"))).toBe(false);
    }, 120_000);
  }
});
