import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { computeActionEntryHash, GENESIS_HASH } from "../src/core/actionLog.ts";
import { computeCostAuditHash, type CostAuditEntry } from "../src/core/costAudit.ts";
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

async function rig(): Promise<{ dataDir: string; boot: () => Promise<AstraDaemon> }> {
  const root = await mkdtemp(join(tmpdir(), "astra-keyed-tamper-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const safeStorage = mockSafeStorage();
  const boot = async (): Promise<AstraDaemon> => {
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
    await first.stop();

    // Delete the costly second entry and chain the rest again with plain SHA-256.
    const db = openRaw(dataDir);
    db.exec("DELETE FROM cost_audit");
    let prevHash = GENESIS_HASH;
    for (const seq of [1, 2]) {
      const unsigned: Omit<CostAuditEntry, "entryHash"> = {
        seq,
        at: new Date(Date.UTC(2026, 11, 1, 0, seq)).toISOString(),
        taskId: "genuine",
        kind: "model_call",
        disclosedDataKinds: [],
        disclosedTargets: [],
        inputTokens: seq,
        outputTokens: 0,
        costUsd: seq,
        dryRun: false,
        prevHash,
      };
      const entryHash = computeCostAuditHash(unsigned);
      db.prepare(
        "INSERT INTO cost_audit (seq, at, task_id, kind, disclosed_data_kinds, disclosed_targets, input_tokens, output_tokens, estimated_tokens, cost_usd, dry_run, prev_hash, entry_hash) VALUES (?, ?, ?, ?, '[]', '', ?, 0, 0, ?, 0, ?, ?)",
      ).run(seq, unsigned.at, "genuine", "model_call", seq, seq, prevHash, entryHash);
      prevHash = entryHash;
    }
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
