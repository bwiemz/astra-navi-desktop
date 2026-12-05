import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ActionLog, computeActionEntryHash, GENESIS_HASH } from "../src/core/actionLog.ts";
import {
  computeCostAuditHash,
  CostAuditLog,
  registerSafetySubsystem,
  verifyCostAuditChain,
  type CostAuditEntry,
} from "../src/core/costAudit.ts";
import { KEYED_DIGEST_PREFIX, openMeta } from "../src/core/sealedColumns.ts";
import { HerStore } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  createElectronSafeStorageKeyring,
  probeElectronSafeStorage,
  type ElectronSafeStorageLike,
} from "../src/main/safeStorageKeyring.ts";

/**
 * Her action record and cost audit are chained with a keyed digest. An older version's
 * plain SHA-256 chain is keyed once, at the first start that can; after that, anyone who
 * can write her.db could delete or edit entries and chain them again with plain SHA-256.
 * Such entries must never be keyed (re-signed) as hers, and the chain must say it is broken.
 */

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function mockSafeStorage(): ElectronSafeStorageLike {
  const prefix = Buffer.from("TAMPER-SAFE:", "utf8");
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (plainText: string) =>
      Buffer.concat([prefix, Buffer.from(Buffer.from(plainText, "utf8").toString("hex"), "utf8")]),
    decryptString: (encrypted: Buffer) => {
      if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
        throw new Error("Decryption failed");
      }
      return Buffer.from(encrypted.subarray(prefix.length).toString("utf8"), "hex").toString(
        "utf8",
      );
    },
  };
}

