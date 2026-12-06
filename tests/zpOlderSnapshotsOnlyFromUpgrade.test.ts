import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SnapshotUndoManager,
  type SnapshotRecord,
  type UndoResult,
} from "../src/core/snapshotUndo.ts";
import { SnapshotVault } from "../src/core/snapshotVault.ts";
import {
  asAnOlderVersionLeftIt,
  boot,
  cleanUpRigs,
  contentsOf,
  makeRig,
  rpc,
  snapshotsOf,
  storeOf,
  type Rig,
} from "./helpers/keysAndCopiesRig.ts";
import { CHMOD_CAN_DENY_READ } from "./helpers/posixModes.ts";

/**
 * Plain undo copies under `snapshots/` (a folder named by its id, with a readable
 * `manifest.json`) are sealed only when an older version left them: at the first start of
 * this version, which notes them (`snapshot-upgrade.enc`, sealed) before anything else, and
 * at later starts for those it could not seal then. A plain folder that turns up after that
 * was put there by someone who can write to the data folder without her key: it is never
 * sealed and never undone, only named as left where it is. And whatever a record says, undo
 * checks every place it would change, as a capture checks one, before anything is written.
 */

const OLD_TEXT = "The draft as it was before.\n";
const HER_REWRITE = "Her rewrite.\n";
const PLANTED = "Text someone else wants written here.\n";
const USERS_OWN = "The user's own text, as it is now.\n";

afterEach(cleanUpRigs);

function snapshotRootOf(rig: Rig): string {
  return join(rig.dataDir, "snapshots");
}

/** A plain undo copy of `path`, as an older version made one; `change` then changes it. */
async function plainCopy(rig: Rig, path: string, change: () => Promise<void>): Promise<string> {
  const older = new SnapshotUndoManager({
    unsealedForTestsOnly: true,
    snapshotRoot: snapshotRootOf(rig),
    home: rig.root,
    privateDirs: [rig.dataDir],
    enableNativeSnapshots: false,
  });
  const snap = await older.capturePreChange({
    tool: "write_file",
    paths: [path],
    reason: "write_file",
    workspace: rig.workspace,
  });
  await change();
  await older.recordPostChange(snap.snapshotId);
  return snap.snapshotId;
}

/** Edits the readable record of a plain undo copy. */
async function editPlainRecord(
  rig: Rig,
  snapshotId: string,
  edit: (record: SnapshotRecord) => void,
): Promise<void> {
  const file = join(snapshotRootOf(rig), snapshotId, "manifest.json");
  const record = JSON.parse(await readFile(file, "utf8")) as SnapshotRecord;
  edit(record);
  await writeFile(file, JSON.stringify(record, null, 2));
}

/** What the note of an older version's plain copies says, opened with her key. */
async function upgradeNote(rig: Rig): Promise<unknown> {
  return JSON.parse((await storeOf(rig).readEncrypted("snapshot-upgrade.enc")).toString("utf8"));
}

