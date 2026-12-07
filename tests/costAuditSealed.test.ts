import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CostAuditLog,
  costAuditChainDigest,
  verifyCostAuditChain,
  type CostAuditInput,
} from "../src/core/costAudit.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { keyedDigest, openMeta, sealMeta } from "../src/core/sealedColumns.ts";
import { HerStore } from "../src/core/store.ts";

/**
 * The cost audit keeps what she saw (a file's name, a page's address, a command's detail)
 * and whom it went to. With an `EncryptedStore` those are sealed in her.db, the digest of
 * what she saw and the hash chain are keyed, and no plain JSON-lines copy is written.
 */

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SUMMARY = "file:CostCanaryTaxReturnPelican.pdf";
const TARGET = "CostCanaryPeerHeron";
const SEEN_TEXT = "CostCanary contents of the tax return";
const SEEN_DIGEST = createHash("sha256").update(SEEN_TEXT, "utf8").digest("hex");

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-cost-sealed-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function open(dir: string, enc: EncryptedStore | null): HerStore {
  const store = new HerStore(join(dir, "her.db"), enc ? { encryptedStore: enc } : {});
  cleanups.push(() => {
    if (store.isOpen) store.close();
  });
  return store;
}

const seen: CostAuditInput = {
  taskId: "task-sealed",
  kind: "content_seen",
  sourceKind: "file",
  seenContentHash: SEEN_DIGEST,
  seenSummary: SUMMARY,
  disclosedDataKinds: ["files"],
  disclosedTargets: [TARGET],
};

/** Every canary found in any file under `dir` (her.db and its side files included). */
function leaks(dir: string): string[] {
  const needles = ["CostCanaryTaxReturnPelican", TARGET, SEEN_DIGEST];
  const hits: string[] = [];
  for (const name of readdirSync(dir)) {
    const bytes = readFileSync(join(dir, name));
    for (const needle of needles) if (bytes.includes(needle)) hits.push(`${name}: ${needle}`);
  }
  return hits;
}