async function rig(): Promise<{
  dataDir: string;
  boot: (beforeStart?: (daemon: AstraDaemon) => void) => Promise<AstraDaemon>;
}> {
  const root = await mkdtemp(join(tmpdir(), "astra-keyed-tamper-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const safeStorage = mockSafeStorage();
  const boot = async (beforeStart?: (daemon: AstraDaemon) => void): Promise<AstraDaemon> => {
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: join(root, "workspace"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring: createElectronSafeStorageKeyring(safeStorage, join(root, "keystore"), {
        platform: "linux",
      }),
      secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
    });
    cleanups.push(() => daemon.stop());
    beforeStart?.(daemon);
    await daemon.start();
    return daemon;
  };
  return { dataDir, boot };
}

/** Opens her.db as someone with write access to the folder would, while she is stopped. */
function openRaw(dataDir: string): DatabaseSync {
  const db = new DatabaseSync(join(dataDir, "her.db"));
  cleanups.push(() => {
    if (db.isOpen) db.close();
  });
  return db;
}

// Whoever can edit her.db can delete the marker that says the chain was keyed, too.
const MARKER_CASES = [
  { markerGone: false, label: "" },
  { markerGone: true, label: ", even with the keyed marker deleted" },
] as const;

describe.each(MARKER_CASES)("a keyed chain is keyed once, never again$label", ({ markerGone }) => {
  it("does not re-sign cost-audit entries chained again with plain SHA-256, nor import a planted plain copy", async () => {
    const { dataDir, boot } = await rig();
    const first = await boot();
    const audit = first.getSafetyHandle()?.costAudit;
    if (!audit) throw new Error("The daemon did not start its cost audit.");
    for (let i = 1; i <= 3; i += 1) {
      audit.record({ taskId: "genuine", kind: "model_call", inputTokens: i, explicitCostUsd: i });
    }
    expect(audit.verifyChain().ok).toBe(true);
    // What the entries say, as someone who made them knows it. Oldest first.
    const genuine = audit.query({ limit: 10 }).reverse();
    expect(genuine.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    await first.stop();

    // Delete the costliest entry (the last) and chain the rest again with plain SHA-256. What
    // an entry says is sealed in its row, which nobody without her key can write: the rows
    // kept are left as they are and only their chain digests are replaced, worked out over
    // exactly what they say, so that the plain chain checks out.
    const db = openRaw(dataDir);
    db.exec("DELETE FROM cost_audit WHERE seq = 3");
    let prevHash = GENESIS_HASH;
    const rechained: CostAuditEntry[] = [];
    for (const entry of genuine.slice(0, 2)) {
      // computeCostAuditHash reads its fields by name; the keyed entryHash is not one of them.
      const unsigned: Omit<CostAuditEntry, "entryHash"> = { ...entry, prevHash };
      const entryHash = computeCostAuditHash(unsigned);
      expect(
        db
          .prepare("UPDATE cost_audit SET prev_hash = ?, entry_hash = ? WHERE seq = ?")
          .run(prevHash, entryHash, entry.seq),
      ).toEqual(expect.objectContaining({ changes: 1 }));
      rechained.push({ ...unsigned, entryHash });
      prevHash = entryHash;
    }
    // As a plain chain it checks out: only her refusing to key it again gives it away.
    expect(verifyCostAuditChain(rechained).ok).toBe(true);
    const planted = db
      .prepare("SELECT entry_hash FROM cost_audit ORDER BY seq")
      .all()
      .map((row) => row["entry_hash"]);
    if (markerGone) {
      expect(db.prepare("DELETE FROM brought_over WHERE what = 'cost-audit:keyed'").run()).toEqual(
        expect.objectContaining({ changes: 1 }),
      );
    }
    db.close();
    // And a plain copy of the log, as an older version would have left it.
    const plainCopy = join(dataDir, "cost-audit.jsonl");
    await writeFile(
      plainCopy,
      `${JSON.stringify({ seq: 9, taskId: "PlantedCopyCanary", kind: "model_call" })}\n`,
    );

    const again = await boot();
    const reopened = again.getSafetyHandle()?.costAudit;
    const verdict = reopened?.verifyChain();
    expect(verdict?.ok).toBe(false);
    expect(reopened?.summarize().verified).toBe(false);
    expect(reopened?.query({ taskId: "PlantedCopyCanary" })).toEqual([]);
    expect(existsSync(plainCopy)).toBe(false);
    await again.stop();

    const after = openRaw(dataDir)
      .prepare("SELECT entry_hash FROM cost_audit ORDER BY seq")
      .all()
      .map((row) => row["entry_hash"]);
    expect(after).toEqual(planted);
  }, 60_000);

  it("does not re-sign action-record entries chained again with plain SHA-256", async () => {
    const { dataDir, boot } = await rig();
    const first = await boot();
    const actions = first.getActionLog();
    if (!actions) throw new Error("The daemon did not start her action record.");
    const at = (n: number): string => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();
    for (let i = 1; i <= 3; i += 1) {
      actions.add({
        at: at(i),
        tool: `tamper_tool_${i}`,
        detail: `detail ${i}`,
        outcome: "done",
        asked: false,
        by: "her",
      });
    }
    expect(actions.verifyChain().ok).toBe(true);
    await first.stop();

    // Delete the second entry and chain the other two again with plain SHA-256. The
    // sealed columns are left as they were: whoever does this knows what they said.
    const db = openRaw(dataDir);
    const rows = db.prepare("SELECT id, seq FROM actions ORDER BY id").all() as {
      id: number;
      seq: number;
    }[];
    expect(rows).toHaveLength(3);
    db.prepare("DELETE FROM actions WHERE id = ?").run(rows[1]?.id ?? -1);
    let prevHash = GENESIS_HASH;
    for (const [index, n] of [1, 3].entries()) {
      const seq = index + 1;
      const entryHash = computeActionEntryHash({
        seq,
        prevHash,
        at: at(n),
        tool: `tamper_tool_${n}`,
        detail: `detail ${n}`,
        outcome: "done",
        asked: false,
        by: "her",
      });
      db.prepare("UPDATE actions SET seq = ?, prev_hash = ?, entry_hash = ? WHERE id = ?").run(
        seq,
        prevHash,
        entryHash,
        rows[n - 1]?.id ?? -1,
      );
      prevHash = entryHash;
    }
    const planted = db
      .prepare("SELECT entry_hash FROM actions ORDER BY id")
      .all()
      .map((row) => row["entry_hash"]);
    if (markerGone) {
      expect(db.prepare("DELETE FROM brought_over WHERE what = 'actions:keyed'").run()).toEqual(
        expect.objectContaining({ changes: 1 }),
      );
    }
    db.close();

    const again = await boot();
    const reopened = again.getActionLog();
    expect(reopened?.query({ toolPrefix: "tamper_tool_" }).map((e) => e.tool)).toEqual([
      "tamper_tool_3",
      "tamper_tool_1",
    ]);
    expect(reopened?.verifyChain().ok).toBe(false);
    expect(reopened?.exportChainProof().verified).toBe(false);
    await again.stop();

    const after = openRaw(dataDir)
      .prepare("SELECT entry_hash FROM actions ORDER BY id")
      .all()
      .map((row) => row["entry_hash"]);
    expect(after).toEqual(planted);
  }, 60_000);
});

/** Every file under `dir` that holds `needle`. */
function filesHolding(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (at: string): void => {
    if (!existsSync(at)) return;
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const full = join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && readFileSync(full).includes(needle)) hits.push(full);
    }
  };
  walk(dir);
  return hits;
}

