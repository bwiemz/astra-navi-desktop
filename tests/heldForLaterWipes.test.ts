import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { heldDocumentSchema, type HeldDocument } from "../src/core/heldForLater.ts";
import {
  HELD_FOR_LATER_FILE,
  HELD_FOR_LATER_PLAIN,
  isHeldForLaterSetAside,
} from "../src/core/heldForLaterFiles.ts";
import { quarantineLockedDataDir } from "../src/core/keyRecovery.ts";
import { exportMemoryBundle } from "../src/core/memoryExport.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
} from "../src/core/profileBackup.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { buildRedactedSupportBundle } from "../src/core/supportBundle.ts";

/**
 * What she holds for later (`held-for-later.enc`) goes wherever her other sealed state goes:
 * "Start fresh" takes it and its set-asides, a profile restore takes it out with the old
 * profile, no export carries it, and a damaged copy never stops a key change.
 */

const MARKER = "HELD-MARKER-7f3a";
const PASSPHRASE = "held-wipes-backup-passphrase";
const dirs: string[] = [];

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-held-wipes-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function heldDocument(): HeldDocument {
  return heldDocumentSchema.parse({
    v: 1,
    savedAt: "2026-12-15T12:00:00.000Z",
    baseline: null,
    returnFrom: null,
    lineages: [],
    items: [
      {
        id: "held-1",
        kind: "alert",
        category: "alert",
        urgency: "digestible",
        text: `the words of ${MARKER}`,
        plain: `the plain words of ${MARKER}`,
        heldAt: "2026-12-15T11:00:00.000Z",
        outsideText: false,
        seenOnScreen: [],
        keys: [],
        from: "digest",
      },
    ],
  });
}

async function seedHeld(dir: string, store: EncryptedStore): Promise<void> {
  await new SealedDocument(join(dir, HELD_FOR_LATER_PLAIN), store).write(
    JSON.stringify(heldDocument()),
  );
}

describe("what she holds for later, in the wipes and exports", () => {
  it("Start fresh moves held-for-later.enc and its set-asides into the quarantine folder", async () => {
    const dir = await makeDir();
    const store = new EncryptedStore({ dataDir: dir, key: Buffer.alloc(32, 0x31) });
    await seedHeld(dir, store);
    const setAsides = ["held-for-later.enc.unopened-a1b2c3", "held-for-later.enc.unopened-0f"];
    for (const name of setAsides) await writeFile(join(dir, name), "not openable");
    const other = "zp-list.enc.unopened-d4e5f6";
    await writeFile(join(dir, other), "someone else's set-aside");
    expect(setAsides.every(isHeldForLaterSetAside)).toBe(true);

    const moved = await quarantineLockedDataDir(dir, { confirmQuarantine: true });
    const qDir = moved.quarantineDir;
    if (!qDir) throw new Error("Nothing was set aside.");

    for (const name of [HELD_FOR_LATER_FILE, ...setAsides]) {
      expect(moved.movedFiles, name).toContain(name);
      expect(existsSync(join(dir, name)), name).toBe(false);
      expect(existsSync(join(qDir, name)), name).toBe(true);
    }
    expect(existsSync(join(dir, other))).toBe(true);
    expect(moved.movedFiles).not.toContain(other);
  });

  it("a profile backup leaves held-for-later.enc out, and a restore takes it out with the old profile", async () => {
    const dir = await makeDir();
    const store = new EncryptedStore({ dataDir: dir, key: Buffer.alloc(32, 0x32) });
    await store.writeEncrypted("config.enc", JSON.stringify({ v: 1 }));
    // Held before the backup is made: a backup still names nothing of it (spec §6a).
    await seedHeld(dir, store);
    const archive = join(await makeDir(), "profile.anprof");
    const exported = await exportProfileBackup(dir, archive, {
      passphrase: PASSPHRASE,
      encryptedStore: store,
    });
    const inspected = await inspectProfileBackup(archive, { passphrase: PASSPHRASE });
    for (const summary of [exported, inspected]) {
      const names = [
        ...summary.files.map((file) => file.name),
        ...(summary.skipped ?? []).map((file) => file.name),
      ];
      expect(names).toContain("config.enc");
      expect(names.filter((name) => name.includes("held-for-later"))).toEqual([]);
    }

    const restored = await importProfileBackup(archive, dir, {
      passphrase: PASSPHRASE,
      targetEncryptedStore: store,
    });
    expect(restored.removedFiles).toContain(HELD_FOR_LATER_FILE);
    expect(existsSync(join(dir, HELD_FOR_LATER_FILE))).toBe(false);
  }, 60_000);

  it("neither the support bundle nor memory.export carries what is held", async () => {
    const dir = await makeDir();
    const store = new EncryptedStore({ dataDir: dir, key: Buffer.alloc(32, 0x33) });
    await seedHeld(dir, store);
    expect(existsSync(join(dir, HELD_FOR_LATER_FILE))).toBe(true);

    // The support bundle is built from named fields and is given no data folder: there is no path
    // by which a file of hers gets in. This half pins that shape, so a field that one day reads a
    // file, or a data folder handed in, would show here.
    const support = JSON.stringify(
      buildRedactedSupportBundle({
        appVersion: "1.0.0-rc.1",
        edition: "test",
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        recentErrors: [],
      }),
    );
    const memory = JSON.stringify(
      await exportMemoryBundle({ dataDir: dir, encryptedStore: store, format: "jsonld" }),
    );
    for (const text of [support, memory]) {
      expect(text).not.toContain(MARKER);
      expect(text).not.toContain("held-for-later");
    }
  });

  it("a key change sets a damaged held-for-later.enc aside and completes", async () => {
    const dir = await makeDir();
    await mkdir(dir, { recursive: true });
    const store = new EncryptedStore({ dataDir: dir, key: Buffer.alloc(32, 0x34) });
    await store.writeEncrypted("config.enc", "settings");
    await writeFile(join(dir, HELD_FOR_LATER_FILE), "these bytes are not a sealed envelope");

    const result = await store.rotateKey(Buffer.alloc(32, 0x35));

    expect(result.setAside.map((entry) => entry.name)).toEqual([HELD_FOR_LATER_FILE]);
    const kept = (await readdir(dir)).filter(isHeldForLaterSetAside);
    expect(kept).toHaveLength(1);
    expect(await readFile(join(dir, kept[0] ?? ""), "utf8")).toBe(
      "these bytes are not a sealed envelope",
    );
    // Everything else was re-sealed under the new key.
    const next = new EncryptedStore({ dataDir: dir, key: Buffer.alloc(32, 0x35) });
    expect((await next.readEncrypted("config.enc"))?.toString("utf8")).toBe("settings");
  });
});
