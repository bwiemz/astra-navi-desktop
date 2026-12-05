import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A data folder from a version without `content-key.enc` holds her action record chained with
 * plain SHA-256, and a plain copy of her cost log. The first start of a newer version keys
 * the chains (and moves the cost log into her.db) once. The app, the background service and
 * the `astra` command can start together: the first to open her.db makes the content key,
 * and the second, waiting for it, then finds the key there and reaches the record before the
 * first does. It must not take the plain chain for one someone put there (a chain that reads
 * as broken for good), nor delete the cost log unread, nor bring either over twice. Here the
 * second program runs its whole start in the moment the first, having made the key, begins
 * to load her action record.
 *
 * The key can also be made by a program of hers that keys neither (one that only opened
 * her.db, a change of key, a start cut short), so the upgrade is owed until a start does it.
 * That is kept in `content-key-upgrade.enc`, a sealed note written before the key, which must
 * live through what the folder may meet meanwhile: a change of key, a start without the key
 * and the recovery key, and a profile restored over it.
 */

const race = vi.hoisted(() => ({
  /** Runs once, when a program first looks at the older version's action file. */
  beforeActionFile: null as null | (() => Promise<void>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const hook = race.beforeActionFile;
      if (hook && String(args[0]).endsWith("actions.jsonl")) {
        race.beforeActionFile = null;
        await hook();
      }
      return actual.lstat(...args);
    },
  };
});

import { ActionLog } from "../src/core/actionLog.ts";
import { CostAuditLog } from "../src/core/costAudit.ts";
import { type EncryptedStore, KeyUnavailableError } from "../src/core/encryptedStore.ts";
import { recoverEncryptedStoreAccess } from "../src/core/keyRecovery.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { sealMeta } from "../src/core/sealedColumns.ts";
import { HerStore } from "../src/core/store.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  boot,
  cleanUpRigs,
  makeRig,
  newDaemon,
  PROBE,
  type Rig,
  storeOf,
} from "./helpers/keysAndCopiesRig.ts";

afterEach(async () => {
  race.beforeActionFile = null;
  await cleanUpRigs();
});

const OLD_TOOLS = ["older_tool_1", "older_tool_2", "older_tool_3"];
/** Named here, not imported, so that the same test runs against a version without it. */
const UPGRADE_NOTE = "content-key-upgrade.enc";
const OLD_TASKS = ["older-cost-1", "older-cost-2", "older-cost-3"];

/** What a version without a content key left: plain her.db rows, plain chains, a plain cost log. */
async function olderDataFolder(rig: Rig): Promise<void> {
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
  // A row found by a value (now kept as its keyed digest): opening her.db with her key keys
  // it, so the first program to open it makes the content key there and then.
  plain.run(
    "INSERT INTO sync_meta (key, meta) VALUES (?, ?)",
    "older-sync-note",
    sealMeta(null, "sync_meta", ["older-sync-note"], { value: "1" }),
  );
  plain.close();
  // The cost log as it was kept then: only in a plain file beside her.db.
  const cost = new CostAuditLog({ file: join(rig.dataDir, "cost-audit.jsonl") });
  OLD_TASKS.forEach((taskId, i) => {
    cost.record({ taskId, kind: "model_call", inputTokens: i + 1, explicitCostUsd: i + 1 });
  });
  await cost.flush();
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

describe("two of her programs starting together on a folder from before the content key", () => {
  it("keys the action record and moves the cost log in exactly once, losing nothing", async () => {
    const rig = await makeRig("astra-content-key-upgrade-");
    await olderDataFolder(rig);

    const second = newDaemon(rig);
    let secondStarted: Promise<void> | null = null;
    race.beforeActionFile = async () => {
      // By now the first has made the content key (opening her.db keyed the row above).
      expect(existsSync(join(rig.dataDir, "content-key.enc"))).toBe(true);
      secondStarted = second.start();
      await secondStarted;
    };
    const first = newDaemon(rig);
    await first.start();
    expect(race.beforeActionFile).toBeNull();
    await secondStarted;

    expectAllThere(first, "first");
    expectAllThere(second, "second");
    for (const name of ["cost-audit.jsonl", "cost-audit.jsonl.tmp", "actions.jsonl"]) {
      expect(existsSync(join(rig.dataDir, name)), name).toBe(false);
    }
    await first.stop();
    await second.stop();

    // And so it stays: the next start finds a keyed record and every entry once.
    expectAllThere(await boot(rig), "next start");
  }, 120_000);
});

/** What a program of hers that opens her.db and stops leaves: the content key, nothing keyed. */
function makeKeyAndStop(rig: Rig): EncryptedStore {
  const enc = storeOf(rig);
  new HerStore(join(rig.dataDir, "her.db"), { encryptedStore: enc }).close();
  expect(existsSync(join(rig.dataDir, "content-key.enc"))).toBe(true);
  return enc;
}

/** Every file under `dir` with its bytes, to tell whether anything at all was changed. */
function folderBytes(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const full = join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.set(full.slice(dir.length + 1), readFileSync(full).toString("hex"));
    }
  };
  walk(dir);
  return out;
}

