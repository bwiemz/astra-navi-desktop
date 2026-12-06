import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EncryptedStore,
  KEY_SLOTS_FILE,
  RECOVERY_ENVELOPE_FILE,
} from "../src/core/encryptedStore.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { fileKeyring } from "./helpers/fileKeyring.ts";
import { isMadeBeside } from "./helpers/madeBeside.ts";

/**
 * Her key slots (the wrapped data key), the recovery envelope, the keys sealed with her data
 * key and her other sealed files are rewritten in place many times. A rename alone shows a new
 * file whole or not at all, but only until the power goes: its bytes and the folder entry must
 * reach the disk first. So each must be written to a file beside it that is flushed (fsync)
 * before it is renamed or linked into place, and the folder flushed after.
 *
 * This watches the `node:fs` calls the product itself makes (as `helpers/zpDataDir.ts` does),
 * through a real daemon, a recovery key, a recovery envelope and a key change.
 *
 * Windows has no folder flush: a folder opened there cannot be flushed, and NTFS journals the
 * rename itself (src/core/durableFile.ts). There the order is "flushed, then placed", and the
 * folder part reads `FOLDER_ON_WINDOWS` (stood in on Linux: durableFileWindowsRename.test.ts).
 */

const nodeRequire = createRequire(import.meta.url);
type AnyFn = (...args: unknown[]) => unknown;

type FsEvent =
  { op: "flush"; path: string } | { op: "place"; from: string; to: string; how: "rename" | "link" };