describe("a cost audit handed to the daemon without her store", () => {
  it.each([
    { loadedFirst: false, label: "" },
    { loadedFirst: true, label: ", even one loaded before" },
  ])(
    "is given her store and key$label: no plain copy of what she saw, and a chain her audit vouches for",
    async ({ loadedFirst }) => {
      const { dataDir, boot } = await rig();
      const file = join(dataDir, "cost-audit.jsonl");
      const handedIn = new CostAuditLog({ file });
      if (loadedFirst) await handedIn.load();
      const first = await boot((daemon) => {
        registerSafetySubsystem(daemon, { costAudit: handedIn });
      });
      handedIn.record({
        taskId: "handed-in",
        kind: "content_seen",
        sourceKind: "file",
        seenSummary: "file:CanaryHandedInHeron.txt",
        disclosedTargets: ["CanaryHandedInPeer"],
        inputTokens: 1,
      });
      await handedIn.flush();
      // Not written to a plain copy beside her sealed records, but into her.db with a keyed chain.
      expect(existsSync(file)).toBe(false);
      expect(handedIn.verifyChain().ok).toBe(true);
      // Which task an entry is for is sealed in its row: it is found through the log.
      const recorded = handedIn.query({ taskId: "handed-in" });
      expect(recorded).toHaveLength(1);
      const row = first
        .getStore()
        ?.one<{ entry_hash: string }>(
          "SELECT entry_hash FROM cost_audit WHERE seq = ?",
          recorded[0]?.seq ?? -1,
        );
      expect(row?.entry_hash).toBe(recorded[0]?.entryHash);
      expect(row?.entry_hash.startsWith("hm1:")).toBe(true);
      await first.stop();
      expect(existsSync(file)).toBe(false);
      expect(filesHolding(dataDir, "CanaryHandedIn")).toEqual([]);

      // The next start, with another one handed in: the entry is there and the chain checks out.
      const next = new CostAuditLog({ file });
      await boot((daemon) => {
        registerSafetySubsystem(daemon, { costAudit: next });
      });
      expect(next.query({ taskId: "handed-in" }).map((entry) => entry.seenSummary)).toEqual([
        "file:CanaryHandedInHeron.txt",
      ]);
      expect(next.verifyChain().ok).toBe(true);
    },
    60_000,
  );

  it("forgets a plain copy it loaded before: its chain starts again from her.db", async () => {
    const { dataDir, boot } = await rig();
    // Her log is keyed at the first start, with nothing in it yet.
    await (await boot()).stop();
    const file = join(dataDir, "cost-audit.jsonl");
    const planted = {
      seq: 7,
      taskId: "PlantedLoadedCanary",
      kind: "model_call",
      entryHash: "f".repeat(64),
    };
    await writeFile(file, `${JSON.stringify(planted)}\n`);
    const handedIn = new CostAuditLog({ file });
    await handedIn.load();
    const daemon = await boot((d) => {
      registerSafetySubsystem(d, { costAudit: handedIn });
    });
    const entry = handedIn.record({ taskId: "after-plain", kind: "model_call", inputTokens: 1 });
    expect(entry.seq).toBe(1);
    expect(handedIn.verifyChain().ok).toBe(true);
    expect(handedIn.query({ taskId: "PlantedLoadedCanary" })).toEqual([]);
    expect(existsSync(file)).toBe(false);
    expect(
      daemon.getStore()?.all<{ seq: number }>("SELECT seq FROM cost_audit ORDER BY seq"),
    ).toEqual([{ seq: 1 }]);
  }, 60_000);

  it("is refused if it was used before the daemon started, and nothing of it reaches her.db", async () => {
    const { dataDir, boot } = await rig();
    const used = new CostAuditLog({ file: join(dataDir, "cost-audit.jsonl") });
    used.record({ taskId: "used-before", kind: "model_call", inputTokens: 1 });
    const daemon = await boot((d) => {
      registerSafetySubsystem(d, { costAudit: used });
    });
    const safety = (await daemon.health()).subsystems["safety"];
    expect(safety?.ok).toBe(false);
    expect(safety?.detail).toMatch(/recorded without her store/);
    const store = daemon.getStore();
    const hasTable = store?.one("SELECT name FROM sqlite_master WHERE name = 'cost_audit'");
    // Which task an entry is for is sealed in its `meta`: every row is opened and looked at.
    const rows = hasTable
      ? (store?.all<{ seq: number; meta: string }>("SELECT seq, meta FROM cost_audit") ?? [])
      : [];
    const tasks = rows.map(
      (row) =>
        openMeta(store?.getEncryptedStore() ?? null, "cost_audit", [row.seq], row.meta)["taskId"],
    );
    expect(tasks).not.toContain("used-before");
    expect(filesHolding(dataDir, "used-before").filter((f) => f.includes("her.db"))).toEqual([]);
  }, 60_000);
});

