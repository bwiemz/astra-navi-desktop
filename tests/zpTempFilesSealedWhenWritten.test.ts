import type * as NodeFs from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Every file her store and her vault of undo copies write under the data folder is written
 * whole into a temporary file first and then renamed into place. A crash or a power cut
 * between the two leaves the temporary file behind, so what goes into it must already be
 * sealed. This looks at the bytes at the moment they are written (the `node:fs` calls the
 * product makes are wrapped in this test process), not at what is left after `stop()`; and
 * it leaves half-written temporary files behind, as a cut-short write does, to see that the
 * next start, an undo, a key change and a restore pass them by.
 */

interface Written {
  path: string;
  bytes: Buffer;
}

const seen = vi.hoisted(() => ({
  root: "",
  writes: [] as Written[],
  fds: new Map<number, string>(),
  /**
   * A file made beside its name and the name a link then gave it (tests/helpers/madeBeside.ts):
   * its bytes are the file's, recorded under that name.
   */
  givenNames: new Map<string, string>(),
}));

/** After a link: a file made beside its name is followed on to the name it was given. */
function followGivenName(from: unknown, to: unknown, isMadeBeside: (p: string) => boolean): void {
  const made = String(from);
  if (!isMadeBeside(made)) return;
  seen.givenNames.set(made, String(to));
  for (const [fd, path] of seen.fds) if (path === made) seen.fds.set(fd, String(to));
}

function asBytes(data: unknown): Buffer {
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (Buffer.isBuffer(data)) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.alloc(0);
}

function record(path: string | undefined, data: unknown): void {
  if (!seen.root || !path || !path.startsWith(seen.root)) return;
  seen.writes.push({ path, bytes: asBytes(data) });
}

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const { isMadeBeside } = await import("./helpers/madeBeside.ts");
  const pathOf = (file: unknown): string | undefined =>
    typeof file === "number" ? seen.fds.get(file) : typeof file === "string" ? file : undefined;
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>): number => {
      const fd = actual.openSync(...args);
      seen.fds.set(fd, String(args[0]));
      return fd;
    },
    closeSync: (fd: number): void => {
      seen.fds.delete(fd);
      actual.closeSync(fd);
    },
    linkSync: (...args: Parameters<typeof actual.linkSync>): void => {
      actual.linkSync(...args);
      followGivenName(args[0], args[1], isMadeBeside);
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>): void => {
      record(pathOf(args[0]), args[1]);
      actual.writeFileSync(...args);
    },
    writeSync: (fd: number, data: unknown, ...rest: unknown[]): number => {
      record(pathOf(fd), data);
      return (actual.writeSync as (...a: unknown[]) => number)(fd, data, ...rest);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  const { isMadeBeside } = await import("./helpers/madeBeside.ts");
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>): Promise<void> => {
      await actual.link(...args);
      followGivenName(args[0], args[1], isMadeBeside);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const opened = String(args[0]);
      return new Proxy(handle, {
        get(target, property) {
          const path = seen.givenNames.get(opened) ?? opened;
          if (property === "writeFile") {
            return (data: unknown, ...rest: unknown[]) => {
              record(path, data);
              return (target.writeFile as (...a: unknown[]) => Promise<void>)(data, ...rest);
            };
          }
          if (property === "write") {
            return (data: unknown, ...rest: unknown[]) => {
              record(path, data);
              return (target.write as (...a: unknown[]) => Promise<unknown>)(data, ...rest);
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function"
            ? (value as (...a: unknown[]) => unknown).bind(target)
            : value;
        },
      });
    },
    writeFile: (...args: Parameters<typeof actual.writeFile>) => {
      record(typeof args[0] === "string" ? args[0] : undefined, args[1]);
      return actual.writeFile(...args);
    },
    appendFile: (...args: Parameters<typeof actual.appendFile>) => {
      record(typeof args[0] === "string" ? args[0] : undefined, args[1]);
      return actual.appendFile(...args);
    },
  };
});

import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import type { UndoResult } from "../src/core/snapshotUndo.ts";
import {
  boot,
  cleanUpRigs,
  listFiles,
  makeRig,
  notAnEnvelope,
  rpc,
  storeOf,
  writeThroughHerTool,
} from "./helpers/keysAndCopiesRig.ts";

const BACKUP_PASSPHRASE = "zp-temp-files-backup-pass";
const CANARY = "CanaryTempFileBadger";

afterEach(async () => {
  seen.root = "";
  seen.writes.length = 0;
  seen.givenNames.clear();
  await cleanUpRigs();
});

/** A temporary file: `<name>.<random hex>.tmp`, as each atomic write names its own. */
const TEMP = /\.[0-9a-f]{16}\.tmp$/;

/** Why the bytes first written to the temporary file `path` are not sealed, or null. */
function whyNotSealed(dataDir: string, path: string, bytes: Buffer): string | null {
  const rel = relative(dataDir, path).split(sep).join("/");
  const target = rel.replace(TEMP, "");
  if (bytes.includes(Buffer.from(CANARY))) return "holds the canary";
  // The key slots must be readable before anything can be unsealed: they hold only
  // wrapped keys, which the whole-folder test checks field by field.
  if (target === "key-slots.json") {
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    return parsed["magic"] === "ASTRANAVI_KEY_SLOTS_V1" ? null : "not key slots";
  }
  // Her start-up guard's state is read before her key is, so it is never sealed: a count, a
  // yes or no and a code (`safeMode.ts`), which the whole-folder test checks field by field.
  if (target === "startup-state.json") {
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    return Object.keys(parsed).sort().join(",") === "consecutiveCrashes,manualReason,safeMode"
      ? null
      : "not the start-up state";
  }
  // Her database, written whole by a restore: the same SQLite file as her.db.
  if (target === "her.db") {
    return bytes.subarray(0, 16).toString("latin1") === "SQLite format 3\u0000"
      ? null
      : "not a SQLite file";
  }
  // Interrupted-restore journal holds only file names and snapshot folder id (no user prose or secrets).
  if (target === "pre-restore-backups/restore-in-progress.json") {
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    return Object.keys(parsed).sort().join(",") ===
      "hadFiles,restoreNames,sealedCopies,snapshotDirName,staleSealedFiles,staleUnderDataKey,staleUnopenedFiles,version"
      ? null
      : "not a restore journal";
  }
  return notAnEnvelope(bytes);
}