describe("CostAuditLog with an EncryptedStore", () => {
  it("seals what she saw and whom it went to, keys its digest and the chain, and writes no plain copy", async () => {
    const dir = await tempDir();
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = open(dir, enc);
    const file = join(dir, "cost-audit.jsonl");
    const log = new CostAuditLog({ file, store, encryptedStore: enc });
    await log.load();
    log.record(seen);
    log.record({ ...seen, kind: "model_call", seenSummary: "turn:user", inputTokens: 10 });
    await log.flush();
    expect(existsSync(file)).toBe(false);

    const [latest, first] = log.query({ taskId: "task-sealed" });
    expect(first?.seenSummary).toBe(SUMMARY);
    expect(first?.disclosedTargets).toEqual([TARGET]);
    // The same text gives the same keyed digest: she can still tell what she has seen before.
    expect(first?.seenContentHash).toBe(keyedDigest(enc, "cost-seen-content", SEEN_DIGEST));
    expect(latest?.entryHash).toMatch(/^hm1:[0-9a-f]{64}$/);
    expect(log.verifyChain().ok).toBe(true);
    // The chain is keyed: without the key it cannot be checked, nor made up again.
    expect(verifyCostAuditChain(log.query({ limit: 10 }).reverse()).ok).toBe(false);

    store.close();
    expect(leaks(dir)).toEqual([]);

    // Read back on the next start, and still chained.
    const again = new CostAuditLog({ file, store: open(dir, enc), encryptedStore: enc });
    await again.load();
    again.record(seen);
    expect(again.query({ limit: 10 }).map((e) => e.seq)).toEqual([3, 2, 1]);
    expect(again.verifyChain().ok).toBe(true);
  });

  it("is keyed with a sealed store's own key when it is given only the store", async () => {
    const dir = await tempDir();
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const file = join(dir, "cost-audit.jsonl");
    // A caller that passes her store but forgets its key.
    const log = new CostAuditLog({ file, store: open(dir, enc) });
    await log.load();
    log.record(seen);
    await log.flush();
    expect(existsSync(file)).toBe(false);
    expect(log.query()[0]?.entryHash).toMatch(/^hm1:[0-9a-f]{64}$/);

    // The daemon's own log, with the key, vouches for the entry.
    const keyed = new CostAuditLog({ file, store: open(dir, enc), encryptedStore: enc });
    await keyed.load();
    expect(keyed.query().map((entry) => entry.seenSummary)).toEqual([SUMMARY]);
    expect(keyed.verifyChain().ok).toBe(true);
    expect(leaks(dir)).toEqual([]);
  });

  it("refuses to be handed to a sealed store with a plain store of its own", async () => {
    const dir = await tempDir();
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const sealed = open(dir, enc);
    const own = new HerStore(":memory:");
    cleanups.push(() => {
      if (own.isOpen) own.close();
    });
    const log = new CostAuditLog({ store: own });
    expect(() => log.useDaemonStore(sealed, enc)).toThrow(/without her key/);
  });

  it("catches a sealed value moved to another entry, and an edited one", async () => {
    const dir = await tempDir();
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = open(dir, enc);
    const log = new CostAuditLog({ store, encryptedStore: enc });
    await log.load();
    log.record(seen);
    log.record({ ...seen, seenSummary: "file:other.txt" });
    const moved = store.one<{ seen_summary: string }>(
      "SELECT seen_summary FROM cost_audit WHERE seq = 1",
    );
    store.run("UPDATE cost_audit SET seen_summary = ? WHERE seq = 2", moved?.seen_summary ?? "");
    // The log is still read; the moved value is not shown, and the chain says where it broke.
    // Newest first.
    expect(log.query().map((entry) => entry.seenSummary)).toEqual(["[did not open]", SUMMARY]);
    expect(log.verifyChain()).toMatchObject({ ok: false, firstBrokenIndex: 1 });
    expect(log.summarize().verified).toBe(false);
    // A plain value put in a sealed column is shown no more than a moved one.
    store.run("UPDATE cost_audit SET seen_summary = 'file:planted.txt' WHERE seq = 2");
    expect(log.query()[0]?.seenSummary).toBe("[did not open]");
    expect(log.verifyChain().ok).toBe(false);
    // An edit made with her key (the cost, sealed again for the same entry) opens, and is
    // still caught: the chain covers what the entry says, not only that it opens.
    const sealedMeta = store.one<{ meta: string }>("SELECT meta FROM cost_audit WHERE seq = 2");
    const edited = sealMeta(enc, "cost_audit", [2], {
      ...openMeta(enc, "cost_audit", [2], sealedMeta?.meta),
      costUsd: 5,
    });
    store.run("UPDATE cost_audit SET seen_summary = NULL, meta = ? WHERE seq = 2", edited);
    expect(log.query()[0]?.costUsd).toBe(5);
    expect(log.verifyChain().ok).toBe(false);
    // And a `meta` that is plain, or another entry's, does not open at all.
    store.run("UPDATE cost_audit SET meta = '{\"costUsd\":5}' WHERE seq = 2");
    expect(log.query()[0]?.costUsd).toBe(0);
    expect(log.verifyChain().ok).toBe(false);
  });

  it("moves a plain cost-audit.jsonl an older version left into her.db, sealed and keyed, then deletes it", async () => {
    const dir = await tempDir();
    const file = join(dir, "cost-audit.jsonl");
    // What an older version wrote: plain lines, chained with plain SHA-256.
    const old = new CostAuditLog({ file });
    old.record(seen);
    old.record({ ...seen, kind: "tool_disclosure", seenSummary: undefined });
    await old.flush();
    expect(readFileSync(file, "utf8")).toContain("CostCanaryTaxReturnPelican");

    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = open(dir, enc);
    const log = new CostAuditLog({ file, store, encryptedStore: enc });
    await log.load();
    expect(existsSync(file)).toBe(false);
    const entries = log.query({ limit: 10 }).reverse();
    expect(entries.map((e) => e.seenSummary)).toEqual([SUMMARY, undefined]);
    expect(entries[0]?.seenContentHash).toBe(keyedDigest(enc, "cost-seen-content", SEEN_DIGEST));
    expect(entries.every((e) => e.entryHash.startsWith("hm1:"))).toBe(true);
    expect(verifyCostAuditChain(entries, costAuditChainDigest(enc)).ok).toBe(true);
    log.record(seen);
    expect(log.verifyChain().ok).toBe(true);
    store.close();
    expect(leaks(dir)).toEqual([]);
  });

  it("deletes, too, the readable copies a tidy cut short by a crash left beside it", async () => {
    const dir = await tempDir();
    const file = join(dir, "cost-audit.jsonl");
    const old = new CostAuditLog({ file });
    old.record(seen);
    await old.flush();
    // A tidy's copy under its durable writer's name, an older version's under its fixed one,
    // and a file that only looks like one, which is not hers to delete.
    copyFileSync(file, `${file}.0123456789abcdef.tmp`);
    copyFileSync(file, `${file}.tmp`);
    copyFileSync(file, `${file}.not-a-tidy.tmp`);

    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = open(dir, enc);
    const log = new CostAuditLog({ file, store, encryptedStore: enc });
    await log.load();
    expect(log.query({ limit: 10 }).map((e) => e.seenSummary)).toEqual([SUMMARY]);
    store.close();
    expect(existsSync(`${file}.0123456789abcdef.tmp`)).toBe(false);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    const leakedFrom = new Set(leaks(dir).map((hit) => hit.slice(0, hit.indexOf(":"))));
    expect([...leakedFrom]).toEqual(["cost-audit.jsonl.not-a-tidy.tmp"]);
  });

  it("seals and keys the rows an older version wrote to her.db in plain text", async () => {
    const dir = await tempDir();
    const plainStore = open(dir, null);
    const old = new CostAuditLog({ store: plainStore });
    await old.load();
    old.record(seen);
    old.record({ ...seen, seenSummary: "file:second.txt", disclosedTargets: [] });
    plainStore.close();
    expect(leaks(dir).length).toBeGreaterThan(0);

    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = open(dir, enc);
    const log = new CostAuditLog({ store, encryptedStore: enc });
    await log.load();
    const entries = log.query({ limit: 10 }).reverse();
    expect(entries.map((e) => e.seenSummary)).toEqual([SUMMARY, "file:second.txt"]);
    expect(entries[0]?.disclosedTargets).toEqual([TARGET]);
    expect(entries.every((e) => e.entryHash.startsWith("hm1:"))).toBe(true);
    expect(log.verifyChain().ok).toBe(true);
    store.close();
    // The sealed copy kept of the database from before the migration is sealed too.
    expect(leaks(dir)).toEqual([]);
  });

  it("leaves a plain chain that does not check out as it was found, as evidence", async () => {
    const dir = await tempDir();
    const plainStore = open(dir, null);
    const old = new CostAuditLog({ store: plainStore });
    await old.load();
    old.record(seen);
    old.record({ ...seen, seenSummary: "file:second.txt" });
    plainStore.run("UPDATE cost_audit SET meta = json_set(meta, '$.costUsd', 7) WHERE seq = 1");
    const before = plainStore.all<{ entry_hash: string }>(
      "SELECT entry_hash FROM cost_audit ORDER BY seq",
    );
    plainStore.close();

    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = open(dir, enc);
    const log = new CostAuditLog({ store, encryptedStore: enc });
    await log.load();
    expect(
      store.all<{ entry_hash: string }>("SELECT entry_hash FROM cost_audit ORDER BY seq"),
    ).toEqual(before);
    expect(log.verifyChain().ok).toBe(false);
  });

  it("without an EncryptedStore keeps the plain file and plain chain, as before", async () => {
    const dir = await tempDir();
    const file = join(dir, "cost-audit.jsonl");
    const log = new CostAuditLog({ file });
    log.record(seen);
    await log.flush();
    expect(readFileSync(file, "utf8")).toContain(SEEN_DIGEST);
    expect(log.verifyChain().ok).toBe(true);
  });
});
