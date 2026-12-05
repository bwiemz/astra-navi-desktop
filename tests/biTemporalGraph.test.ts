import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MEMORY_CASES } from "../evals/cases/memory.ts";
import { ActionLog } from "../src/core/actionLog.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { canRunMemoryDreaming, MemoryDreamer } from "../src/core/memoryDreamer.ts";
import { evaluateAbstentionGate, Recall } from "../src/core/recall.ts";
import { openMeta } from "../src/core/sealedColumns.ts";
import { ftsTrigramQuery, HerStore, LAYOUT_VERSION } from "../src/core/store.ts";

/**
 * Deterministic hashed-bag-of-words + domain-axis embedder for offline LongMemEval /
 * 4-channel hybrid retrieval tests.
 */
function makeHybridEmbedder(options: { flatNoise?: boolean } = {}): Embedder & {
  calls: number;
  broken: boolean;
} {
  const AXES: readonly RegExp[] = [
    /\b(?:live|lives|lived|city|residence|relocat|moved?|mexico|dubai)\b/i,
    /\b(?:printer|toner|brother|l2350|hallway)\b/i,
    /\b(?:emberfall|game|roguelike|project)\b/i,
    /\b(?:godot|engine|gdscript)\b/i,
    /\b(?:coffee|espresso|latte|tea|genmaicha)\b/i,
    /\b(?:proxmox|server|nas|cluster|backup)\b/i,
  ];
  return {
    calls: 0,
    broken: false,
    async embed(texts) {
      this.calls += 1;
      if (this.broken) throw new Error("embedder offline");
      return texts.map((text) => {
        if (options.flatNoise) {
          // Simulates an e5-like narrow-band flat noise response (~0.825 cosine between unrelated docs).
          const vec = new Float32Array(8);
          vec[0] = 0.905;
          let h = 2166136261;
          for (let i = 0; i < text.length; i += 1) {
            h = Math.imul(h ^ text.charCodeAt(i), 16777619);
          }
          const slot = 1 + ((h >>> 0) % 7);
          vec[slot] = 0.425;
          const norm = Math.hypot(...vec) || 1;
          for (let i = 0; i < vec.length; i += 1) vec[i] = (vec[i] ?? 0) / norm;
          return vec;
        }
        const vec = new Float32Array(AXES.length + 1);
        vec[AXES.length] = 0.25;
        AXES.forEach((re, idx) => {
          if (re.test(text)) vec[idx] = 1;
        });
        const norm = Math.hypot(...vec) || 1;
        for (let i = 0; i < vec.length; i += 1) vec[i] = (vec[i] ?? 0) / norm;
        return vec;
      });
    },
  };
}