describe("plain undo copies are sealed only from an older version", () => {
  it("a plain folder planted after the data folder was brought forward is not sealed, is named as left behind, and is not undone", async () => {
    const rig = await makeRig("astra-zp-planted-snap-");
    // This version has started on this data folder: it has been brought forward.
    await (await boot(rig)).stop();

    // Someone who can write to the data folder, without her key, plants a plain copy whose
    // undo would write their text over a file in the workspace.
    const target = join(rig.workspace, "notes.md");
    await writeFile(target, PLANTED);
    const planted = await plainCopy(rig, target, () => writeFile(target, USERS_OWN));
    const plantedDir = join(snapshotRootOf(rig), planted);
    const before = contentsOf(plantedDir);

    const daemon = await boot(rig);
    // Not sealed: still there exactly as it was, and no sealed copy was made of it.
    expect(readdirSync(snapshotRootOf(rig))).toEqual([planted]);
    expect(contentsOf(plantedDir)).toEqual(before);
    expect(daemon.getLegacyLeftBehind()).toContainEqual({
      path: `snapshots/${planted}`,
      why: "not-recognised",
    });

    const refused = (await rpc(daemon, "safety.undo", { snapshotId: planted })) as UndoResult;
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/not found/i);
    expect(refused.error).toMatch(/left where it is/i);
    expect(await readFile(target, "utf8")).toBe(USERS_OWN);
    await expect(snapshotsOf(daemon).getSnapshot(planted)).resolves.toBeNull();
    expect(readdirSync(snapshotRootOf(rig))).toEqual([planted]);
  }, 120_000);

  it("an older version's genuine plain copy is sealed at the first start and undone", async () => {
    const rig = await makeRig("astra-zp-older-snap-");
    await (await boot(rig)).stop();
    await asAnOlderVersionLeftIt(rig);
    const file = join(rig.workspace, "draft.md");
    await writeFile(file, OLD_TEXT);
    const snapshotId = await plainCopy(rig, file, () => writeFile(file, HER_REWRITE));

    const daemon = await boot(rig);
    const names = readdirSync(snapshotRootOf(rig));
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^s-[0-9a-f]{32}$/);
    expect(
      daemon.getLegacyLeftBehind().filter((left) => left.path.startsWith("snapshots/")),
    ).toEqual([]);

    const undone = (await rpc(daemon, "safety.undo", { snapshotId })) as UndoResult;
    expect(undone.error).toBeUndefined();
    expect(undone.ok).toBe(true);
    expect(await readFile(file, "utf8")).toBe(OLD_TEXT);
    // Sealed, so no longer owed: the note names nothing now.
    expect(await upgradeNote(rig)).toEqual({ v: 1, copies: {} });
  }, 120_000);

  it("one that could not be sealed at the first start is sealed at a later one, and a folder planted between those starts is not", async (ctx) => {
    // A record that cannot be read for now is made with chmod 0, which Windows does not
    // honour: there the file stays readable and is sealed at once.
    if (!CHMOD_CAN_DENY_READ) ctx.skip("chmod 0 leaves a file readable on Windows");
    const rig = await makeRig("astra-zp-later-snap-");
    await (await boot(rig)).stop();
    await asAnOlderVersionLeftIt(rig);
    const file = join(rig.workspace, "draft.md");
    await writeFile(file, OLD_TEXT);
    const older = await plainCopy(rig, file, () => writeFile(file, HER_REWRITE));
    const olderDir = join(snapshotRootOf(rig), older);

    // Its record cannot be read at the first start (EACCES, as an EIO or EMFILE would do).
    const manifest = join(olderDir, "manifest.json");
    await chmod(manifest, 0o000);
    try {
      const first = await boot(rig);
      expect(existsSync(olderDir)).toBe(true);
      expect(
        first.getLegacyLeftBehind().filter((left) => left.path.startsWith("snapshots/")),
      ).toEqual([]);
      await first.stop();
    } finally {
      await chmod(manifest, 0o600);
    }

    // Between the two starts, someone plants a plain copy beside it.
    const target = join(rig.workspace, "notes.md");
    await writeFile(target, PLANTED);
    const planted = await plainCopy(rig, target, () => writeFile(target, USERS_OWN));
    const plantedDir = join(snapshotRootOf(rig), planted);
    const plantedBefore = contentsOf(plantedDir);

    const later = await boot(rig);
    // The older version's copy is sealed now; the planted one is left exactly as it was.
    expect(existsSync(olderDir)).toBe(false);
    expect(contentsOf(plantedDir)).toEqual(plantedBefore);
    const names = readdirSync(snapshotRootOf(rig)).sort();
    expect(names).toHaveLength(2);
    expect(names.filter((name) => /^s-[0-9a-f]{32}$/.test(name))).toHaveLength(1);
    expect(names).toContain(planted);
    expect(later.getLegacyLeftBehind()).toContainEqual({
      path: `snapshots/${planted}`,
      why: "not-recognised",
    });

    const undone = (await rpc(later, "safety.undo", { snapshotId: older })) as UndoResult;
    expect(undone.error).toBeUndefined();
    expect(undone.ok).toBe(true);
    expect(await readFile(file, "utf8")).toBe(OLD_TEXT);

    const refused = (await rpc(later, "safety.undo", { snapshotId: planted })) as UndoResult;
    expect(refused.ok).toBe(false);
    expect(await readFile(target, "utf8")).toBe(USERS_OWN);
    expect(await upgradeNote(rig)).toEqual({ v: 1, copies: {} });
  }, 120_000);

  it("one that could not be sealed at the first start, its record changed before a later one, is not sealed then", async (ctx) => {
    // A record that cannot be read for now is made with chmod 0, which Windows does not
    // honour: there the file stays readable and is sealed at once.
    if (!CHMOD_CAN_DENY_READ) ctx.skip("chmod 0 leaves a file readable on Windows");
    const rig = await makeRig("astra-zp-changed-snap-");
    await (await boot(rig)).stop();
    await asAnOlderVersionLeftIt(rig);
    const file = join(rig.workspace, "draft.md");
    await writeFile(file, OLD_TEXT);
    const older = await plainCopy(rig, file, () => writeFile(file, HER_REWRITE));
    const olderDir = join(snapshotRootOf(rig), older);

    // Its record is read and noted at the first start, but its copy of the file cannot be
    // read then, so it is not sealed.
    const copy = join(olderDir, "files", readdirSync(join(olderDir, "files"))[0] ?? "");
    await chmod(copy, 0o000);
    try {
      const first = await boot(rig);
      expect(existsSync(olderDir)).toBe(true);
      await first.stop();
    } finally {
      await chmod(copy, 0o600);
    }

    // Between the starts, someone rewrites its record so that undo would write the copy over
    // another file, one that looks as the record says it was left.
    const target = join(rig.workspace, "notes.md");
    await writeFile(target, USERS_OWN);
    const targetNow = createHash("sha256")
      .update(await readFile(target))
      .digest("hex");
    await editPlainRecord(rig, older, (record) => {
      const [entry] = record.targets;
      if (!entry) throw new Error("no target");
      entry.path = target;
      entry.sha256After = targetNow;
    });
    const before = contentsOf(olderDir);

    const later = await boot(rig);
    expect(contentsOf(olderDir)).toEqual(before);
    expect(readdirSync(snapshotRootOf(rig))).toEqual([older]);
    expect(later.getLegacyLeftBehind()).toContainEqual({
      path: `snapshots/${older}`,
      why: "not-recognised",
    });
    const refused = (await rpc(later, "safety.undo", { snapshotId: older })) as UndoResult;
    expect(refused.ok).toBe(false);
    expect(await readFile(target, "utf8")).toBe(USERS_OWN);
    expect(await readFile(file, "utf8")).toBe(HER_REWRITE);
    // No longer owed: it is not what an older version left.
    expect(await upgradeNote(rig)).toEqual({ v: 1, copies: {} });
  }, 120_000);
});

