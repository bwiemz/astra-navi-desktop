import type * as NodeFs from "node:fs";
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

import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { contentKeyIsNew, keyedDigest } from "../src/core/sealedColumns.ts";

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
    // Exactly one of them made it; the other found it there.
    expect([contentKeyIsNew(service), contentKeyIsNew(cli)].filter(Boolean)).toHaveLength(1);
  });
});