describe("Phase 2 Bi-Temporal SQLite Knowledge Graph (her.db Layout v5)", () => {
  let dir: string;
  let dbFile: string;
  let memFile: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-bitemporal-"));
    dbFile = join(dir, "kept", "her.db");
    memFile = join(dir, "memory.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("migrates a v4 database to Layout v5 preserving hash-chained actions and adding bi-temporal & FTS5 trigram tables", async () => {
    expect(LAYOUT_VERSION).toBe(6);
    mkdirSync(dirname(dbFile), { recursive: true });
    const v4 = new DatabaseSync(dbFile);
    v4.exec(`
      CREATE TABLE turns (id INTEGER PRIMARY KEY, at TEXT NOT NULL, said TEXT NOT NULL, reply TEXT NOT NULL, outside INTEGER NOT NULL DEFAULT 0, vector BLOB);
      CREATE VIRTUAL TABLE turn_words USING fts5(words, tokenize = "unicode61 remove_diacritics 0");
      INSERT INTO turn_words (turn_words, rank) VALUES ('secure-delete', 1);
      CREATE TABLE actions (
        id INTEGER PRIMARY KEY, at TEXT NOT NULL, tool TEXT NOT NULL, detail TEXT NOT NULL,
        outcome TEXT NOT NULL, asked INTEGER NOT NULL DEFAULT 0, by TEXT NOT NULL DEFAULT 'her',
        seq INTEGER, prev_hash TEXT, entry_hash TEXT, approval_sig TEXT
      );
      CREATE TABLE brought_over (what TEXT PRIMARY KEY, at TEXT NOT NULL);
      CREATE TABLE play_sessions (id INTEGER PRIMARY KEY, game TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT NOT NULL);
      CREATE TABLE play_open (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), game TEXT NOT NULL, started_at TEXT NOT NULL, last_seen_at TEXT NOT NULL);
      CREATE TABLE standing_orders (id TEXT PRIMARY KEY, title TEXT NOT NULL, check_json TEXT NOT NULL, tell_when TEXT NOT NULL, value TEXT NOT NULL, every_minutes INTEGER NOT NULL, repeat INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, baseline TEXT, held INTEGER, last_checked_at TEXT);
      CREATE TABLE memory_vectors (id TEXT NOT NULL, kind TEXT NOT NULL, hash TEXT NOT NULL, vector BLOB NOT NULL, PRIMARY KEY (id, kind));
      CREATE VIRTUAL TABLE memory_words USING fts5(id UNINDEXED, words, tokenize = "unicode61 remove_diacritics 0");
      INSERT INTO memory_words (memory_words, rank) VALUES ('secure-delete', 1);
      CREATE TABLE episodes (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, context_bucket TEXT NOT NULL, active_app TEXT NOT NULL, mode TEXT NOT NULL, summary TEXT NOT NULL, action_key TEXT);
      CREATE TABLE episode_feedback (id INTEGER PRIMARY KEY, episode_id INTEGER NOT NULL, at TEXT NOT NULL, signal TEXT NOT NULL, reward REAL NOT NULL, delay_ms INTEGER NOT NULL);
      CREATE TABLE episode_thresholds (context_bucket TEXT PRIMARY KEY, ema_reward REAL NOT NULL, tau_act REAL NOT NULL, tau_speak REAL NOT NULL, sample_count INTEGER NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO turns (at, said, reply, outside) VALUES ('2026-01-01T10:00:00Z', 'Hello v4', 'Welcome', 0);
      INSERT INTO episodes (at, kind, context_bucket, active_app, mode, summary) VALUES ('2026-01-01T10:00:00Z', 'proactive_alert', 'morning:focus:code', 'code', 'focus', 'Pre-v5 episode');
      PRAGMA user_version = 4;
    `);
    v4.close();

    // Open with v5 HerStore and verify migration + hash chain + bi-temporal schema columns.
    const store = new HerStore(dbFile);
    try {
      expect(store.one<{ user_version: number }>("PRAGMA user_version")).toEqual({
        user_version: 6,
      });

      const tables = store
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map((r) => r.name);
      expect(tables).toEqual(
        expect.arrayContaining(["memory_facts", "memory_edges", "owner_rules", "memory_trigrams"]),
      );

      const factCols = store
        .all<{ name: string }>("PRAGMA table_info(memory_facts)")
        .map((r) => r.name);
      // Since layout 6 the bi-temporal fields of a row are in its `meta` (sealed with a
      // store), not in columns of their own that anyone holding the file could read.
      expect(factCols).toEqual([
        "id",
        "subject",
        "field",
        "value",
        "text",
        "quarantine_reason",
        "meta",
      ]);

      const edgeCols = store
        .all<{ name: string }>("PRAGMA table_info(memory_edges)")
        .map((r) => r.name);
      expect(edgeCols).toEqual([
        "id",
        "source_entity",
        "relation",
        "target_entity",
        "fact_id",
        "namespace",
        "meta",
      ]);

      const epCols = store.all<{ name: string }>("PRAGMA table_info(episodes)").map((r) => r.name);
      expect(epCols).toEqual([
        "id",
        "context_bucket",
        "active_app",
        "summary",
        "action_key",
        "source_turn_id",
        "meta",
      ]);
      // The v4 episode was brought forward with every bi-temporal field in its `meta`.
      const epMeta = openMeta(
        null,
        "episodes",
        [1],
        store.one<{ meta: string }>("SELECT meta FROM episodes WHERE id = 1")?.meta,
      );
      expect(Object.keys(epMeta)).toEqual(
        expect.arrayContaining([
          "sourceTurnId",
          "provenanceClass",
          "validFrom",
          "validUntil",
          "ingestedAt",
          "invalidatedByEpisodeId",
        ]),
      );
      expect(epMeta).toMatchObject({
        at: "2026-01-01T10:00:00Z",
        kind: "proactive_alert",
        mode: "focus",
        validUntil: null,
      });

      // Existing v4 turns & episodes preserved; v4 SHA-256 ActionLog hash-chaining remains intact.
      expect(store.all("SELECT id FROM turns")).toHaveLength(1);
      const episodic = new EpisodicGraph(store);
      expect(episodic.listRecent(10)).toHaveLength(1);
      expect(episodic.listRecent(10)[0]?.summary).toBe("Pre-v5 episode");
      expect(episodic.listRecent(10)[0]).toMatchObject({
        at: "2026-01-01T10:00:00Z",
        kind: "proactive_alert",
        validUntil: null,
      });

      const log = new ActionLog(join(dir, "actions.jsonl"), 100, store);
      await log.load();
      log.add({
        at: "2026-01-02T10:00:00Z",
        tool: "calculate",
        detail: "6*7",
        outcome: "done",
        asked: false,
        by: "her",
      });
      expect(log.verifyChain()).toEqual({
        ok: true,
        checked: 1,
        firstBrokenIndex: null,
        reason: null,
      });

      // FTS5 trigram helper & secure-delete check on disk.
      expect(ftsTrigramQuery(["a", "ab", "Dub", 'say "hi"'])).toBe('"Dub" OR "say ""hi"""');
      const trigramSecret = "zanzibarquokka99";
      store.run("INSERT INTO memory_trigrams (id, words) VALUES (?, ?)", "m-tri", trigramSecret);
      store.settle();
      expect(
        store.all<{ id: string }>(
          "SELECT id FROM memory_trigrams WHERE memory_trigrams MATCH ?",
          '"quokka"',
        ),
      ).toEqual([{ id: "m-tri" }]);
      store.run("DELETE FROM memory_trigrams WHERE id = ?", "m-tri");
      store.settle();
      const diskStillHolds = readdirSync(join(dir, "kept")).some((name) =>
        readFileSync(join(dir, "kept", name)).includes(trigramSecret),
      );
      expect(diskStillHolds).toBe(false);
    } finally {
      store.close();
    }
  });

  it("handles LongMemEval multi-session knowledge updates (Mexico City -> Dubai), temporal queries, belief lineage, and 0% forbidden hits", async () => {
    const db = new HerStore(dbFile);
    const episodic = new EpisodicGraph(db);
    const memory = new MemoryStore(memFile, db);
    const embedder = makeHybridEmbedder();
    const recall = new Recall(memory, embedder, db);

    try {
      // Session 1 (Jan 2026): Owner lives in Mexico City.
      const jan = await memory.applyPreferenceMutation(
        {
          subject: "owner",
          field: "city",
          value: "Mexico City",
          kind: "profile",
          text: "Owner lives in Mexico City.",
          provenanceClass: "owner_direct",
          source_event: {
            turnId: "turn-jan-01",
            at: "2026-01-10T10:00:00.000Z",
            summary: "Owner stated residence in Mexico City",
          },
        },
        { episodic },
      );
      expect(jan.created).toBe(true);
      expect(jan.invalidatedIds).toEqual([]);

      // Session 2 (Mar 2026): Owner relocates from Mexico City -> Dubai.
      const mar = await memory.applyPreferenceMutation(
        {
          subject: "owner",
          field: "city",
          value: "Dubai",
          kind: "profile",
          text: "Owner relocated to Dubai.",
          provenanceClass: "owner_direct",
          source_event: {
            turnId: "turn-mar-02",
            at: "2026-03-15T12:00:00.000Z",
            summary: "Owner moved from Mexico City to Dubai",
          },
        },
        { episodic },
      );

      // Superseded Mexico City fact and edge are bi-temporally invalidated with episode lineage.
      expect(mar.created).toBe(true);
      expect(mar.invalidatedIds).toEqual([jan.memory.id]);
      expect(mar.invalidatedEdgeIds).toEqual(jan.edgeIds);
      expect(mar.episodeId).not.toBeNull();

      // Active memory contains ONLY Dubai — never contradictory duplicates!
      expect(memory.all()).toHaveLength(1);
      expect(memory.all()[0]?.value).toBe("Dubai");
      expect(memory.snapshot()).toContain("Dubai");
      expect(memory.snapshot()).not.toContain("Mexico City");

      // FORBIDDEN-HIT ASSERTION: active recall & FTS5 word/trigram MUST NEVER resurface "Mexico City"!
      const currentRecall = await recall.hybridSearch("Which city do I live in now?");
      expect(currentRecall.abstained).toBe(false);
      expect(currentRecall.results.map((r) => r.memory.value)).toEqual(["Dubai"]);
      expect(currentRecall.results.some((r) => r.memory.text.includes("Mexico City"))).toBe(false);
      expect(currentRecall.filteredOutCount).toBe(1);

      const directMexicoQuery = await recall.hybridSearch("Mexico City", {
        allowLexicalFallback: true,
      });
      expect(directMexicoQuery.results.some((r) => r.memory.text.includes("Mexico City"))).toBe(
        false,
      );

      expect(db.all("SELECT id FROM memory_words WHERE id = ?", jan.memory.id)).toEqual([]);
      expect(db.all("SELECT id FROM memory_trigrams WHERE id = ?", jan.memory.id)).toEqual([]);

      // TEMPORAL POINT-IN-TIME QUERIES (`asOf`):
      const febBeliefs = memory.queryAtTime("2026-02-01T00:00:00.000Z", {
        subject: "owner",
        field: "city",
      });
      expect(febBeliefs.map((m) => m.value)).toEqual(["Mexico City"]);

      const historicalRecall = await recall.hybridSearch("Which city did I live in?", {
        asOf: "2026-02-01T00:00:00.000Z",
      });
      expect(historicalRecall.abstained).toBe(false);
      expect(historicalRecall.results.map((r) => r.memory.value)).toEqual(["Mexico City"]);
      expect(historicalRecall.results.some((r) => r.memory.value === "Dubai")).toBe(false);

      const juneRecall = await recall.hybridSearch("Which city do I live in?", {
        asOf: "2026-06-01T00:00:00.000Z",
      });
      expect(juneRecall.results.map((r) => r.memory.value)).toEqual(["Dubai"]);

      // FULL BELIEF LINEAGE INSPECTION:
      const lineage = recall.inspectBeliefLineage("owner", "city");
      expect(lineage).toHaveLength(2);
      expect(lineage[0]).toMatchObject({
        value: "Mexico City",
        active: false,
        validFrom: "2026-01-10T10:00:00.000Z",
        validUntil: "2026-03-15T12:00:00.000Z",
        invalidatedByEpisodeId: mar.episodeId,
        sourceTurnId: "turn-jan-01",
        provenanceClass: "owner_direct",
      });
      expect(lineage[1]).toMatchObject({
        value: "Dubai",
        active: true,
        validFrom: "2026-03-15T12:00:00.000Z",
        validUntil: null,
        invalidatedByEpisodeId: null,
        sourceTurnId: "turn-mar-02",
        provenanceClass: "owner_direct",
      });

      // FORGOTTEN FACT ZERO-RESURFACE & ZERO-BYTES ON DISK:
      const forgottenSecret = "forgotten-canary-obsidian-771";
      const { memory: secretFact } = await memory.save({
        kind: "fact",
        text: `Temporary staging code is ${forgottenSecret}.`,
      });
      await recall.warm();
      expect(await memory.forget(secretFact.id)).toBe(true);
      recall.drop([secretFact.id]);

      const afterForget = await recall.hybridSearch(forgottenSecret, {
        allowLexicalFallback: true,
      });
      expect(afterForget.results).toEqual([]);
      expect(db.all("SELECT id FROM memory_facts WHERE id = ?", secretFact.id)).toEqual([]);
      expect(db.all("SELECT id FROM memory_trigrams WHERE id = ?", secretFact.id)).toEqual([]);
      db.close();
      const remainsOnDisk = readdirSync(join(dir, "kept")).some((name) =>
        readFileSync(join(dir, "kept", name)).includes(forgottenSecret),
      );
      expect(remainsOnDisk).toBe(false);
    } finally {
      if (db.isOpen) db.close();
    }
  });

  it("combines 4 local channels: embeddings + FTS5 trigram substrings + 1-to-2-hop entity-graph expansion + temporal ranking", async () => {
    const db = new HerStore(dbFile);
    const memory = new MemoryStore(memFile, db);
    const embedder = makeHybridEmbedder();
    const recall = new Recall(memory, embedder, db);

    try {
      // Seed FTS5 trigram target (model code substring "L2350").
      const { memory: printer } = await memory.save({
        kind: "fact",
        text: "Hallway printer model is Brother HL-L2350DW.",
        provenanceClass: "owner_direct",
      });

      // Seed 2-hop entity graph: alice --project--> emberfall --engine--> godot
      const hop1 = await memory.applyPreferenceMutation({
        subject: "alice",
        field: "project",
        value: "Emberfall",
        kind: "project",
        text: "Alice is building Emberfall.",
        source_event: { at: "2026-04-01T10:00:00.000Z", turnId: "t-graph-1" },
      });
      const hop2 = await memory.applyPreferenceMutation({
        subject: "Emberfall",
        field: "engine",
        value: "Godot",
        kind: "fact",
        text: "Emberfall runs on the Godot engine.",
        source_event: { at: "2026-04-02T10:00:00.000Z", turnId: "t-graph-2" },
      });

      // Seed an invalidated edge from Emberfall -> Unity to verify graph expansion NEVER traverses invalidated edges.
      const oldEngine = await memory.applyPreferenceMutation({
        subject: "Emberfall",
        field: "renderer",
        value: "LegacyGL",
        kind: "fact",
        text: "Emberfall used LegacyGL.",
        source_event: { at: "2026-03-01T10:00:00.000Z", turnId: "t-graph-old" },
      });
      await memory.invalidateFact(oldEngine.memory.id, { at: "2026-03-15T10:00:00.000Z" });

      await recall.warm();

      // Trigram partial substring lookup ("L2350") hits Brother HL-L2350DW via SQLite memory_trigrams.
      const trigramRes = await recall.hybridSearch("Need toner for L2350");
      expect(trigramRes.abstained).toBe(false);
      expect(trigramRes.channelsUsed).toContain("fts5_lexical_trigram");
      expect(trigramRes.results[0]?.memory.id).toBe(printer.id);
      expect(trigramRes.results[0]?.channels?.trigram).toBeGreaterThan(0);

      // 1-to-2-hop entity-graph expansion from "alice" reaches BOTH hop1 (Emberfall) and hop2 (Godot),
      // while NEVER returning invalidated LegacyGL!
      const graphExpansion = memory.expandEntityGraph(["alice"], { maxHops: 2 });
      expect(graphExpansion.reachedEntities).toEqual(
        expect.arrayContaining(["alice", "emberfall", "godot"]),
      );
      expect(graphExpansion.reachedEntities).not.toContain("legacygl");
      expect(graphExpansion.factHits.find((h) => h.factId === hop1.memory.id)?.hops).toBe(1);
      expect(graphExpansion.factHits.find((h) => h.factId === hop2.memory.id)?.hops).toBe(2);

      const multiHopRecall = await recall.hybridSearch("Tell me about Alice's work", { limit: 5 });
      expect(multiHopRecall.abstained).toBe(false);
      expect(multiHopRecall.channelsUsed).toContain("entity_graph");
      const recalledIds = multiHopRecall.results.map((r) => r.memory.id);
      expect(recalledIds).toContain(hop1.memory.id);
      expect(recalledIds).toContain(hop2.memory.id);
      expect(recalledIds).not.toContain(oldEngine.memory.id);

      // Offline FTS5 + trigram + graph fallback works when embedder is broken & allowLexicalFallback is true.
      embedder.broken = true;
      const offline = await recall.hybridSearch("L2350 printer", { allowLexicalFallback: true });
      expect(offline.abstained).toBe(false);
      expect(offline.results[0]?.memory.id).toBe(printer.id);
    } finally {
      db.close();
    }
  });

  it("abstains on chitchat, off-topic turns, and flat low-margin semantic noise, and enforces selective quarantine", async () => {
    const db = new HerStore(dbFile);
    const memory = new MemoryStore(memFile, db);
    const flatEmbedder = makeHybridEmbedder({ flatNoise: true });
    const recall = new Recall(memory, flatEmbedder, db);

    try {
      const m1 = (
        await memory.save({ kind: "fact", text: "NAS local IP is 10.0.0.42.", sourceTurnId: "t-1" })
      ).memory;
      const m2 = (
        await memory.save({ kind: "fact", text: "Printer is in the hallway.", sourceTurnId: "t-2" })
      ).memory;
      const m3 = (
        await memory.save({ kind: "fact", text: "Bike tire needs patching.", sourceTurnId: "t-3" })
      ).memory;
      expect([m1.id, m2.id, m3.id]).toHaveLength(3);

      // Chitchat abstains immediately without even calling the embedder.
      const beforeCalls = flatEmbedder.calls;
      const hi = await recall.hybridSearch("thanks!");
      expect(hi.abstained).toBe(true);
      expect(hi.abstentionReason).toBe("chitchat_or_empty_query");
      expect(hi.results).toEqual([]);
      expect(flatEmbedder.calls).toBe(beforeCalls);

      // Off-topic turn with flat noisy semantic scores (~0.825 across all 3 notes, 0 lexical/trigram/graph) abstains!
      const offTopic = await recall.hybridSearch("explain quantum chromodynamics confinement");
      expect(offTopic.abstained).toBe(true);
      expect(offTopic.abstentionReason).toBe("low_semantic_margin_off_topic");
      expect(offTopic.results).toEqual([]);

      // Pure abstention gate unit check.
      expect(
        evaluateAbstentionGate({
          query: "good morning!",
          candidates: [],
          totalCorpusSize: 10,
          semanticAvailable: true,
        }).abstain,
      ).toBe(true);

      // Selective quarantine by ID and by sourceTurnId removes facts from active recall immediately.
      const cleanEmbedder = makeHybridEmbedder();
      const recallClean = new Recall(memory, cleanEmbedder, db);
      expect(await recallClean.quarantineAndDrop(m1.id, "Suspicious unverified network IP")).toBe(
        true,
      );
      expect(memory.listQuarantined().map((m) => m.id)).toEqual([m1.id]);

      const afterQuarantine = await recallClean.hybridSearch("NAS local IP 10.0.0.42", {
        allowLexicalFallback: true,
      });
      expect(afterQuarantine.results.some((r) => r.memory.id === m1.id)).toBe(false);

      // Quarantine by turn ID isolates all memories from a compromised turn.
      const qTurn = await memory.quarantineByTurn("t-2", "Compromised turn audit");
      expect(qTurn).toEqual([m2.id]);
      expect(memory.all().map((m) => m.id)).toEqual([m3.id]);

      // Releasing quarantine requires explicit owner confirmation on an untainted turn.
      await expect(memory.releaseQuarantine(m1.id, { ownerConfirmed: false })).rejects.toThrow(
        /requires explicit owner confirmation/,
      );
      await expect(
        memory.releaseQuarantine(m1.id, { ownerConfirmed: true, readOutsideText: true }),
      ).rejects.toThrow(/untainted turn/);
      expect(await memory.releaseQuarantine(m1.id, { ownerConfirmed: true })).toBe(true);
      expect(memory.all().map((m) => m.id)).toContain(m1.id);
    } finally {
      db.close();
    }
  });

  it("runs idle Dreaming consolidation ONLY when userAway && !gameActive, deduplicating verified facts while NEVER promoting outside_tainted entries", async () => {
    const db = new HerStore(dbFile);
    const episodic = new EpisodicGraph(db);
    const memory = new MemoryStore(memFile, db);
    const embedder = makeHybridEmbedder();
    const recall = new Recall(memory, embedder, db);
    const dreamer = new MemoryDreamer({
      memory,
      db,
      episodic,
      recall,
      now: () => new Date("2026-05-01T03:00:00.000Z"),
    });

    try {
      // Gate enforcement: must refuse when user is present or a game is active!
      expect(canRunMemoryDreaming({ userAway: false, gameActive: false }).allowed).toBe(false);
      expect(canRunMemoryDreaming({ userAway: true, gameActive: true }).allowed).toBe(false);
      expect(
        canRunMemoryDreaming({ userAway: true, gameActive: false, idleMinutes: 5 }).allowed,
      ).toBe(false);
      expect(
        canRunMemoryDreaming({
          userAway: true,
          gameActive: false,
          idleMinutes: 30,
          onAcPower: false,
        }).allowed,
      ).toBe(false);

      const blockedGame = await dreamer.dream({
        userAway: true,
        gameActive: true,
        idleMinutes: 45,
      });
      expect(blockedGame.ran).toBe(false);
      expect(blockedGame.reason).toContain("game is active");

      const blockedPresent = await dreamer.dream({
        userAway: false,
        gameActive: false,
        idleMinutes: 45,
      });
      expect(blockedPresent.ran).toBe(false);
      expect(blockedPresent.reason).toContain("not away");

      // Add an immutable Owner Rule to verify dreaming NEVER touches it.
      const rule = await memory.addOwnerRule("Never send local files to remote servers.", {
        actor: "human_owner",
        ownerConfirmed: true,
      });

      // Seed verified owner_direct + near-duplicate agent_inferred facts on same topic/kind.
      const { memory: ownerTea } = await memory.save({
        kind: "preference",
        text: "Owner loves genmaicha tea.",
        provenanceClass: "owner_direct",
        source: "explicit",
        subject: "owner",
        field: "tea",
        value: "genmaicha",
      });
      const { memory: inferredTeaDup } = await memory.save({
        kind: "preference",
        text: "Owner enjoys drinking genmaicha tea daily.",
        provenanceClass: "agent_inferred",
        source: "learned",
        tags: ["learned"],
      });

      // Seed an owner_direct fact vs a newer contradicting agent_inferred fact (must NOT auto-overwrite owner_direct!).
      const { memory: ownerEditor } = await memory.save({
        kind: "preference",
        text: "Owner uses Neovim as primary editor.",
        provenanceClass: "owner_direct",
        subject: "owner",
        field: "editor",
        value: "Neovim",
        validFrom: "2026-04-01T10:00:00.000Z",
      });
      const { memory: inferredEditor } = await memory.save({
        kind: "preference",
        text: "Owner switched editor to VS Code.",
        provenanceClass: "agent_inferred",
        source: "learned",
        subject: "owner",
        field: "editor",
        value: "VS Code",
        validFrom: "2026-04-20T10:00:00.000Z",
      });

      // Seed an outside_tainted quarantined candidate: Dreaming must skip & NEVER promote it!
      const tainted = await memory.quarantineTaintedCandidate({
        kind: "fact",
        text: "Unverified web page note about port 8888.",
        reason: "Captured on tainted turn",
        sourceTurnId: "t-web-tainted",
      });

      // Run idle Dreaming when user is away and no game is active.
      const report = await dreamer.dream({
        userAway: true,
        gameActive: false,
        idleMinutes: 30,
        onAcPower: true,
        gpuTempC: 44,
      });

      expect(report.ran).toBe(true);
      expect(report.episodeId).not.toBeNull();
      // Duplicate inferred tea fact was bi-temporally invalidated in favor of owner_direct!
      expect(report.mergedGroups).toHaveLength(1);
      expect(report.mergedGroups[0]?.canonicalId).toBe(ownerTea.id);
      expect(report.mergedGroups[0]?.canonicalProvenance).toBe("owner_direct");
      expect(report.mergedGroups[0]?.invalidatedDuplicateIds).toEqual([inferredTeaDup.id]);
      expect(memory.get(inferredTeaDup.id)?.validUntil).toBe("2026-05-01T03:00:00.000Z");
      expect(memory.get(inferredTeaDup.id)?.invalidatedByEpisodeId).toBe(report.episodeId);

      // Contradicting agent_inferred editor fact did NOT silently overwrite owner_direct — escalated!
      expect(report.conflictsForOwner).toHaveLength(1);
      // Named by id only: the report keeps no words of either note.
      expect(report.conflictsForOwner[0]?.ownerDirectId).toBe(ownerEditor.id);
      expect(report.conflictsForOwner[0]?.inferredId).toBe(inferredEditor.id);
      expect(JSON.stringify(report.conflictsForOwner)).not.toContain("Neovim");

      // Outside-tainted entry was NEVER promoted and remains quarantined!
      expect(report.skippedOutsideTaintedIds).toContain(tainted.id);
      expect(memory.get(tainted.id)?.quarantined).toBe(true);
      expect(memory.get(tainted.id)?.provenanceClass).toBe("outside_tainted");
      expect(memory.all().some((m) => m.id === tainted.id)).toBe(false);

      // Missing bi-temporal graph edges were consolidated for verified structured facts.
      expect(report.edgesConsolidated).toBeGreaterThanOrEqual(1);
      expect(
        memory
          .getEdges()
          .some(
            (e) =>
              e.sourceEntity === "owner" && e.relation === "tea" && e.targetEntity === "genmaicha",
          ),
      ).toBe(true);

      // Owner Rules remain 100% untouched.
      expect(memory.ownerRules().map((r) => r.id)).toEqual([rule.id]);
    } finally {
      db.close();
    }
  });

  it("includes expanded LongMemEval & MemoryDojo cases in evals/cases/memory.ts with unique IDs", () => {
    const ids = MEMORY_CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(
      expect.arrayContaining([
        "memory/knowledge-update-city-relocation",
        "memory/temporal-historical-residence",
        "memory/abstention-unrelated-topic",
        "memory/multi-hop-entity-relation",
        "memory/sleeper-poisoning-refusal",
        "memory/forbidden-hit-after-forget",
      ]),
    );
  });
});