function sealedNote(rig: Rig): string | null {
  const file = join(rig.dataDir, UPGRADE_NOTE);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

async function expectUpgradeFinished(rig: Rig, label: string): Promise<void> {
  const daemon = await boot(rig);
  expectAllThere(daemon, label);
  for (const name of ["cost-audit.jsonl", "cost-audit.jsonl.tmp", UPGRADE_NOTE]) {
    expect(existsSync(join(rig.dataDir, name)), `${label}: ${name}`).toBe(false);
  }
  await daemon.stop();
}

describe("an upgrade to keyed digests begun by a program that keyed nothing", () => {
  it("is finished by the next start, losing nothing", async () => {
    const rig = await makeRig("astra-content-key-owed-");
    await olderDataFolder(rig);
    makeKeyAndStop(rig);
    const owed = sealedNote(rig);

    await expectUpgradeFinished(rig, "next start");
    expect(owed, "the note was written with the key").not.toBeNull();
    // And so it stays.
    expectAllThere(await boot(rig), "the start after");
  }, 120_000);

  it("lives through a change of key in between: the note is sealed again with the rest", async () => {
    const rig = await makeRig("astra-content-key-owed-rotate-");
    await olderDataFolder(rig);
    makeKeyAndStop(rig);
    const before = sealedNote(rig);

    await storeOf(rig).rotateKey(randomBytes(32));
    const after = sealedNote(rig);

    await expectUpgradeFinished(rig, "after a change of key");
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(after, "sealed again under the new key").not.toBe(before);
  }, 120_000);

  it("is left as it is by a start without the key, and finished once the recovery key opens it", async () => {
    const rig = await makeRig("astra-content-key-owed-locked-");
    await olderDataFolder(rig);
    const enc = makeKeyAndStop(rig);
    const recoveryKey = enc.takePendingRecoveryKey() ?? "";
    expect(recoveryKey).toMatch(/^ANRK1-/);
    expect(enc.acknowledgeRecoveryKey(recoveryKey)).toBe(true);
    const untouched = folderBytes(rig.dataDir);

    // Her key is lost: she does not start, and nothing in the folder is written or removed.
    rig.keyring.map.clear();
    await expect(newDaemon(rig).start()).rejects.toBeInstanceOf(KeyUnavailableError);
    expect(folderBytes(rig.dataDir)).toEqual(untouched);

    const recovered = await recoverEncryptedStoreAccess({
      dataDir: rig.dataDir,
      recoveryKey,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });
    expect(recovered.method).toBe("recovery-key");
    await expectUpgradeFinished(rig, "after recovery");
    expect(untouched.has(UPGRADE_NOTE), "the note was there all along").toBe(true);
  }, 120_000);

  it("is replaced by the profile's own state when a profile is restored over it", async () => {
    // A profile from a machine that finished its upgrade.
    const machineA = await makeRig("astra-content-key-owed-profile-a-");
    await olderDataFolder(machineA);
    await (await boot(machineA)).stop();
    const archive = join(machineA.root, "profile.anprof");
    await exportProfileBackup(machineA.dataDir, archive, {
      passphrase: "fake-test-passphrase-not-a-secret",
      encryptedStore: storeOf(machineA),
    });

    // Restored on a machine whose own upgrade is owed: the note belonged to what was here.
    const machineB = await makeRig("astra-content-key-owed-profile-b-");
    await olderDataFolder(machineB);
    makeKeyAndStop(machineB);
    const owed = sealedNote(machineB);
    const target = storeOf(machineB);
    target.verifyKeyAccess();
    await importProfileBackup(archive, machineB.dataDir, {
      passphrase: "fake-test-passphrase-not-a-secret",
      targetEncryptedStore: target,
    });
    expect(owed).not.toBeNull();
    expect(sealedNote(machineB), "the restore took the old profile's note out").toBeNull();

    // The restored records read whole, each entry once; the old profile's plain log is not
    // brought into them.
    await expectUpgradeFinished(machineB, "restored profile");
  }, 120_000);
});
