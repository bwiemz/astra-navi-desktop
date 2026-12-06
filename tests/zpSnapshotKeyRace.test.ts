import type * as NodeFs from "node:fs";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * `snapshot-key.enc` (the key of the undo copies and of the copies a restore keeps) is made
 * on first use, by whichever of her programs needs it first: the background service, the
 * CLI, the app stopping for a restore. Two of them can find it missing at the same moment.
 * If each then wrote its own and went on with it, copies sealed under the key that lost
 * would never open. Here the second program makes the key in the very moment the first is
 * putting its own into place: the file system call that puts a file at that name runs the
 * other program's whole first use before it goes on. On a file system without hard links
 * the key is created in place, and one that cannot be written whole (a full disk) must not
 * be left there half-written, to be taken for a damaged key ever after.
 */

const race = vi.hoisted(() => ({
  beforePlacing: null as null | (() => void),
  noHardLinks: false,
  diskFullAtKey: false,
  keyFd: -1,
}));

/**
 * What a drive with no hard links answers a link with: EPERM on Linux's vfat; on Windows a code
 * of the drive's own (ENOTSUP), as EPERM there may be a name another program is deleting, which
 * a new file's open refuses (src/core/noFollowOpen.ts).
 */
function noHardLinksError(): NodeJS.ErrnoException {
  const code = process.platform === "win32" ? "ENOTSUP" : "EPERM";
  return Object.assign(new Error(`${code}: no hard links on this drive, link`), { code });
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const isKey = (target: unknown): boolean => String(target).endsWith("snapshot-key.enc");
  const placing = (target: unknown): void => {
    const other = race.beforePlacing;
    if (other && isKey(target)) {
      race.beforePlacing = null;
      other();
    }
  };
  return {
    ...actual,
    renameSync: (from: string, to: string): void => {
      placing(to);
      actual.renameSync(from, to);
    },
    linkSync: (existing: string, target: string): void => {
      if (race.noHardLinks) {
        throw noHardLinksError();
      }
      placing(target);
      actual.linkSync(existing, target);
    },
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      const fd = actual.openSync(...args);
      // At its name, or the temporary file beside it that is flushed and then put there.
      if (isKey(args[0]) || /snapshot-key\.enc\.[0-9a-f]{16}\.tmp$/.test(String(args[0]))) {
        race.keyFd = fd;
      }
      return fd;
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>): void => {
      const [file, data] = args;
      // The key's bytes, wherever they are written: at its name, or in the temporary file
      // beside it that is then put at its name whole.
      const keyTemp = /snapshot-key\.enc\.[0-9a-f]{16}\.tmp$/.test(String(file));
      if (
        race.diskFullAtKey &&
        (isKey(file) || keyTemp || (file === race.keyFd && race.keyFd >= 0))
      ) {
        // Part of it reaches the disk, then the disk is full.
        actual.writeFileSync(file, String(data).slice(0, 10));
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
        });
      }
      actual.writeFileSync(...args);
    },
  };
});

import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { ensureLocalCopyKey, localCopySealer } from "../src/core/snapshotVault.ts";

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const dirs: string[] = [];

afterEach(async () => {
  race.beforePlacing = null;
  race.noHardLinks = false;
  race.diskFullAtKey = false;
  race.keyFd = -1;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function memoryKeyring(): KeyringSecretBackend {
  const map = new Map<string, Buffer>();
  return {
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

describe("making snapshot-key.enc", () => {
  it("two stores that make it at the same moment both end up with the one on disk", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-zp-snapkey-race-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const keyring = memoryKeyring();
    const open = (): EncryptedStore =>
      new EncryptedStore({ dataDir, keyring, secretBackend: PROBE });
    const service = open();
    service.verifyKeyAccess();
    const cli = open();

    race.beforePlacing = () => ensureLocalCopyKey(cli);
    ensureLocalCopyKey(service);
    expect(race.beforePlacing).toBeNull();

    // What each sealed with the key it went on with opens with the key that is on disk.
    const folder = join(dataDir, "pre-restore-backups");
    const byService = localCopySealer(service, "race", folder).seal("from the service", "copy");
    const byCli = localCopySealer(cli, "race", folder).seal("from the CLI", "copy");
    const later = localCopySealer(open(), "race", folder, false);
    expect(later.unseal(byService, "copy").toString("utf8")).toBe("from the service");
    expect(later.unseal(byCli, "copy").toString("utf8")).toBe("from the CLI");
  });

  it("without hard links, a key that cannot be written whole is not left half-written", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-zp-snapkey-nolink-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const keyring = memoryKeyring();
    const open = (): EncryptedStore =>
      new EncryptedStore({ dataDir, keyring, secretBackend: PROBE });
    const store = open();
    store.verifyKeyAccess();

    race.noHardLinks = true;
    race.diskFullAtKey = true;
    expect(() => ensureLocalCopyKey(store)).toThrow(/ENOSPC/);
    // Nothing at its name, and no temporary file left beside it.
    expect(existsSync(join(dataDir, "snapshot-key.enc"))).toBe(false);
    expect(readdirSync(dataDir).filter((name) => name.includes("snapshot-key"))).toEqual([]);

    // Once there is room it is made, whole, and opens for every store.
    race.diskFullAtKey = false;
    ensureLocalCopyKey(store);
    const folder = join(dataDir, "pre-restore-backups");
    const sealed = localCopySealer(store, "nolink", folder).seal("a copy", "copy");
    const later = localCopySealer(open(), "nolink", folder, false);
    expect(later.unseal(sealed, "copy").toString("utf8")).toBe("a copy");
  });
});