/** Records every flush, rename and link this process makes, until `stop`. */
function watchFlushes(): { events: FsEvent[]; stop: () => void } {
  const fs = nodeRequire("node:fs") as Record<string, unknown>;
  const fsp = nodeRequire("node:fs/promises") as Record<string, unknown>;
  const events: FsEvent[] = [];
  const restore: (() => void)[] = [];
  const fdPaths = new Map<number, string>();
  /** A file made beside its name (see `isMadeBeside`), and the name a link then gave it. */
  const givenNames = new Map<string, string>();
  /** True when this link gave a file just made its name: part of the open, not a placing. */
  const namesMadeFile = (from: string, to: string): boolean => {
    if (!isMadeBeside(from)) return false;
    givenNames.set(from, to);
    for (const [fd, path] of fdPaths) if (path === from) fdPaths.set(fd, to);
    return true;
  };
  const patch = (target: Record<string, unknown>, key: string, wrap: (o: AnyFn) => AnyFn): void => {
    const orig = target[key] as AnyFn;
    target[key] = wrap(orig);
    restore.push(() => {
      target[key] = orig;
    });
  };
  const pathOf = (p: unknown): string | null =>
    typeof p === "string" ? resolve(p) : Buffer.isBuffer(p) ? resolve(p.toString("utf8")) : null;

  patch(fs, "openSync", (orig) => (...args) => {
    const fd = orig(...args) as number;
    const path = pathOf(args[0]);
    if (path !== null) fdPaths.set(fd, path);
    return fd;
  });
  patch(fs, "closeSync", (orig) => (...args) => {
    fdPaths.delete(args[0] as number);
    return orig(...args);
  });
  patch(fs, "fsyncSync", (orig) => (...args) => {
    const result = orig(...args);
    const path = fdPaths.get(args[0] as number);
    if (path !== undefined) events.push({ op: "flush", path });
    return result;
  });
  for (const [key, how] of [
    ["renameSync", "rename"],
    ["linkSync", "link"],
  ] as const) {
    patch(fs, key, (orig) => (...args) => {
      const result = orig(...args);
      const from = pathOf(args[0]);
      const to = pathOf(args[1]);
      if (from !== null && to !== null && !namesMadeFile(from, to)) {
        events.push({ op: "place", from, to, how });
      }
      return result;
    });
  }
  for (const [key, how] of [
    ["rename", "rename"],
    ["link", "link"],
  ] as const) {
    patch(fsp, key, (orig) => async (...args) => {
      const result = await orig(...args);
      const from = pathOf(args[0]);
      const to = pathOf(args[1]);
      if (from !== null && to !== null && !namesMadeFile(from, to)) {
        events.push({ op: "place", from, to, how });
      }
      return result;
    });
  }
  patch(fsp, "open", (orig) => async (...args) => {
    const handle = (await orig(...args)) as { sync(): Promise<void> };
    const path = pathOf(args[0]);
    if (path !== null) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        events.push({ op: "flush", path: givenNames.get(path) ?? path });
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  return {
    events,
    stop: () => {
      for (const undo of restore.reverse()) undo();
      syncBuiltinESMExports();
    },
  };
}

const FOLDER_ON_WINDOWS = "has no flush on Windows";

/** How the folder part of a durable placement reads on this platform. */
const FOLDER_EXPECTED = process.platform === "win32" ? FOLDER_ON_WINDOWS : "flushed";

/**
 * Every time something was put at `target`: whether the file put there had been flushed
 * before, and its folder flushed after. One line per placement, for a readable failure.
 */
function placementsOf(events: readonly FsEvent[], target: string): string[] {
  const out: string[] = [];
  events.forEach((event, index) => {
    if (event.op !== "place" || event.to !== target) return;
    const flushedBefore = events
      .slice(0, index)
      .some((e) => e.op === "flush" && e.path === event.from);
    const folderAfter = events
      .slice(index + 1)
      .some((e) => e.op === "flush" && e.path === dirname(target));
    const folder = folderAfter
      ? "flushed"
      : process.platform === "win32"
        ? FOLDER_ON_WINDOWS
        : "NOT flushed";
    out.push(
      `${basename(target)} by ${event.how}: file ${flushedBefore ? "flushed" : "NOT flushed"}, folder ${folder}`,
    );
  });
  return out;
}

const dirs: string[] = [];
const daemons: AstraDaemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("her key files and sealed state reach the disk before they replace what was there", () => {
  it("key slots, recovery envelope, keys sealed with her data key, the keystore and sealed files are flushed, then placed, then their folder flushed", async () => {
    delete process.env["ASTRA_NAVI_PASSPHRASE"];
    const dataDir = await tempDir("astra-durable-data-");
    const workspace = await tempDir("astra-durable-ws-");
    const keystore = await tempDir("astra-durable-keystore-");
    const watch = watchFlushes();
    let dataFiles: string[];
    try {
      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: workspace,
        startIpcServer: false,
        skipBackgroundTimers: true,
        ...fileKeyring(keystore),
      });
      daemons.push(daemon);
      await daemon.start();
      await daemon.getMemoryStore()?.save({ kind: "fact", text: "Durable canary" });
      const enc = daemon.getEncryptedStore();
      if (!enc) throw new Error("no store");
      const recoveryKey = enc.takePendingRecoveryKey() ?? "";
      expect(enc.acknowledgeRecoveryKey(recoveryKey)).toBe(true);
      await enc.createRecoveryEnvelope("durable-recovery-passphrase");
      await enc.rotateKey(randomBytes(32));
      await daemon.stop();
      dataFiles = await readdir(dataDir);
    } finally {
      watch.stop();
    }

    const placedHere = (name: string): string[] => placementsOf(watch.events, join(dataDir, name));
    // The key slots were written at the first start, at the confirmation and by the key
    // change: every time durably.
    const slots = placedHere(KEY_SLOTS_FILE);
    expect(slots.length).toBeGreaterThanOrEqual(3);
    expect(slots.filter((line) => line.includes("NOT"))).toEqual([]);
    expect(placedHere(RECOVERY_ENVELOPE_FILE)).toEqual([
      `${RECOVERY_ENVELOPE_FILE} by rename: file flushed, folder ${FOLDER_EXPECTED}`,
    ]);
    // Keys sealed with her data key, made once (linked into place) and re-sealed by the change.
    const keyFiles = dataFiles.filter((name) => name.endsWith("-key.enc"));
    expect(keyFiles).toEqual(expect.arrayContaining(["content-key.enc"]));
    for (const name of keyFiles) {
      const placed = placedHere(name);
      expect(placed.length, name).toBeGreaterThanOrEqual(1);
      expect(
        placed.filter((line) => line.includes("NOT")),
        name,
      ).toEqual([]);
    }
    // Every other sealed file in the folder, as far as it was placed by a rename or link.
    for (const name of dataFiles.filter((n) => n.endsWith(".enc"))) {
      expect(
        placedHere(name).filter((line) => line.includes("NOT")),
        name,
      ).toEqual([]);
    }
    // The data key the keyring keeps, in the app's keystore folder.
    const blobs = (await readdir(keystore)).filter((name) => name.endsWith(".safe"));
    expect(blobs.length).toBeGreaterThan(0);
    for (const name of blobs) {
      const placed = placementsOf(watch.events, join(keystore, name));
      expect(placed.length, name).toBeGreaterThanOrEqual(1);
      expect(
        placed.filter((line) => line.includes("NOT")),
        name,
      ).toEqual([]);
    }
    // And it all still opens.
    new EncryptedStore({ dataDir, ...fileKeyring(keystore) }).verifyKeyAccess();
  });
});
