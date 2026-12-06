import type * as NodeFs from "node:fs";
import { cpSync, existsSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * On a file system without hard links (some network shares, FAT drives), a key that is made
 * once (`content-key.enc`, and the snapshot and model keys the same way) cannot be linked into
 * place whole. It must still never be seen, or left by a crash, half-written: a key file that
 * does not open makes every later start refuse until the user deletes it. And two of her
 * programs making it at once must still end with the one key both of them use.
 */

const fsHooks = vi.hoisted(() => ({
  /** Hard links are refused, as on a file system without them. */
  noHardLinks: false,
  /** Runs once, the moment before bytes of the key go to its own name. */
  beforeKeyLands: null as null | (() => void),
  /** Runs once, before anything is made at the key's own name. */
  beforeKeyIsMade: null as null | (() => void),
  keyFds: new Set<number>(),
}));

const isKey = (path: unknown): boolean =>
  typeof path === "string" && /[\\/]content-key\.enc$/.test(path);
/** The key's own name, or the lock a maker takes before it puts the key there. */
const isKeyOrItsLock = (path: unknown): boolean =>
  typeof path === "string" && /[\\/]content-key\.enc(?:\.creating)?$/.test(path);

function fire(name: "beforeKeyLands" | "beforeKeyIsMade"): void {
  const hook = fsHooks[name];
  if (!hook) return;
  fsHooks[name] = null;
  hook();
}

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
  return {
    ...actual,
    linkSync: (...args: Parameters<typeof actual.linkSync>) => {
      if (fsHooks.noHardLinks) {
        throw noHardLinksError();
      }
      return actual.linkSync(...args);
    },
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (isKeyOrItsLock(args[0])) fire("beforeKeyIsMade");
      const fd = actual.openSync(...args);
      if (isKey(args[0])) fsHooks.keyFds.add(fd);
      return fd;
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (typeof args[0] === "number" && fsHooks.keyFds.has(args[0])) fire("beforeKeyLands");
      return actual.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (isKey(args[1])) fire("beforeKeyLands");
      return actual.renameSync(...args);
    },
    closeSync: (fd: number) => {
      fsHooks.keyFds.delete(fd);
      return actual.closeSync(fd);
    },
  };
});

import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { keyedDigest } from "../src/core/sealedColumns.ts";

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const dirs: string[] = [];

afterEach(async () => {
  fsHooks.noHardLinks = false;
  fsHooks.beforeKeyLands = null;
  fsHooks.beforeKeyIsMade = null;
  fsHooks.keyFds.clear();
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

async function dataFolder(): Promise<{ root: string; dataDir: string; open(): EncryptedStore }> {
  const root = await mkdtemp(join(tmpdir(), "astra-content-key-nolink-"));
  dirs.push(root);
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const keyring = memoryKeyring();
  const open = (): EncryptedStore => new EncryptedStore({ dataDir, keyring, secretBackend: PROBE });
  // Her data key, made first: what is under test is the content key made with it.
  open().verifyKeyAccess();
  return { root, dataDir, open };
}

describe("making content-key.enc where there are no hard links", () => {
  it("a crash while it is put in place leaves no part of a key, and the next start makes one", async () => {
    const { root, dataDir, open } = await dataFolder();
    fsHooks.noHardLinks = true;
    // The power goes the moment before the key's bytes reach its name: the folder as it is
    // then is what the next start finds.
    const atCrash = join(root, "at-crash");
    fsHooks.beforeKeyLands = () => {
      cpSync(dataDir, atCrash, { recursive: true });
    };
    keyedDigest(open(), "crash", "a value");
    expect(fsHooks.beforeKeyLands).toBeNull();
    rmSync(dataDir, { recursive: true, force: true });
    cpSync(atCrash, dataDir, { recursive: true });

    // Whatever it left at the key's name opens, or nothing is there at all.
    const left = readdirSync(dataDir);
    if (left.includes("content-key.enc")) {
      expect(() => open().readEncryptedSync("content-key.enc")).not.toThrow();
    }
    // The next start comes a minute or more later: a crash leaves at most a lock that old.
    const aMinuteAgo = new Date(Date.now() - 61_000);
    for (const name of left.filter((entry) => entry.endsWith(".creating"))) {
      utimesSync(join(dataDir, name), aMinuteAgo, aMinuteAgo);
    }
    const next = open();
    const digest = keyedDigest(next, "crash", "a value");
    expect(open().readEncryptedSync("content-key.enc")).toHaveLength(32);
    expect(keyedDigest(open(), "crash", "a value")).toBe(digest);
    expect(readdirSync(dataDir).filter((name) => name.endsWith(".creating"))).toEqual([]);
  });

  it("two programs making it at once end with one key, which both use", async () => {
    const { dataDir, open } = await dataFolder();
    fsHooks.noHardLinks = true;
    const service = open();
    const cli = open();
    let byCli: string | null = null;
    // The CLI makes it whole in the moment after the service found none and set out to make it.
    fsHooks.beforeKeyIsMade = () => {
      byCli = keyedDigest(cli, "race", "the same value");
    };
    const byService = keyedDigest(service, "race", "the same value");
    expect(fsHooks.beforeKeyIsMade).toBeNull();
    const later = keyedDigest(open(), "race", "the same value");
    expect(byCli).toBe(later);
    expect(byService).toBe(later);
    expect(readdirSync(dataDir).filter((name) => name.endsWith(".creating"))).toEqual([]);
    expect(existsSync(join(dataDir, "content-key.enc"))).toBe(true);
  });

  it("a lock left by a maker that is gone is taken over in seconds, not after a minute", async () => {
    const { dataDir, open } = await dataFolder();
    fsHooks.noHardLinks = true;
    // What a crash a few seconds ago left: the lock of a program that is no longer running
    // (no process has this id: it is above the largest a Linux system hands out).
    const lock = join(dataDir, "content-key.enc.creating");
    writeFileSync(lock, JSON.stringify({ pid: 2 ** 30, token: "0".repeat(32) }), { mode: 0o600 });
    const fewSecondsAgo = new Date(Date.now() - 5_000);
    utimesSync(lock, fewSecondsAgo, fewSecondsAgo);

    // Making the key blocks the program that asks for it: it must not stand still for long.
    const started = Date.now();
    const digest = keyedDigest(open(), "gone", "a value");
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(keyedDigest(open(), "gone", "a value")).toBe(digest);
    expect(
      readdirSync(dataDir).filter((name) => name.endsWith(".creating") || name.endsWith(".stale")),
    ).toEqual([]);
  }, 120_000);
});
