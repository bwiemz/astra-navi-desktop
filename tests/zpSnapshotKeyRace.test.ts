import type * as NodeFs from "node:fs";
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
 * other program's whole first use before it goes on.
 */

const race = vi.hoisted(() => ({ beforePlacing: null as null | (() => void) }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const placing = (target: unknown): void => {
    const other = race.beforePlacing;
    if (other && String(target).endsWith("snapshot-key.enc")) {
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
      placing(target);
      actual.linkSync(existing, target);
    },
  };
});

import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { ensureLocalCopyKey, localCopySealer } from "../src/core/snapshotVault.ts";

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const dirs: string[] = [];

afterEach(async () => {
  race.beforePlacing = null;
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
});
