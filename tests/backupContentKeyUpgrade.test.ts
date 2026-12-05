import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ActionLog } from "../src/core/actionLog.ts";
import { CostAuditLog } from "../src/core/costAudit.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { sealMeta } from "../src/core/sealedColumns.ts";
import { establishSealedSince } from "../src/core/sealedSince.ts";
import { HerStore } from "../src/core/store.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import { rewriteArchive } from "./helpers/anprofArchive.ts";
import { cleanUpRigs, makeRig, newDaemon, type Rig, storeOf } from "./helpers/keysAndCopiesRig.ts";

/**
 * A folder whose content key was made by a program that keyed nothing else (one that only
 * opened her.db, a start cut short) still owes the upgrade of her.db's older chains, which
 * `content-key-upgrade.enc` says. A profile backup made then must carry that note with the
 * her.db it is about: without it, the next start after a restore takes the restored older
 * chains for ones someone put there, and they read as broken for good. The same holds for a
 * backup from before the content key: the restore makes the key (and so the note) while it
 * re-seals the backup, and both go into place with the restored her.db.
 */

const UPGRADE_NOTE = "content-key-upgrade.enc";
const BACKUP_PASSPHRASE = "fake-test-backup-passphrase";
const OLD_TOOLS = ["older_tool_1", "older_tool_2", "older_tool_3"];
const OLD_TASKS = ["older-cost-1", "older-cost-2", "older-cost-3"];

let savedHome: string | undefined;
beforeEach(() => {
  savedHome = process.env["HOME"];
});
afterEach(async () => {
  await cleanUpRigs();
  if (savedHome === undefined) Reflect.deleteProperty(process.env, "HOME");
  else process.env["HOME"] = savedHome;
});

/** A rig whose home folder is its own: her skill loader never reads the real one. */
async function rigFor(prefix: string): Promise<Rig> {
  const rig = await makeRig(prefix);
  const home = join(rig.root, "home");
  await mkdir(home, { recursive: true });
  process.env["HOME"] = home;
  return rig;
}

async function start(rig: Rig): Promise<AstraDaemon> {
  const daemon = newDaemon(rig, { cacheDirOverride: join(rig.root, "cache") });
  await daemon.start();
  return daemon;
}

/**
 * What a version without a content key left in her.db: her action record and her cost log,
 * each chained with plain SHA-256, and a row found by a value that opening her.db with her key
 * keys (so the first program to open it makes the content key).
 */
async function olderHerDb(rig: Rig): Promise<void> {
  await mkdir(rig.dataDir, { recursive: true });
  const plain = new HerStore(join(rig.dataDir, "her.db"));
  const actions = new ActionLog(join(rig.dataDir, "actions.jsonl"), undefined, plain);
  await actions.load();
  OLD_TOOLS.forEach((tool, i) => {
    actions.add({
      at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      tool,
      detail: `what ${tool} did`,
      outcome: "done",
      asked: false,
      by: "her",
    });
  });
  expect(actions.verifyChain().ok).toBe(true);
  const cost = new CostAuditLog({ store: plain });
  await cost.load();
  OLD_TASKS.forEach((taskId, i) => {
    cost.record({ taskId, kind: "model_call", inputTokens: i + 1, explicitCostUsd: i + 1 });
  });
  await cost.flush();
  expect(cost.verifyChain().ok).toBe(true);
  plain.run(
    "INSERT INTO sync_meta (key, meta) VALUES (?, ?)",
    "older-sync-note",
    sealMeta(null, "sync_meta", ["older-sync-note"], { value: "1" }),
  );
  plain.close();
  expect(existsSync(join(rig.dataDir, "content-key.enc"))).toBe(false);
}

function expectAllThere(daemon: AstraDaemon, label: string): void {
  const actions = daemon.getActionLog();
  expect(actions?.verifyChain(), label).toEqual(expect.objectContaining({ ok: true }));
  const tools = (actions?.recent(50) ?? []).map((entry) => entry.tool);
  for (const tool of OLD_TOOLS) {
    expect(
      tools.filter((t) => t === tool),
      `${label}: ${tool}`,
    ).toHaveLength(1);
  }
  const cost = daemon.getSafetyHandle()?.costAudit;
  expect(cost?.verifyChain(), label).toEqual(expect.objectContaining({ ok: true }));
  const tasks = (cost?.query({ limit: 50 }) ?? []).map((entry) => entry.taskId);
  for (const task of OLD_TASKS) {
    expect(
      tasks.filter((t) => t === task),
      `${label}: ${task}`,
    ).toHaveLength(1);
  }
}