describe("temporary files under the data folder", () => {
  it("hold sealed bytes from the moment they are written", async () => {
    const rig = await makeRig("astra-zp-temp-");
    await mkdir(rig.dataDir, { recursive: true });
    seen.root = rig.dataDir;

    // A first start, an undo copy of a file and of a folder, a backup restored over the
    // folder, and a change of her key: between them every writer of the store and the vault.
    const daemon = await boot(rig);
    const file = join(rig.workspace, "draft.md");
    await writeFile(file, `${CANARY} draft\n`);
    const { snapshotId } = await writeThroughHerTool(daemon, file, "Her rewrite.\n");
    expect(snapshotId).not.toBeNull();
    await daemon.stop();
    const archive = join(rig.root, "profile.anprof");
    await exportProfileBackup(rig.dataDir, archive, {
      passphrase: BACKUP_PASSPHRASE,
      encryptedStore: storeOf(rig),
    });
    await storeOf(rig).writeEncrypted("traces-0000000001.enc", `${CANARY} trace\n`);
    await importProfileBackup(archive, rig.dataDir, {
      passphrase: BACKUP_PASSPHRASE,
      targetEncryptedStore: storeOf(rig),
    });
    await storeOf(rig).rotateKey(randomBytes(32));

    const temps = seen.writes.filter((write) => TEMP.test(write.path));
    // Every kind was seen being written: the store's files, its key slots, a piece and the
    // record of an undo copy, a copy a restore keeps, and what a key change stages.
    const kinds = new Set(
      temps.map((write) =>
        (relative(rig.dataDir, write.path).split(sep)[0] ?? "").replace(TEMP, ""),
      ),
    );
    expect([...kinds].sort()).toEqual(
      expect.arrayContaining(["config.enc", "key-slots.json", "pre-restore-backups", "snapshots"]),
    );
    const byPath = new Map<string, Buffer>();
    for (const write of temps) {
      byPath.set(
        write.path,
        Buffer.concat([byPath.get(write.path) ?? Buffer.alloc(0), write.bytes]),
      );
    }
    const unsealed = [...byPath]
      .map(([path, bytes]) => ({ path, why: whyNotSealed(rig.dataDir, path, bytes) }))
      .filter((entry) => entry.why !== null)
      .map((entry) => `${relative(rig.dataDir, entry.path)}: ${entry.why}`);
    expect(unsealed).toEqual([]);
  }, 180_000);

  it("left half-written by a crash are passed by: start, undo, a key change and a restore", async () => {
    const rig = await makeRig("astra-zp-temp-left-");
    const daemon = await boot(rig);
    const file = join(rig.workspace, "draft.md");
    await writeFile(file, "the draft\n");
    const { snapshotId } = await writeThroughHerTool(daemon, file, "Her rewrite.\n");
    if (!snapshotId) throw new Error("No undo copy was made.");
    await daemon.stop();
    const archive = join(rig.root, "profile.anprof");
    await exportProfileBackup(rig.dataDir, archive, {
      passphrase: BACKUP_PASSPHRASE,
      encryptedStore: storeOf(rig),
    });

    // Cut short halfway: a sealed file, the key slots, and a piece of an undo copy.
    const half = (bytes: Buffer): Buffer => bytes.subarray(0, Math.floor(bytes.length / 2));
    const leave = async (target: string): Promise<void> => {
      const leftover = `${target}.0123456789abcdef.tmp`;
      await writeFile(leftover, half(await readFile(target)), { mode: 0o600 });
    };
    await leave(join(rig.dataDir, "config.enc"));
    await leave(join(rig.dataDir, "key-slots.json"));
    const piece = listFiles(join(rig.dataDir, "snapshots")).find((name) => /\.p0$/.test(name));
    if (!piece) throw new Error("No sealed piece was found.");
    await leave(piece);

    const again = await boot(rig);
    const undone = (await rpc(again, "safety.undo", { snapshotId })) as UndoResult;
    expect(undone.error).toBeUndefined();
    expect(undone.ok).toBe(true);
    await again.stop();
    await storeOf(rig).rotateKey(randomBytes(32));
    const result = await importProfileBackup(archive, rig.dataDir, {
      passphrase: BACKUP_PASSPHRASE,
      targetEncryptedStore: storeOf(rig),
    });
    expect(result.restoredFiles.length).toBeGreaterThan(0);
    await (await boot(rig)).stop();
    // Neither taken for data nor carried into the restore's copies.
    expect(
      readdirSync(join(rig.dataDir, "pre-restore-backups")).flatMap((dir) =>
        readdirSync(join(rig.dataDir, "pre-restore-backups", dir)).filter((name) =>
          name.includes(".tmp"),
        ),
      ),
    ).toEqual([]);
  }, 180_000);
});