describe("an older version's plain action chain", () => {
  /** The chain digests in her.db, read while she is stopped. */
  function chainHashes(dataDir: string): string[] {
    const db = openRaw(dataDir);
    try {
      return db
        .prepare("SELECT entry_hash FROM actions ORDER BY id")
        .all()
        .map((row) => String(row["entry_hash"]));
    } finally {
      db.close();
    }
  }

  function keyedMarker(dataDir: string): unknown {
    const db = openRaw(dataDir);
    try {
      return db.prepare("SELECT what FROM brought_over WHERE what = 'actions:keyed'").get();
    } finally {
      db.close();
    }
  }

  it("keys an older version's plain action chain once, at the first sealed start, and never again", async () => {
    const { dataDir, boot } = await rig();
    // An older version: her.db not sealed, her action record chained with plain SHA-256.
    const older = new HerStore(join(dataDir, "her.db"));
    const olderLog = new ActionLog(join(dataDir, "actions.jsonl"), 100, older);
    await olderLog.load();
    for (let i = 1; i <= 3; i += 1) {
      olderLog.add({
        at: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
        tool: `legacy_tool_${i}`,
        detail: `legacy detail ${i}`,
        outcome: "done",
        asked: false,
        by: "her",
      });
    }
    expect(olderLog.verifyChain().ok).toBe(true);
    older.close();
    const plain = chainHashes(dataDir);
    expect(plain).toHaveLength(3);
    expect(plain.every((hash) => /^[0-9a-f]{64}$/.test(hash))).toBe(true);
    expect(keyedMarker(dataDir)).toBeUndefined();

    // The first start that seals her records keys the chain, and notes that it did.
    const first = await boot();
    const log = first.getActionLog();
    expect(log?.query({ toolPrefix: "legacy_tool_" }).map((e) => e.tool)).toEqual([
      "legacy_tool_3",
      "legacy_tool_2",
      "legacy_tool_1",
    ]);
    expect(log?.verifyChain().ok).toBe(true);
    await first.stop();
    const keyed = chainHashes(dataDir);
    expect(keyed).toHaveLength(3);
    expect(keyed.every((hash) => hash.startsWith(KEYED_DIGEST_PREFIX))).toBe(true);
    expect(keyedMarker(dataDir)).toBeDefined();

    // Later starts leave the keyed chain as it is.
    const again = await boot();
    expect(again.getActionLog()?.verifyChain().ok).toBe(true);
    await again.stop();
    expect(chainHashes(dataDir)).toEqual(keyed);
  }, 60_000);
});
