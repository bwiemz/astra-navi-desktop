import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { MemoryStore, type Memory } from "../src/core/memory.ts";
import { MemoryOsStore } from "../src/core/memoryOs.ts";
import { filterSupersededMemories, isHistoricalMemoryQuery } from "../src/core/recall.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("P2.1 historical memory supersession accuracy", () => {
  it("never lets an older transition note hide a strictly newer non-transition note saved in the same millisecond", () => {
    const ts = "2026-12-20T12:00:00.000Z";
    const olderTransition: Memory = {
      id: "old-tr",
      kind: "fact",
      text: "Captain switched main workstation from Arch to Fedora.",
      points: [],
      tags: [],
      createdAt: ts,
      updatedAt: ts,
      hits: 0,
    };
    const newerFact: Memory = {
      id: "new-plain",
      kind: "fact",
      text: "Captain's main workstation runs Arch Linux.",
      points: [],
      tags: [],
      createdAt: ts,
      updatedAt: ts,
      hits: 0,
    };
    const all = [olderTransition, newerFact];
    const filtered = filterSupersededMemories(
      [{ memory: olderTransition }, { memory: newerFact }],
      all,
      "Which OS does my main workstation run now?",
    );
    expect(filtered.map((h) => h.memory.id)).toContain("new-plain");
  });

  it("supersedes present-tense residence notes on current-state queries and preserves them on historical queries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-mem-hist-"));
    tempDirs.push(dir);
    const store = new MemoryStore(join(dir, "memories.json"));
    await store.load();

    const { memory: oldCity } = await store.save({
      kind: "profile",
      text: "Captain lives in Mexico City.",
      updatedAt: "2025-11-01T00:00:00.000Z",
      createdAt: "2025-11-01T00:00:00.000Z",
    });
    const { memory: newCity } = await store.save({
      kind: "profile",
      text: "Captain moved to Dubai in March 2026 and currently lives in Dubai.",
      updatedAt: "2026-03-01T00:00:00.000Z",
      createdAt: "2026-03-01T00:00:00.000Z",
    });

    // Snapshot omits superseded present-tense residence note while keeping Dubai.
    const snap = store.snapshot(4000);
    expect(snap).toContain("Dubai");
    expect(snap).not.toContain("Mexico City");

    // Current-state recall filters out superseded Mexico City note.
    const current = filterSupersededMemories(
      [{ memory: oldCity }, { memory: newCity }],
      store.all(),
      "Which city do I live in right now?",
    );
    expect(current.map((h) => h.memory.id)).toEqual([newCity.id]);

    // Historical queries preserve both notes.
    for (const q of [
      "Before I moved to Dubai, which city was I living in during January 2026?",
      "Where did I use to live?",
      "What was my old city in 2025?",
    ]) {
      expect(isHistoricalMemoryQuery(q), `Expected historical cue for: ${q}`).toBe(true);
      const hist = filterSupersededMemories(
        [{ memory: oldCity }, { memory: newCity }],
        store.all(),
        q,
      );
      expect(hist.map((h) => h.memory.id)).toEqual([oldCity.id, newCity.id]);
    }
  });

  it("sets supersededById and preserves point-in-time lineage across applyPreferenceMutation reload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-mem-mut-"));
    tempDirs.push(dir);
    const file = join(dir, "memories.json");
    const store = new MemoryStore(file);
    await store.load();

    const first = await store.applyPreferenceMutation({
      subject: "owner",
      field: "editor",
      value: "VS Code",
      kind: "preference",
      provenanceClass: "owner_direct",
      ownerConfirmed: true,
      source_event: { at: "2025-05-01T00:00:00.000Z" },
    });
    const second = await store.applyPreferenceMutation({
      subject: "owner",
      field: "editor",
      value: "Neovim",
      kind: "preference",
      provenanceClass: "owner_direct",
      ownerConfirmed: true,
      source_event: { at: "2026-06-01T00:00:00.000Z" },
    });
    expect(second.invalidatedIds).toContain(first.memory.id);

    const reloaded = new MemoryStore(file);
    await reloaded.load();
    const oldAfterReload = reloaded.get(first.memory.id);
    expect(oldAfterReload?.supersededById).toBe(second.memory.id);
    expect(oldAfterReload?.validUntil).toBe("2026-06-01T00:00:00.000Z");

    const at2025 = reloaded.queryAtTime("2025-09-01T00:00:00.000Z", {
      subject: "owner",
      field: "editor",
    });
    expect(at2025.map((m) => m.value)).toEqual(["VS Code"]);

    const at2026 = reloaded.queryAtTime("2026-09-01T00:00:00.000Z", {
      subject: "owner",
      field: "editor",
    });
    expect(at2026.map((m) => m.value)).toEqual(["Neovim"]);
  });

  it("handles out-of-order backdated historical inserts in MemoryOs without clobbering current facts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-memos-oos-"));
    tempDirs.push(dir);
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "hist-supersession-test" });
    const os = new MemoryOsStore({
      encryptedStore: enc,
      nowMs: () => Date.parse("2026-12-23T00:00:00.000Z"),
    });

    // Current fact recorded first (valid from 2026-03-01).
    const current = await os.recordEpisodicFact({
      id: "ep-dubai",
      entity: "owner",
      attribute: "city",
      value: "Dubai",
      validFrom: "2026-03-01T00:00:00.000Z",
      ingestedAt: "2026-03-02T00:00:00.000Z",
    });
    expect(current.supersededIds).toEqual([]);

    // Historical fact inserted out of order afterward (valid from 2025-01-01, no explicit validTo).
    const historical = await os.recordEpisodicFact({
      id: "ep-mexico",
      entity: "owner",
      attribute: "city",
      value: "Mexico City",
      validFrom: "2025-01-01T00:00:00.000Z",
      ingestedAt: "2026-04-01T00:00:00.000Z",
    });
    expect(historical.supersededIds).toEqual([]);
    expect(historical.record.validTo).toBe("2026-03-01T00:00:00.000Z");
    expect(historical.record.supersededById).toBe("ep-dubai");

    // Current-state query MUST return Dubai ONLY.
    const nowFacts = await os.queryBitemporal({ entity: "owner", attribute: "city" });
    expect(nowFacts.map((r) => r.value)).toEqual(["Dubai"]);

    // Point-in-time historical query (as of 2025-06-01) MUST return Mexico City.
    const pastFacts = await os.queryBitemporal({
      entity: "owner",
      attribute: "city",
      asOfValid: "2025-06-01T00:00:00.000Z",
    });
    expect(pastFacts.map((r) => r.value)).toEqual(["Mexico City"]);
  });
});