describe("undo checks every place a record names before anything is written", () => {
  it("a private place is changed back only when its copy was made with leave to change such places", async () => {
    const rig = await makeRig("astra-zp-private-undo-");
    const sshDir = join(rig.root, "home", ".ssh");
    await mkdir(sshDir, { recursive: true });
    const allowed = join(sshDir, "authorized_keys");
    const notAllowed = join(sshDir, "config");
    await writeFile(allowed, "ssh-ed25519 AAAA the user's own key\n");
    await writeFile(notAllowed, "Host home\n");

    const daemon = await boot(rig);
    const manager = snapshotsOf(daemon);
    const ids: string[] = [];
    for (const [path, changed] of [
      [allowed, "ssh-ed25519 BBBB someone else's key\n"],
      [notAllowed, "Host elsewhere\n"],
    ] as const) {
      const snap = await manager.capturePreChange({
        tool: "write_file",
        paths: [path],
        reason: "write_file",
        workspace: rig.workspace,
        allowPrivate: true,
      });
      await writeFile(path, changed);
      await manager.recordPostChange(snap.snapshotId);
      ids.push(snap.snapshotId);
    }
    await daemon.stop();
    const [allowedId, notAllowedId] = ids as [string, string];

    // The second record, sealed again without that leave: as one made without it would be.
    const vault = new SnapshotVault(storeOf(rig), snapshotRootOf(rig));
    const dirName = vault.dirName(notAllowedId);
    const snapshotDir = join(snapshotRootOf(rig), dirName);
    const record = JSON.parse(
      (await vault.readManifest(snapshotDir, dirName)) ?? "null",
    ) as SnapshotRecord;
    expect(record.allowPrivate).toBe(true);
    delete record.allowPrivate;
    await vault.writeManifest(snapshotDir, dirName, record);

    const again = await boot(rig);
    const copiesBefore = readdirSync(snapshotRootOf(rig)).sort();
    const homeBefore = contentsOf(join(rig.root, "home"));
    const refused = (await rpc(again, "safety.undo", { snapshotId: notAllowedId })) as UndoResult;
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/refused, and nothing was changed/);
    expect(refused.error).toMatch(/private or sensitive/);
    // The reason, never the place.
    expect(refused.error).not.toContain(".ssh");
    expect(refused.error).not.toContain(rig.root);
    expect(contentsOf(join(rig.root, "home"))).toEqual(homeBefore);
    // Nothing was written, not even the copy an undo makes of what it is about to change.
    expect(readdirSync(snapshotRootOf(rig)).sort()).toEqual(copiesBefore);

    const undone = (await rpc(again, "safety.undo", { snapshotId: allowedId })) as UndoResult;
    expect(undone.error).toBeUndefined();
    expect(undone.ok).toBe(true);
    expect(await readFile(allowed, "utf8")).toBe("ssh-ed25519 AAAA the user's own key\n");
    expect(await readFile(notAllowed, "utf8")).toBe("Host elsewhere\n");
  }, 120_000);

  it("an older version's record that names a private place, even claiming leave to change one, is sealed but not undone", async () => {
    const rig = await makeRig("astra-zp-older-private-");
    await (await boot(rig)).stop();
    await asAnOlderVersionLeftIt(rig);
    const sshDir = join(rig.root, "home", ".ssh");
    await mkdir(sshDir, { recursive: true });
    const key = join(sshDir, "authorized_keys");
    await writeFile(key, "ssh-ed25519 AAAA the user's own key\n");

    // A file's copy, its record edited to put it back over a private place instead, to say
    // that place is as the change left it (so nothing looks changed since), and to claim leave
    // to change private places: a plain record can say anything.
    const file = join(rig.workspace, "draft.md");
    await writeFile(file, "ssh-ed25519 CCCC someone else's key\n");
    const toPrivate = await plainCopy(rig, file, () => writeFile(file, HER_REWRITE));
    const keyNow = createHash("sha256")
      .update(await readFile(key))
      .digest("hex");
    await editPlainRecord(rig, toPrivate, (record) => {
      const [target] = record.targets;
      if (!target) throw new Error("no target");
      target.path = key;
      target.sha256After = keyNow;
      record.allowPrivate = true;
    });

    const daemon = await boot(rig);
    // It was an older version's, so it is sealed.
    const copiesBefore = readdirSync(snapshotRootOf(rig)).sort();
    expect(copiesBefore).toHaveLength(1);
    expect(copiesBefore[0]).toMatch(/^s-[0-9a-f]{32}$/);

    const refused = (await rpc(daemon, "safety.undo", { snapshotId: toPrivate })) as UndoResult;
    expect(await readFile(key, "utf8")).toBe("ssh-ed25519 AAAA the user's own key\n");
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/refused, and nothing was changed/);
    expect(refused.error).toMatch(/private or sensitive/);
    expect(refused.error).not.toContain(".ssh");
    expect(readdirSync(snapshotRootOf(rig)).sort()).toEqual(copiesBefore);
  }, 120_000);

  it("an older version's record of a folder that names a file outside that folder is sealed but not undone", async () => {
    const rig = await makeRig("astra-zp-older-outside-");
    await (await boot(rig)).stop();
    await asAnOlderVersionLeftIt(rig);

    // A folder's copy, one of its files edited to lie outside it.
    const folder = join(rig.workspace, "project");
    await mkdir(folder);
    await writeFile(join(folder, "a.txt"), "a as it was\n");
    const outward = await plainCopy(rig, folder, () =>
      writeFile(join(folder, "a.txt"), "a as it is now\n"),
    );
    await editPlainRecord(rig, outward, (record) => {
      const item = record.targets[0]?.dirManifest?.[0];
      if (!item) throw new Error("no file in the folder's copy");
      item.relPath = "../outside.txt";
    });

    const daemon = await boot(rig);
    const copiesBefore = readdirSync(snapshotRootOf(rig)).sort();
    expect(copiesBefore).toHaveLength(1);
    expect(copiesBefore[0]).toMatch(/^s-[0-9a-f]{32}$/);

    const refused = (await rpc(daemon, "safety.undo", { snapshotId: outward })) as UndoResult;
    expect(existsSync(join(rig.workspace, "outside.txt"))).toBe(false);
    expect(await readFile(join(folder, "a.txt"), "utf8")).toBe("a as it is now\n");
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/refused, and nothing was changed/);
    expect(refused.error).toMatch(/outside the folder it was copied from/);
    expect(readdirSync(snapshotRootOf(rig)).sort()).toEqual(copiesBefore);
  }, 120_000);
});
