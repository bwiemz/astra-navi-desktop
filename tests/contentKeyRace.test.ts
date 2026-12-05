import type * as NodeFs from "node:fs";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * `content-key.enc` keys every digest that stands in for a value in her.db (lookup columns,
 * connector item ids, the keyed hash chains). It is made on first use by whichever of her
 * programs needs it first: the background service, the CLI, the MCP server. Two of them can
 * find it missing at the same moment. If each then wrote its own and went on with it, the
 * digests one of them wrote would never match again: lookups would miss, and a chain keyed
 * with the key that lost would no longer verify. Here the second program makes the key in
 * the very moment the first is putting its own into place.
 */

const race = vi.hoisted(() => ({ beforePlacing: null as null | (() => void) }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const placing = (target: unknown): void => {
    const other = race.beforePlacing;
    if (other && String(target).endsWith("content-key.enc")) {
      race.beforePlacing = null;
      other();
    }
  };
  return {
    ...actual,
    renameSync: (from: string, to: string): void => {
      placing(to);
      actual.renameSync(from, to);
    },
    linkSync: (existing: string, target: string): void => {
      placing(target);
      actual.linkSync(existing, target);
    },
  };
});

import { ActionLog } from "../src/core/actionLog.ts";
import { CostAuditLog } from "../src/core/costAudit.ts";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { keyedDigest, plainDigestsMayBeKeyed } from "../src/core/sealedColumns.ts";
import { HerStore } from "../src/core/store.ts";

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const dirs: string[] = [];

afterEach(async () => {
  race.beforePlacing = null;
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

describe("making content-key.enc", () => {
  it("two stores that make it at the same moment both key with the one on disk", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-content-key-race-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const keyring = memoryKeyring();
    const open = (): EncryptedStore =>
      new EncryptedStore({ dataDir, keyring, secretBackend: PROBE });
    const service = open();
    service.verifyKeyAccess();
    const cli = open();

    let byCli = "";
    race.beforePlacing = () => {
      byCli = keyedDigest(cli, "race", "the same value");
    };
    const byService = keyedDigest(service, "race", "the same value");
    expect(race.beforePlacing).toBeNull();

    // Both went on with the key on disk, so a third program reading it agrees with both.
    const later = keyedDigest(open(), "race", "the same value");
    expect(byCli).toBe(later);
    expect(byService).toBe(later);
    // Which of them made it says nothing about what is older than the key: the one that lost
    // found no key either, and a third program may start later in the same upgrade. All of
    // them, and any later one, see the note made before the key until the upgrade is done.
    for (const store of [service, cli, open()]) {
      expect(plainDigestsMayBeKeyed(store)).toBe(true);
    }
  });

  it("both key an older version's chain once when the one that lost the race gets there first", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-content-key-race-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const actionsFile = join(dataDir, "actions.jsonl");
    const costFile = join(dataDir, "cost-audit.jsonl");
    // What a version without a content key left: her action record in a plain her.db,
    // chained with plain SHA-256, and her cost log only in a plain file.
    const plain = new HerStore(join(dataDir, "her.db"));
    const older = new ActionLog(actionsFile, undefined, plain);
    await older.load();
    for (const tool of ["older_a", "older_b"]) {
      older.add({
        at: "2026-01-01T00:00:00.000Z",
        tool,
        detail: tool,
        outcome: "done",
        asked: false,
        by: "her",
      });
    }
    plain.close();
    const olderCost = new CostAuditLog({ file: costFile });
    for (const taskId of ["older-cost-a", "older-cost-b"]) {
      olderCost.record({ taskId, kind: "model_call", inputTokens: 1, explicitCostUsd: 1 });
    }
    await olderCost.flush();

    const keyring = memoryKeyring();
    const open = (): EncryptedStore =>
      new EncryptedStore({ dataDir, keyring, secretBackend: PROBE });
    const serviceKey = open();
    serviceKey.verifyKeyAccess();
    const cliKey = open();
    const serviceStore = new HerStore(join(dataDir, "her.db"), { encryptedStore: serviceKey });
    const cliStore = new HerStore(join(dataDir, "her.db"), { encryptedStore: cliKey });
    try {
      // The service, keying its record, finds no key and makes one; in that moment the CLI
      // finds none either and puts its own in place first. The service goes on with the CLI's.
      race.beforePlacing = () => {
        keyedDigest(cliKey, "race", "the same value");
      };
      const serviceActions = new ActionLog(actionsFile, undefined, serviceStore);
      await serviceActions.load();
      expect(race.beforePlacing).toBeNull();
      const serviceCost = new CostAuditLog({
        file: costFile,
        store: serviceStore,
        encryptedStore: serviceKey,
      });
      await serviceCost.load();
      // Then the CLI, which made the key, gets to the same records.
      const cliActions = new ActionLog(actionsFile, undefined, cliStore);
      await cliActions.load();
      const cliCost = new CostAuditLog({ file: costFile, store: cliStore, encryptedStore: cliKey });
      await cliCost.load();

      for (const log of [serviceActions, cliActions]) {
        expect(log.verifyChain().ok).toBe(true);
        expect(
          log
            .recent(10)
            .map((entry) => entry.tool)
            .sort(),
        ).toEqual(["older_a", "older_b"]);
      }
      for (const log of [serviceCost, cliCost]) {
        expect(log.verifyChain().ok).toBe(true);
        expect(
          log
            .query({ limit: 10 })
            .map((entry) => entry.taskId)
            .sort(),
        ).toEqual(["older-cost-a", "older-cost-b"]);
      }
      expect(existsSync(costFile)).toBe(false);
    } finally {
      serviceStore.close();
      cliStore.close();
    }
  });
});
