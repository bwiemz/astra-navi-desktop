import { readdir } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import type { TurnTrace } from "../src/core/trace.ts";
import { boot, cleanUpRigs, makeRig, storeOf } from "./helpers/keysAndCopiesRig.ts";
import { isMadeBeside } from "./helpers/madeBeside.ts";

/**
 * A profile restore replaces her sealed files, her.db and the note of which plain files are
 * hers, and keeps copies of what it replaced: each must reach the disk before it takes the
 * place of what was there, as a key change's files do. Each is written to a file beside it
 * that is flushed (fsync) before it is renamed into place, and the folder is flushed after.
 * Watched through the `node:fs` calls the product itself makes, as keyFilesDurable.test.ts does.
 * Windows has no folder flush (src/core/durableFile.ts): there the order is "flushed, then
 * placed", as keyFilesDurable.test.ts expects it too.
 */

afterEach(cleanUpRigs);

const nodeRequire = createRequire(import.meta.url);
type AnyFn = (...args: unknown[]) => unknown;
type FsEvent = { op: "flush"; path: string } | { op: "place"; from: string; to: string };

/**
 * Records every flush and rename this process makes through `node:fs/promises`, until `stop`.
 * A file made beside its name is flushed under the name a link gives it (`isMadeBeside`).
 */
function watchFlushes(): { events: FsEvent[]; stop: () => void } {
  const fsp = nodeRequire("node:fs/promises") as Record<string, unknown>;
  const events: FsEvent[] = [];
  const restore: (() => void)[] = [];
  const patch = (key: string, wrap: (o: AnyFn) => AnyFn): void => {
    const orig = fsp[key] as AnyFn;
    fsp[key] = wrap(orig);
    restore.push(() => {
      fsp[key] = orig;
    });
  };
  const pathOf = (p: unknown): string | null =>
    typeof p === "string" ? resolve(p) : Buffer.isBuffer(p) ? resolve(p.toString("utf8")) : null;
  /** A file made beside its name (see `isMadeBeside`), and the name a link then gave it. */
  const givenNames = new Map<string, string>();
  patch("link", (orig) => async (...args) => {
    const result = await orig(...args);
    const from = pathOf(args[0]);
    const to = pathOf(args[1]);
    if (from !== null && to !== null && isMadeBeside(from)) givenNames.set(from, to);
    return result;
  });
  patch("rename", (orig) => async (...args) => {
    const result = await orig(...args);
    const from = pathOf(args[0]);
    const to = pathOf(args[1]);
    if (from !== null && to !== null) events.push({ op: "place", from, to });
    return result;
  });
  patch("open", (orig) => async (...args) => {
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

/** Each placement of a file into `dir`: flushed before, and its folder flushed after. */
function placementsInto(events: readonly FsEvent[], dir: string): string[] {
  const out: string[] = [];
  events.forEach((event, index) => {
    if (event.op !== "place" || dirname(event.to) !== dir) return;
    const flushedBefore = events
      .slice(0, index)
      .some((e) => e.op === "flush" && e.path === event.from);
    const folderAfter = events.slice(index + 1).some((e) => e.op === "flush" && e.path === dir);
    const folder = folderAfter
      ? "flushed"
      : process.platform === "win32"
        ? "has no flush on Windows"
        : "NOT flushed";
    out.push(
      `${basename(event.to)}: file ${flushedBefore ? "flushed" : "NOT flushed"}, folder ${folder}`,
    );
  });
  return out;
}

describe("a profile restore", () => {
  it("flushes each file it puts in place, and the folder after, as a key change does", async () => {
    const from = await makeRig("astra-restore-durable-from-");
    const a = await boot(from);
    await a.getMemoryStore()?.save({ kind: "fact", text: "A note of the backup" });
    a.getTraceFile().append({ n: 1 } as unknown as TurnTrace);
    await a.getTraceFile().whenWritten();
    await a.stop();
    const archive = join(from.root, "profile.anprof");
    await exportProfileBackup(from.dataDir, archive, {
      passphrase: "restore-durable",
      encryptedStore: storeOf(from),
    });
    const to = await makeRig("astra-restore-durable-to-");
    await (await boot(to)).stop();

    const watch = watchFlushes();
    let result: Awaited<ReturnType<typeof importProfileBackup>>;
    try {
      result = await importProfileBackup(archive, to.dataDir, {
        passphrase: "restore-durable",
        targetEncryptedStore: storeOf(to),
      });
    } finally {
      watch.stop();
    }
    const dataDir = resolve(to.dataDir);
    const placed = placementsInto(watch.events, dataDir);
    // Her sealed files, her.db and the note, each in place.
    for (const name of ["her.db", "memory.enc", "config.enc", "traces.enc", "sealed-since.enc"]) {
      expect(
        placed.some((line) => line.startsWith(`${name}:`)),
        name,
      ).toBe(true);
    }
    expect(placed.filter((line) => line.includes("NOT"))).toEqual([]);
    // The copies of what it replaced, too.
    const snapshot = resolve(result.backupSnapshotDir ?? "");
    const copies = placementsInto(watch.events, snapshot);
    expect(copies.length).toBe((await readdir(snapshot)).length);
    expect(copies.filter((line) => line.includes("NOT"))).toEqual([]);
  }, 120_000);
});