describe("a profile backup made while her.db's older chains are still to be keyed", () => {
  it("carries the note that says so: restored, the next start keys them, and every entry is there once", async () => {
    const source = await rigFor("astra-backup-owed-source-");
    await olderHerDb(source);
    // A program of hers opened her.db and stopped: the key and the note, nothing keyed.
    const enc = storeOf(source);
    new HerStore(join(source.dataDir, "her.db"), { encryptedStore: enc }).close();
    expect(existsSync(join(source.dataDir, "content-key.enc"))).toBe(true);
    expect(existsSync(join(source.dataDir, UPGRADE_NOTE))).toBe(true);
    const archive = join(source.root, "owed.anprof");
    await exportProfileBackup(source.dataDir, archive, {
      passphrase: BACKUP_PASSPHRASE,
      encryptedStore: storeOf(source),
    });

    // Restored over a profile whose own upgrade is long done.
    const target = await rigFor("astra-backup-owed-target-");
    await (await start(target)).stop();
    expect(existsSync(join(target.dataDir, UPGRADE_NOTE))).toBe(false);
    const targetStore = storeOf(target);
    targetStore.verifyKeyAccess();
    await importProfileBackup(archive, target.dataDir, {
      passphrase: BACKUP_PASSPHRASE,
      targetEncryptedStore: targetStore,
    });

    const after = await start(target);
    expectAllThere(after, "after the restore");
    await after.stop();
    expect(existsSync(join(target.dataDir, UPGRADE_NOTE)), "the upgrade is done").toBe(false);
  }, 180_000);
});

describe("a profile backup made after a start cut short between the note and the key", () => {
  it("holds each once, and restored, the next start keys the older chains", async () => {
    const source = await rigFor("astra-backup-note-only-source-");
    await olderHerDb(source);
    // The note is written first, then the key: a start cut short between them leaves this.
    // (Before either, that start noted which plain files the older version left: her.db.)
    establishSealedSince(storeOf(source), { sealedBefore: false });
    storeOf(source).writeEncryptedSync(UPGRADE_NOTE, JSON.stringify({ v: 1 }));
    const archive = join(source.root, "note-only.anprof");
    const summary = await exportProfileBackup(source.dataDir, archive, {
      passphrase: BACKUP_PASSPHRASE,
      encryptedStore: storeOf(source),
    });
    const names = summary.files.map((file) => file.name);
    expect(names.filter((name) => name === UPGRADE_NOTE)).toHaveLength(1);
    expect(names.filter((name) => name === "content-key.enc")).toHaveLength(1);

    const target = await rigFor("astra-backup-note-only-target-");
    await (await start(target)).stop();
    const targetStore = storeOf(target);
    targetStore.verifyKeyAccess();
    await importProfileBackup(archive, target.dataDir, {
      passphrase: BACKUP_PASSPHRASE,
      targetEncryptedStore: targetStore,
    });

    const after = await start(target);
    expectAllThere(after, "after the restore");
    await after.stop();
  }, 180_000);
});

describe("a profile backup from before the content key", () => {
  it("restored, gets the key and the note the restore made: the next start keys its older chains, and every entry is there once", async () => {
    const source = await rigFor("astra-backup-older-source-");
    await olderHerDb(source);
    const olderDb = await readFile(join(source.dataDir, "her.db"));
    const archive = join(source.root, "older.anprof");
    await exportProfileBackup(source.dataDir, archive, {
      passphrase: BACKUP_PASSPHRASE,
      encryptedStore: storeOf(source),
    });
    // As a version from before the content key made it: its her.db, and no key or note.
    await rewriteArchive(archive, BACKUP_PASSPHRASE, (files) => {
      files.set("her.db", olderDb);
      files.delete("content-key.enc");
      files.delete(UPGRADE_NOTE);
      return files;
    });

    const target = await rigFor("astra-backup-older-target-");
    await (await start(target)).stop();
    const targetStore = storeOf(target);
    targetStore.verifyKeyAccess();
    await importProfileBackup(archive, target.dataDir, {
      passphrase: BACKUP_PASSPHRASE,
      targetEncryptedStore: targetStore,
    });

    const after = await start(target);
    expectAllThere(after, "after the restore");
    await after.stop();
    expect(existsSync(join(target.dataDir, UPGRADE_NOTE)), "the upgrade is done").toBe(false);
  }, 180_000);
});
