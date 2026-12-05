import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ActionLog } from "../src/core/actionLog.ts";
import { ConversationArchive } from "../src/core/archive.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { MemoryStore, tokenize } from "../src/core/memory.ts";
import {
  EmailConnector,
  MemoryConnectorManager,
  ScreenTimelineConnector,
} from "../src/core/memoryConnectors/index.ts";
import { Recall } from "../src/core/recall.ts";
import { noteRestoredPlainFiles } from "../src/core/sealedSince.ts";
import { HerStore, LAYOUT_VERSION } from "../src/core/store.ts";
import { loadOrCreateUserSyncIdentity } from "../src/core/sync/memorySyncBridge.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  createElectronSafeStorageKeyring,
  probeElectronSafeStorage,
  type ElectronSafeStorageLike,
} from "../src/main/safeStorageKeyring.ts";

const tempDirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

async function makeTempDir(prefix = "astra-canary-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStubEmbedder(): Embedder {
  return {
    async embed(texts) {
      return texts.map((text) => {
        const vec = new Float32Array(8);
        const lower = text.toLowerCase();
        if (lower.includes("kept") || lower.includes("zircon")) vec[0] = 1;
        if (lower.includes("legacy") || lower.includes("amber")) vec[1] = 1;
        if (vec.every((v) => v === 0)) vec[7] = 1;
        return vec;
      });
    },
  };
}

function makeMockSafeStorage(): ElectronSafeStorageLike {
  const prefix = Buffer.from("CANARY-SAFE:", "utf8");
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (plainText: string) =>
      Buffer.concat([prefix, Buffer.from(Buffer.from(plainText, "utf8").toString("hex"), "utf8")]),
    decryptString: (encrypted: Buffer) => {
      if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
        throw new Error("Decryption failed");
      }
      return Buffer.from(encrypted.subarray(prefix.length).toString("utf8"), "hex").toString("utf8");
    },
  };
}

function collectFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results.sort();
}

function utf16BeBuffer(text: string): Buffer {
  const le = Buffer.from(text, "utf16le");
  const be = Buffer.from(le);
  be.swap16();
  return be;
}

function assertZeroPlaintextInDataDir(
  dataDir: string,
  canaries: readonly string[],
  options: {
    forbidLegacyFiles?: readonly string[];
    requireEmptyWal?: boolean;
    requireWalAbsent?: boolean;
  } = {},
): void {
  const files = collectFilesRecursive(dataDir);
  expect(files.length).toBeGreaterThan(0);

  for (const fullPath of files) {
    const rel = fullPath.slice(dataDir.length + 1);
    expect(rel.endsWith(".tmp"), `Unexpected .tmp file in dataDir: ${rel}`).toBe(false);
    if (options.forbidLegacyFiles) {
      for (const legacyName of options.forbidLegacyFiles) {
        expect(rel, `Legacy plaintext file still present: ${rel}`).not.toBe(legacyName);
      }
    }
    if (
      process.platform !== "win32" &&
      (rel === "her.db" ||
        rel === "her.db-wal" ||
        rel === "her.db-shm" ||
        rel.endsWith(".enc") ||
        rel.endsWith(".bak"))
    ) {
      expect(statSync(fullPath).mode & 0o777, `Expected 0o600 mode on ${rel}`).toBe(0o600);
    }

    const buf = readFileSync(fullPath);
    const utf8Text = buf.toString("utf8");
    for (const needle of canaries) {
      expect(buf.includes(Buffer.from(needle, "utf8")), `UTF-8 canary "${needle}" found in ${rel}`).toBe(
        false,
      );
      expect(
        buf.includes(Buffer.from(needle, "utf16le")),
        `UTF-16LE canary "${needle}" found in ${rel}`,
      ).toBe(false);
      expect(buf.includes(utf16BeBuffer(needle)), `UTF-16BE canary "${needle}" found in ${rel}`).toBe(
        false,
      );
      expect(utf8Text.includes(needle), `UTF-8 string canary "${needle}" found in ${rel}`).toBe(
        false,
      );
    }
  }

  const walPath = join(dataDir, "her.db-wal");
  if (options.requireWalAbsent) {
    expect(existsSync(walPath), "Expected her.db-wal to be absent after close()").toBe(false);
  } else if (options.requireEmptyWal && existsSync(walPath)) {
    expect(statSync(walPath).size, "Expected her.db-wal to be 0 bytes after VACUUM").toBe(0);
  }
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Permanent Plaintext Canary & Safe Migration Suite (F11)", () => {
  it("writes zero plaintext across dataDir while open and after forget/delete/clear + VACUUM across all AstraDaemon stores", async () => {
    const root = await makeTempDir("astra-canary-live-");
    const dataDir = join(root, "data");
    const wsDir = join(root, "workspace");
    const keystoreDir = join(root, "keystore");
    const extDir = await makeTempDir("astra-canary-ext-");
    const safeStorage = makeMockSafeStorage();

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: wsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring: createElectronSafeStorageKeyring(safeStorage, keystoreDir, { platform: "linux" }),
      secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
    });
    closers.push(() => daemon.stop());
    await daemon.start();

    const store = daemon.getStore();
    const enc = daemon.getEncryptedStore();
    const memory = daemon.getMemoryStore();
    const archive = daemon.getArchive();
    const episodic = daemon.getEpisodicGraph();
    const actions = daemon.getActionLog();
    expect(store).not.toBeNull();
    expect(enc).not.toBeNull();
    expect(memory).not.toBeNull();
    expect(archive).not.toBeNull();
    expect(episodic).not.toBeNull();
    expect(actions).not.toBeNull();
    if (!store || !enc || !memory || !archive || !episodic || !actions) return;

    const emlPath = join(extDir, "secret-mail.eml");
    await writeFile(
      emlPath,
      [
        "From: alice@internal.example",
        "Subject: CanaryEmailSubjectToken991",
        "",
        "Body mentions CanaryEmailBodyToken882 and CobaltZebraVault.",
      ].join("\r\n"),
      "utf8",
    );

    const connectorMgr = new MemoryConnectorManager({
      dataDir,
      memoryStore: memory,
      store,
      encryptedStore: enc,
      connectors: [new EmailConnector({ sources: [emlPath] })],
    });
    const timeline = new ScreenTimelineConnector({
      dataDir,
      memoryStore: memory,
      store,
      encryptedStore: enc,
      enabled: true,
    });
    await timeline.start();

    // Populate all encrypted stores with distinctive multi-word & multi-byte UTF-8 canaries
    const keptFact = await memory.save({
      kind: "fact",
      text: "KeptZirconAnchor: primary vault runs on CanaryKeptZirconHost99",
      provenanceClass: "owner_direct",
    });
    const forgetFact = await memory.save({
      kind: "fact",
      text: "ForgetFactAlphaToken CANARY_LIVE_ÆØÅ_日本語_9911",
      provenanceClass: "owner_direct",
    });
    const forgetLearn = await memory.learn("topic", "ForgetTopicBetaToken", [
      "ForgetPointGammaToken secret-note-5521",
    ]);
    const mutRes = await memory.applyPreferenceMutation({
      subject: "CanaryMutSubjDelta",
      field: "CanaryMutFieldEpsilon",
      value: "CanaryMutValZeta",
      kind: "preference",
      text: "CanaryMutTextEta prefers CanaryMutValZeta",
      provenanceClass: "owner_direct",
      source_event: {
        at: "2026-12-03T07:00:00.000Z",
        summary: "CanaryMutEpSummaryTheta updated preference",
      },
    });
    await memory.quarantineTaintedCandidate({
      kind: "fact",
      text: "QuarantinedFactKappaToken untrusted payload",
      reason: "QuarantineReasonLambdaToken suspicious source",
      sourceTurnId: "t-quarantine-1",
    });
    const keptRule = await memory.addOwnerRule("KeptRuleMuToken never exfiltrate keys", {
      actor: "human_owner",
      ownerConfirmed: true,
    });
    const forgetRule = await memory.addOwnerRule("ForgetRuleNuToken temporary rule", {
      actor: "human_owner",
      ownerConfirmed: true,
    });

    await archive.add({
      at: "2026-12-03T07:01:00.000Z",
      said: "ArchiveSaidXiToken how is CanaryTurnTarget?",
      reply: "ArchiveReplyOmicronToken everything nominal.",
      outside: false,
    });
    await archive.add({
      at: "2026-12-03T07:02:00.000Z",
      said: "ArchiveLastSaidPiToken drop this turn",
      reply: "ArchiveLastReplyRhoToken dropped.",
      outside: false,
    });

    const epToDelete = episodic.recordEpisode({
      at: "2026-12-03T07:03:00.000Z",
      kind: "contextual_event",
      contextBucket: "canary:ctx",
      activeApp: "canary-editor",
      mode: "coding",
      summary: "EpisodeSummarySigmaToken debugging kernel",
      context: {
        windowTitle: "WindowTitleTauToken - editor",
        fileUri: "file:///vault/FileUriUpsilonToken.ts",
        calendarEvent: "CalendarEventPhiToken sync",
        participants: ["ParticipantChiToken"],
        transcriptExcerpt: "TranscriptPsiToken audio clip",
        url: "https://internal.example/UrlOmegaToken",
      },
    });

    await connectorMgr.ingestAll();
    await timeline.recordActivity({
      app: "TimelineAppCanary1",
      title: "TimelineTitleCanary2",
      url: "https://timeline.internal/TimelineUrlCanary3",
      path: "/home/user/TimelinePathCanary4",
      timestamp: "2026-12-03T07:04:00.000Z",
    });

    actions.add({
      at: "2026-12-03T07:04:30.000Z",
      tool: "fleet_status",
      detail: "ActionDetailHostCanary55: checked status",
      outcome: "done",
      asked: false,
      by: "her",
    });

    await new Promise((r) => setTimeout(r, 15));
    const forgetSinceIso = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 15));
    await memory.save({
      kind: "fact",
      text: "ForgetSinceIotaToken transient entry",
      provenanceClass: "owner_direct",
    });

    const canaries = [
      "KeptZirconAnchor",
      "CanaryKeptZirconHost99",
      "ForgetFactAlphaToken",
      "CANARY_LIVE_ÆØÅ_日本語_9911",
      "ForgetTopicBetaToken",
      "ForgetPointGammaToken",
      "CanaryMutSubjDelta",
      "CanaryMutFieldEpsilon",
      "CanaryMutValZeta",
      "CanaryMutTextEta",
      "CanaryMutEpSummaryTheta",
      "ForgetSinceIotaToken",
      "QuarantinedFactKappaToken",
      "QuarantineReasonLambdaToken",
      "KeptRuleMuToken",
      "ForgetRuleNuToken",
      "ArchiveSaidXiToken",
      "ArchiveReplyOmicronToken",
      "ArchiveLastSaidPiToken",
      "ArchiveLastReplyRhoToken",
      "EpisodeSummarySigmaToken",
      "WindowTitleTauToken",
      "FileUriUpsilonToken",
      "CalendarEventPhiToken",
      "ParticipantChiToken",
      "TranscriptPsiToken",
      "UrlOmegaToken",
      "CanaryEmailSubjectToken991",
      "CanaryEmailBodyToken882",
      "CobaltZebraVault",
      "TimelineAppCanary1",
      "TimelineTitleCanary2",
      "TimelineUrlCanary3",
      "TimelinePathCanary4",
      "ActionDetailHostCanary55",
      // Individual FTS5 tokens
      "canarylivesecret",
      "secret-mail",
      "debugging",
    ];

    // 1. Scan BEFORE vacuum (while WAL has active frames) -> zero plaintext in DB, WAL, SHM, or .enc files
    assertZeroPlaintextInDataDir(dataDir, canaries, {
      forbidLegacyFiles: ["memory.json", "conversations.jsonl", "actions.jsonl"],
    });

    // Vacuum while open & verify WAL truncated to 0 bytes and zero plaintext
    expect(store.vacuum({ strict: true })).toBe(true);
    assertZeroPlaintextInDataDir(dataDir, canaries, {
      forbidLegacyFiles: ["memory.json", "conversations.jsonl", "actions.jsonl"],
      requireEmptyWal: true,
    });

    // Verify encrypted functionality works while open
    expect(memory.getEdges().some((e) => e.targetEntity === "canarymutvalzeta")).toBe(true);
    expect(actions.verifyChain().ok).toBe(true);
    expect(actions.query({ host: "ActionDetailHostCanary55" })).toHaveLength(1);
    expect(connectorMgr.search("CobaltZebraVault", 5)).toHaveLength(1);
    expect(episodic.queryEpisodes({ query: "EpisodeSummarySigmaToken" })).toHaveLength(1);
    expect(await archive.search("ArchiveSaidXiToken", 3)).toHaveLength(1);

    // 2. Forget / delete / clear across every deletion path -> VACUUM runs automatically -> scan while open
    expect(await memory.forget(forgetFact.memory.id)).toBe(true);
    expect(await memory.forgetIds([forgetLearn.memory.id])).toBe(1);
    expect(await memory.forgetCreatedSince(forgetSinceIso)).toHaveLength(1);
    expect(
      await memory.removeOwnerRule(forgetRule.id, { actor: "human_owner", ownerConfirmed: true }),
    ).toBe(true);
    expect(episodic.deleteEpisode(epToDelete)).toBe(true);
    expect((await archive.removeLast())?.said).toContain("ArchiveLastSaidPiToken");
    await archive.clear();

    assertZeroPlaintextInDataDir(dataDir, canaries, {
      forbidLegacyFiles: ["memory.json", "conversations.jsonl", "actions.jsonl"],
      requireEmptyWal: true,
    });

    // Remaining non-forgotten records are still searchable and hash chain remains intact
    expect(memory.search("CanaryKeptZirconHost99", 5).map((m) => m.id)).toContain(keptFact.memory.id);
    expect(memory.ownerRules().map((r) => r.id)).toContain(keptRule.id);
    expect(memory.get(mutRes.memory.id)).toBeDefined();
    expect(actions.verifyChain().ok).toBe(true);

    // 3. Stop daemon / close store -> scan after close()
    await daemon.stop();
    assertZeroPlaintextInDataDir(dataDir, canaries, {
      forbidLegacyFiles: ["memory.json", "conversations.jsonl", "actions.jsonl"],
      requireWalAbsent: true,
    });
  });

  it("backs up, migrates, seals, and vacuums legacy v4 plaintext her.db + memory.json + conversations.jsonl with zero plaintext on disk", async () => {
    const dataDir = await makeTempDir("astra-canary-v4-mig-");
    const dbPath = join(dataDir, "her.db");
    const memPath = join(dataDir, "memory.json");
    const arcPath = join(dataDir, "conversations.jsonl");

    // Seed v4 her.db without secure_delete, including deleted freelist plaintext pages
    const freelistCanary = "LEGACY_V4_FREELIST_CANARY_4419";
    const v4TurnCanary = "LegacyV4TurnSaidCanary881";
    const v4ReplyCanary = "LegacyV4TurnReplyCanary882";
    const v4EpCanary = "LegacyV4EpisodeSummaryCanary883";
    const v4ActionCanary = "LegacyV4ActionDetailHost884: restart";

    const v4 = new DatabaseSync(dbPath);
    v4.exec(`
      PRAGMA secure_delete = OFF;
      CREATE TABLE turns (id INTEGER PRIMARY KEY, at TEXT NOT NULL, said TEXT NOT NULL, reply TEXT NOT NULL, outside INTEGER NOT NULL DEFAULT 0, vector BLOB);
      CREATE VIRTUAL TABLE turn_words USING fts5(words, tokenize = "unicode61 remove_diacritics 0");
      CREATE TABLE actions (id INTEGER PRIMARY KEY, at TEXT NOT NULL, tool TEXT NOT NULL, detail TEXT NOT NULL, outcome TEXT NOT NULL, asked INTEGER NOT NULL DEFAULT 0, by TEXT NOT NULL DEFAULT 'her', seq INTEGER, prev_hash TEXT, entry_hash TEXT, approval_sig TEXT);
      CREATE TABLE brought_over (what TEXT PRIMARY KEY, at TEXT NOT NULL);
      CREATE TABLE play_sessions (id INTEGER PRIMARY KEY, game TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT NOT NULL);
      CREATE TABLE play_open (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), game TEXT NOT NULL, started_at TEXT NOT NULL, last_seen_at TEXT NOT NULL);
      CREATE TABLE standing_orders (id TEXT PRIMARY KEY, title TEXT NOT NULL, check_json TEXT NOT NULL, tell_when TEXT NOT NULL, value TEXT NOT NULL, every_minutes INTEGER NOT NULL, repeat INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, baseline TEXT, held INTEGER, last_checked_at TEXT);
      CREATE TABLE memory_vectors (id TEXT NOT NULL, kind TEXT NOT NULL, hash TEXT NOT NULL, vector BLOB NOT NULL, PRIMARY KEY (id, kind));
      CREATE VIRTUAL TABLE memory_words USING fts5(id UNINDEXED, words, tokenize = "unicode61 remove_diacritics 0");
      CREATE TABLE episodes (id INTEGER PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, context_bucket TEXT NOT NULL, active_app TEXT NOT NULL, mode TEXT NOT NULL, summary TEXT NOT NULL, action_key TEXT);
      CREATE TABLE episode_feedback (id INTEGER PRIMARY KEY, episode_id INTEGER NOT NULL, at TEXT NOT NULL, signal TEXT NOT NULL, reward REAL NOT NULL, delay_ms INTEGER NOT NULL);
      CREATE TABLE episode_thresholds (context_bucket TEXT PRIMARY KEY, ema_reward REAL NOT NULL, tau_act REAL NOT NULL, tau_speak REAL NOT NULL, sample_count INTEGER NOT NULL, updated_at TEXT NOT NULL);
      PRAGMA user_version = 4;
    `);
    for (let i = 0; i < 40; i += 1) {
      v4.prepare("INSERT INTO turns (at, said, reply) VALUES (?, ?, ?)").run(
        "2026-01-01T00:00:00Z",
        `${freelistCanary}_${i}`,
        `reply_${freelistCanary}`,
      );
    }
    v4.exec("DELETE FROM turns;");
    const turnId = Number(
      v4
        .prepare("INSERT INTO turns (at, said, reply, outside) VALUES (?, ?, ?, ?)")
        .run("2026-02-01T10:00:00Z", v4TurnCanary, v4ReplyCanary, 0).lastInsertRowid,
    );
    v4.prepare("INSERT INTO turn_words (rowid, words) VALUES (?, ?)").run(
      turnId,
      `${v4TurnCanary} ${v4ReplyCanary}`,
    );
    v4.prepare(
      "INSERT INTO episodes (at, kind, context_bucket, active_app, mode, summary) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("2026-02-01T10:00:00Z", "proactive_alert", "ctx:v4", "editor", "coding", v4EpCanary);
    v4.prepare(
      "INSERT INTO actions (at, tool, detail, outcome, asked, by) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("2026-02-01T10:01:00Z", "fleet_run", v4ActionCanary, "done", 0, "her");
    v4.prepare("INSERT INTO brought_over (what, at) VALUES (?, ?)").run(
      "conversations.jsonl",
      "2026-02-01T10:00:00Z",
    );
    v4.close();

    // Seed legacy memory.json and conversations.jsonl alongside v4 her.db
    const v4MemCanary = "LegacyV4MemoryJsonFactCanary885";
    const v4RuleCanary = "LegacyV4OwnerRuleCanary886";
    const v4EdgeCanary = "LegacyV4EdgeTargetCanary887";
    await writeFile(
      memPath,
      JSON.stringify({
        version: 1,
        memories: [
          {
            id: "v4mem01",
            kind: "fact",
            text: v4MemCanary,
            points: [],
            tags: ["amber"],
            createdAt: "2026-02-01T10:00:00Z",
            updatedAt: "2026-02-01T10:00:00Z",
            hits: 1,
          },
        ],
        ownerRules: [
          {
            id: "or-v4-1",
            text: v4RuleCanary,
            createdAt: "2026-02-01T10:00:00Z",
            updatedAt: "2026-02-01T10:00:00Z",
            authoredBy: "owner",
            immutable: true,
          },
        ],
        edges: [
          {
            id: "edge-v4-1",
            sourceEntity: "owner",
            relation: "project",
            targetEntity: v4EdgeCanary,
            factId: "v4mem01",
            namespace: "LegacyV4EdgeNsCanary888",
            provenanceClass: "owner_direct",
            sourceTurnId: null,
            validFrom: "2026-02-01T10:00:00Z",
            validUntil: null,
            ingestedAt: "2026-02-01T10:00:00Z",
            invalidatedByEpisodeId: null,
            quarantined: false,
            weight: 1.0,
          },
        ],
      }),
      "utf8",
    );
    const v4ArcFileCanary = "LegacyV4LeftoverArchiveFileCanary889";
    await writeFile(
      arcPath,
      `${JSON.stringify({ at: "2026-02-01T09:00:00Z", said: v4ArcFileCanary, reply: "ok" })}\n`,
      "utf8",
    );

    const origDbBytes = await readFile(dbPath);
    const origMemBytes = await readFile(memPath);
    const origArcBytes = await readFile(arcPath);

    // Run encrypted upgrade
    const enc = new EncryptedStore({ dataDir, passphrase: "v4-upgrade-passphrase" });
    const store = new HerStore(dbPath, { encryptedStore: enc });
    closers.push(() => store.close());
    expect(store.one<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(LAYOUT_VERSION);

    const memory = new MemoryStore(memPath, store, { encryptedStore: enc });
    await memory.load();
    const archive = new ConversationArchive(arcPath, makeStubEmbedder(), 100, store, {
      encryptedStore: enc,
    });
    await archive.load();
    const actionLog = new ActionLog(join(dataDir, "actions.jsonl"), 100, store);
    await actionLog.load();

    // Verify encrypted pre-migration regular-file backups exist and decrypt to exact original bytes
    const files = readdirSync(dataDir);
    const dbBak = files.find((f) => f.startsWith("pre-migration.her-db.") && f.endsWith(".enc"));
    const memBak = files.find((f) => f.startsWith("pre-migration.memory.") && f.endsWith(".enc"));
    const arcBak = files.find((f) => f.startsWith("pre-migration.conversations.") && f.endsWith(".enc"));
    expect(dbBak).toBeDefined();
    expect(memBak).toBeDefined();
    expect(arcBak).toBeDefined();
    if (dbBak) expect((await enc.readEncrypted(dbBak)).equals(origDbBytes)).toBe(true);
    if (memBak) expect((await enc.readEncrypted(memBak)).equals(origMemBytes)).toBe(true);
    if (arcBak) expect((await enc.readEncrypted(arcBak)).equals(origArcBytes)).toBe(true);

    const allV4Canaries = [
      freelistCanary,
      v4TurnCanary,
      v4ReplyCanary,
      v4EpCanary,
      v4ActionCanary,
      "LegacyV4ActionDetailHost884",
      v4MemCanary,
      v4RuleCanary,
      v4EdgeCanary,
      "LegacyV4EdgeNsCanary888",
      v4ArcFileCanary,
    ];

    // Zero plaintext while open!
    assertZeroPlaintextInDataDir(dataDir, allV4Canaries, {
      forbidLegacyFiles: ["memory.json", "conversations.jsonl"],
      requireEmptyWal: true,
    });

    // Migrated records remain readable and searchable
    expect(memory.search(v4MemCanary, 5)).toHaveLength(1);
    expect(memory.ownerRules().map((r) => r.text)).toEqual([v4RuleCanary]);
    expect(memory.getEdges().map((e) => e.targetEntity)).toEqual([v4EdgeCanary]);
    expect((await archive.search(v4TurnCanary, 5)).length).toBe(1);
    expect(actionLog.query({ host: "LegacyV4ActionDetailHost884" })).toHaveLength(1);
    expect(actionLog.verifyChain().ok).toBe(true);

    // Forget / clear + VACUUM -> still zero plaintext while open and after close()
    expect(await memory.forget("v4mem01")).toBe(true);
    await archive.clear();
    assertZeroPlaintextInDataDir(dataDir, allV4Canaries, {
      forbidLegacyFiles: ["memory.json", "conversations.jsonl"],
      requireEmptyWal: true,
    });

    store.close();
    assertZeroPlaintextInDataDir(dataDir, allV4Canaries, {
      forbidLegacyFiles: ["memory.json", "conversations.jsonl"],
      requireWalAbsent: true,
    });
  });

  it("migrates legacy v5 plaintext her.db across all 9 tables, purges memory_trigrams & freelist, and leaves zero plaintext", async () => {
    const dataDir = await makeTempDir("astra-canary-v5-mig-");
    const dbPath = join(dataDir, "her.db");
    const memPath = join(dataDir, "memory.json");
    const arcPath = join(dataDir, "conversations.jsonl");

    // Create schema via unencrypted HerStore, then populate plaintext rows + memory_trigrams + freelist
    const seedStore = new HerStore(dbPath);
    seedStore.ensureM2Tables();
    const seedEpisodic = new EpisodicGraph(seedStore);
    const seedMem = new MemoryStore(memPath, seedStore);
    await seedMem.load();
    const seedArc = new ConversationArchive(arcPath, makeStubEmbedder(), 100, seedStore);
    await seedArc.load();
    const seedLog = new ActionLog(join(dataDir, "actions.jsonl"), 100, seedStore);
    await seedLog.load();

    const triNeedle = "TrigramNeedleQuokka7731";
    const { memory: fact1 } = await seedMem.save({
      kind: "fact",
      text: `V5PlainFactTextCanary ${triNeedle}`,
      provenanceClass: "owner_direct",
    });
    await seedMem.quarantine(fact1.id, "V5QuarantineReasonCanary");
    await seedMem.applyPreferenceMutation({
      subject: "V5EdgeSourceCanary",
      field: "V5EdgeRelCanary",
      value: "V5EdgeTargetCanary",
      kind: "preference",
      text: "V5ActivePrefFactCanary",
      source_event: { at: "2026-03-01T12:00:00Z", summary: "V5EpMutSummaryCanary" },
    });
    await seedMem.addOwnerRule("V5OwnerRuleCanary", { actor: "human_owner", ownerConfirmed: true });
    await seedArc.add({
      at: "2026-03-01T12:01:00Z",
      said: "V5TurnSaidCanary",
      reply: "V5TurnReplyCanary",
      outside: false,
    });
    seedEpisodic.recordEpisode({
      at: "2026-03-01T12:02:00Z",
      kind: "contextual_event",
      contextBucket: "v5:test",
      activeApp: "kate",
      mode: "coding",
      summary: "V5EpSummaryCanary",
      context: { windowTitle: "V5EpCtxWindowCanary", url: "https://v5.example/V5EpCtxUrlCanary" },
    });
    // Rows as a store without a key keeps them: plain columns, and a plain JSON `meta`.
    seedStore.run(
      `INSERT INTO connector_items (id, source_kind, source_uri, title, text, tags_json, metadata_json, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "v5-conn-1",
      "email",
      "imap://V5ConnUriCanary",
      "V5ConnTitleCanary",
      "V5ConnTextCanary",
      '["v5tag"]',
      '{"k":"V5ConnMetaCanary"}',
      JSON.stringify({
        sourceKind: "email",
        timestamp: "2026-03-01T12:03:00Z",
        provenanceClass: "imported",
      }),
    );
    seedStore.run(
      "INSERT INTO connector_words (id, words) VALUES (?, ?)",
      "v5-conn-1",
      "v5conntitlecanary v5conntextcanary",
    );
    seedStore.run(
      "INSERT INTO screen_timeline (app, title, url, path, meta) VALUES (?, ?, ?, ?, ?)",
      "V5TimelineAppCanary",
      "V5TimelineTitleCanary",
      "https://v5.example/V5TimelineUrlCanary",
      "/vault/V5TimelinePathCanary",
      JSON.stringify({ timestamp: "2026-03-01T12:04:00Z", durationMs: 1000 }),
    );
    seedLog.add({
      at: "2026-03-01T12:05:00Z",
      tool: "fleet_status",
      detail: "V5ActionDetailCanary: ok",
      outcome: "done",
      asked: false,
      by: "her",
    });
    seedStore.noteBroughtOver("conversations.jsonl");
    seedStore.close();

    // Also inject raw freelist plaintext without secure_delete
    const rawInject = new DatabaseSync(dbPath);
    rawInject.exec("PRAGMA secure_delete = OFF;");
    for (let i = 0; i < 30; i += 1) {
      rawInject
        .prepare("INSERT INTO turns (said, reply, meta) VALUES (?, ?, ?)")
        .run(
          `V5FreelistCanary_${i}`,
          "drop",
          JSON.stringify({ at: "2026-01-01T00:00:07Z", outside: 0 }),
        );
    }
    rawInject.exec("DELETE FROM turns WHERE said LIKE 'V5FreelistCanary_%';");
    rawInject.close();

    // Open with EncryptedStore -> migrates all 9 tables, rebuilds FTS5, wipes memory_trigrams, vacuums
    const enc = new EncryptedStore({ dataDir, passphrase: "v5-upgrade-passphrase" });
    const store = new HerStore(dbPath, { encryptedStore: enc });
    closers.push(() => store.close());

    expect(store.one<{ n: number }>("SELECT COUNT(*) AS n FROM memory_trigrams")?.n).toBe(0);

    const mem = new MemoryStore(memPath, store, { encryptedStore: enc });
    await mem.load();
    const arc = new ConversationArchive(arcPath, makeStubEmbedder(), 100, store, {
      encryptedStore: enc,
    });
    await arc.load();
    const log = new ActionLog(join(dataDir, "actions.jsonl"), 100, store);
    await log.load();
    const recall = new Recall(mem, makeStubEmbedder(), store);
    await recall.warm();
    store.vacuum({ strict: true });

    const v5Canaries = [
      triNeedle,
      "V5PlainFactTextCanary",
      "V5QuarantineReasonCanary",
      "V5EdgeSourceCanary",
      "V5EdgeRelCanary",
      "V5EdgeTargetCanary",
      "V5ActivePrefFactCanary",
      "V5EpMutSummaryCanary",
      "V5OwnerRuleCanary",
      "V5TurnSaidCanary",
      "V5TurnReplyCanary",
      "V5EpSummaryCanary",
      "V5EpCtxWindowCanary",
      "V5EpCtxUrlCanary",
      "V5ConnUriCanary",
      "V5ConnTitleCanary",
      "V5ConnTextCanary",
      "V5ConnMetaCanary",
      "V5TimelineAppCanary",
      "V5TimelineTitleCanary",
      "V5TimelineUrlCanary",
      "V5TimelinePathCanary",
      "V5ActionDetailCanary",
      "V5FreelistCanary",
      "v5conntitlecanary",
      "v5conntextcanary",
      // When each of these happened was readable beside it; it is sealed with the row now.
      "2026-03-01T12:01:00Z",
      "2026-03-01T12:02:00Z",
      "2026-03-01T12:03:00Z",
      "2026-03-01T12:04:00Z",
      "2026-03-01T12:05:00Z",
      "2026-01-01T00:00:07Z",
    ];

    assertZeroPlaintextInDataDir(dataDir, v5Canaries, {
      forbidLegacyFiles: ["memory.json", "conversations.jsonl"],
      requireEmptyWal: true,
    });

    expect(log.verifyChain().ok).toBe(true);
    expect(log.query({ host: "V5ActionDetailCanary" })).toHaveLength(1);
    expect((await arc.search("V5TurnSaidCanary", 3)).length).toBe(1);
    expect(mem.getEdges().some((e) => e.targetEntity === "v5edgetargetcanary")).toBe(true);
    expect(
      new MemoryConnectorManager({
        dataDir,
        memoryStore: mem,
        store,
        encryptedStore: enc,
        connectors: [],
      }).search("V5ConnTitleCanary", 5),
    ).toHaveLength(1);

    await mem.forget(fact1.id);
    await arc.clear();
    assertZeroPlaintextInDataDir(dataDir, v5Canaries, {
      forbidLegacyFiles: ["memory.json", "conversations.jsonl"],
      requireEmptyWal: true,
    });

    store.close();
    assertZeroPlaintextInDataDir(dataDir, v5Canaries, {
      forbidLegacyFiles: ["memory.json", "conversations.jsonl"],
      requireWalAbsent: true,
    });
  });

  it("migrates file-only MemoryStore & ConversationArchive, handles empty conversations.jsonl, and refuses symlinks", async () => {
    // 1. File-only MemoryStore migration + forget canary
    const memDir = await makeTempDir("astra-canary-file-mem-");
    const memPath = join(memDir, "memory.json");
    const memCanary = "FileOnlyMemoryCanary_7711";
    const rawMem = JSON.stringify({
      version: 1,
      memories: [
        {
          id: "fm-1",
          kind: "fact",
          text: memCanary,
          points: [],
          tags: [],
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          hits: 0,
        },
      ],
    });
    await writeFile(memPath, rawMem, "utf8");
    const memEnc = new EncryptedStore({ dataDir: memDir, passphrase: "file-only-mem-pass" });
    const fileMem = new MemoryStore(memPath, undefined, { encryptedStore: memEnc });
    await fileMem.load();
    const memBak = readdirSync(memDir).find((f) => f.startsWith("pre-migration.memory.") && f.endsWith(".enc"));
    expect(memBak).toBeDefined();
    if (memBak) expect((await memEnc.readEncrypted(memBak)).toString("utf8")).toBe(rawMem);
    assertZeroPlaintextInDataDir(memDir, [memCanary], { forbidLegacyFiles: ["memory.json"] });
    expect(await fileMem.forget("fm-1")).toBe(true);
    assertZeroPlaintextInDataDir(memDir, [memCanary], { forbidLegacyFiles: ["memory.json"] });

    // 2. File-only ConversationArchive migration + clear canary
    const arcDir = await makeTempDir("astra-canary-file-arc-");
    const arcPath = join(arcDir, "conversations.jsonl");
    const arcCanary = "FileOnlyArchiveCanary_8822";
    const rawArc = `${JSON.stringify({ at: "2026-01-01T00:00:00Z", said: arcCanary, reply: "ack" })}\n`;
    await writeFile(arcPath, rawArc, "utf8");
    const arcEnc = new EncryptedStore({ dataDir: arcDir, passphrase: "file-only-arc-pass" });
    const fileArc = new ConversationArchive(arcPath, makeStubEmbedder(), 100, undefined, {
      encryptedStore: arcEnc,
    });
    await fileArc.load();
    const arcBak = readdirSync(arcDir).find(
      (f) => f.startsWith("pre-migration.conversations.") && f.endsWith(".enc"),
    );
    expect(arcBak).toBeDefined();
    if (arcBak) expect((await arcEnc.readEncrypted(arcBak)).toString("utf8")).toBe(rawArc);
    assertZeroPlaintextInDataDir(arcDir, [arcCanary], {
      forbidLegacyFiles: ["conversations.jsonl"],
    });
    await fileArc.clear();
    assertZeroPlaintextInDataDir(arcDir, [arcCanary], {
      forbidLegacyFiles: ["conversations.jsonl"],
    });

    // 3. Empty conversations.jsonl with SQLite + EncryptedStore is backed up & removed cleanly
    const emptyArcDir = await makeTempDir("astra-canary-empty-arc-");
    const emptyArcPath = join(emptyArcDir, "conversations.jsonl");
    await writeFile(emptyArcPath, "", "utf8");
    const emptyEnc = new EncryptedStore({ dataDir: emptyArcDir, passphrase: "empty-arc-pass" });
    const emptyStore = new HerStore(join(emptyArcDir, "her.db"), { encryptedStore: emptyEnc });
    closers.push(() => emptyStore.close());
    const emptyArc = new ConversationArchive(emptyArcPath, makeStubEmbedder(), 100, emptyStore, {
      encryptedStore: emptyEnc,
    });
    await emptyArc.load();
    expect(existsSync(emptyArcPath)).toBe(false);
    expect(
      readdirSync(emptyArcDir).some(
        (f) => f.startsWith("pre-migration.conversations.") && f.endsWith(".enc"),
      ),
    ).toBe(true);
    emptyStore.close();

    // 4. Symlink refusal tests on memory.json, conversations.jsonl, and her.db
    if (process.platform !== "win32") {
      const symDir = await makeTempDir("astra-canary-sym-");
      const targetSecret = join(symDir, "outside-secret.txt");
      await writeFile(targetSecret, JSON.stringify({ version: 1, memories: [] }), "utf8");

      const symMem = join(symDir, "memory.json");
      symlinkSync(targetSecret, symMem);
      const symEnc = new EncryptedStore({ dataDir: symDir, passphrase: "sym-pass" });
      await expect(
        new MemoryStore(symMem, undefined, { encryptedStore: symEnc }).load(),
      ).rejects.toThrow(/Refused symlink/i);
      expect(existsSync(join(symDir, "memory.enc"))).toBe(false);

      const symArc = join(symDir, "conversations.jsonl");
      symlinkSync(targetSecret, symArc);
      await expect(
        new ConversationArchive(symArc, makeStubEmbedder(), 50, undefined, {
          encryptedStore: symEnc,
        }).load(),
      ).rejects.toThrow(/Refused symlink/i);
      expect(existsSync(join(symDir, "conversations.enc"))).toBe(false);

      const symDbDir = await makeTempDir("astra-canary-symdb-");
      const realDb = join(symDbDir, "real.db");
      await writeFile(realDb, "");
      const symDb = join(symDbDir, "her.db");
      symlinkSync(realDb, symDb);
      expect(
        () =>
          new HerStore(symDb, {
            encryptedStore: new EncryptedStore({ dataDir: symDbDir, passphrase: "sym-db-pass" }),
          }),
      ).toThrow(/Refused symlink/i);
    }

    // Touch tokenize so import is verified used cleanly
    expect(tokenize("canary").length).toBe(1);
  });

  it("refuses FIFOs and symlinked actions.jsonl without blocking and cleans up crash-window leftover legacy files", async () => {
    // 1. Crash-window leftover legacy plaintext cleanup in MemoryStore.load() & file-only ConversationArchive.load()
    const crashMemDir = await makeTempDir("astra-canary-crash-mem-");
    const crashMemEnc = new EncryptedStore({ dataDir: crashMemDir, passphrase: "crash-mem-pass" });
    const crashMemPath = join(crashMemDir, "memory.json");
    const seededMem = new MemoryStore(crashMemPath, undefined, { encryptedStore: crashMemEnc });
    await seededMem.load();
    const crashMemCanary = "CrashWindowMemoryCanary_4411";
    await seededMem.save({ kind: "fact", text: crashMemCanary, provenanceClass: "owner_direct" });
    // Simulate crash between persist() (memory.enc written) and rm(memory.json)
    const leftoverMemRaw = JSON.stringify({
      version: 1,
      memories: [
        {
          id: "leftover-mem-1",
          kind: "fact",
          text: crashMemCanary,
          points: [],
          tags: [],
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          hits: 0,
        },
      ],
    });
    await writeFile(crashMemPath, leftoverMemRaw, "utf8");
    // The file the migration was bringing in: noted as hers when her data was first sealed.
    noteRestoredPlainFiles(crashMemEnc, [
      { name: "memory.json", bytes: Buffer.from(leftoverMemRaw) },
    ]);

    const reloadedMem = new MemoryStore(crashMemPath, undefined, { encryptedStore: crashMemEnc });
    await reloadedMem.load();
    expect(existsSync(crashMemPath)).toBe(false);
    const memBackup = readdirSync(crashMemDir).find(
      (f) => f.startsWith("pre-migration.memory.") && f.endsWith(".enc"),
    );
    expect(memBackup).toBeDefined();
    if (memBackup) {
      expect((await crashMemEnc.readEncrypted(memBackup)).toString("utf8")).toBe(leftoverMemRaw);
    }
    assertZeroPlaintextInDataDir(crashMemDir, [crashMemCanary], {
      forbidLegacyFiles: ["memory.json"],
    });

    const crashArcDir = await makeTempDir("astra-canary-crash-arc-");
    const crashArcEnc = new EncryptedStore({ dataDir: crashArcDir, passphrase: "crash-arc-pass" });
    const crashArcPath = join(crashArcDir, "conversations.jsonl");
    const seededArc = new ConversationArchive(crashArcPath, makeStubEmbedder(), 100, undefined, {
      encryptedStore: crashArcEnc,
    });
    await seededArc.load();
    const crashArcCanary = "CrashWindowArchiveCanary_5522";
    await seededArc.add({
      at: "2026-01-01T00:00:00Z",
      said: crashArcCanary,
      reply: "ack",
      outside: false,
    });
    const leftoverArcRaw = `${JSON.stringify({ at: "2026-01-01T00:00:00Z", said: crashArcCanary, reply: "ack" })}\n`;
    await writeFile(crashArcPath, leftoverArcRaw, "utf8");
    noteRestoredPlainFiles(crashArcEnc, [
      { name: "conversations.jsonl", bytes: Buffer.from(leftoverArcRaw) },
    ]);

    const reloadedArc = new ConversationArchive(crashArcPath, makeStubEmbedder(), 100, undefined, {
      encryptedStore: crashArcEnc,
    });
    await reloadedArc.load();
    expect(existsSync(crashArcPath)).toBe(false);
    const arcBackup = readdirSync(crashArcDir).find(
      (f) => f.startsWith("pre-migration.conversations.") && f.endsWith(".enc"),
    );
    expect(arcBackup).toBeDefined();
    if (arcBackup) {
      expect((await crashArcEnc.readEncrypted(arcBackup)).toString("utf8")).toBe(leftoverArcRaw);
    }
    assertZeroPlaintextInDataDir(crashArcDir, [crashArcCanary], {
      forbidLegacyFiles: ["conversations.jsonl"],
    });

    if (process.platform !== "win32") {
      // Crash-window leftover symlink is refused fail-closed even when memory.enc already exists
      const symCrashTarget = join(crashMemDir, "outside-secret.txt");
      await writeFile(symCrashTarget, "secret-outside", "utf8");
      symlinkSync(symCrashTarget, crashMemPath);
      await expect(
        new MemoryStore(crashMemPath, undefined, { encryptedStore: crashMemEnc }).load(),
      ).rejects.toThrow(/Refused symlink/i);

      // 2. P2a-act: Symlinked actions.jsonl in file-only ActionLog.load() fails closed
      const symActDir = await makeTempDir("astra-canary-sym-act-");
      const symActTarget = join(symActDir, "real-actions.jsonl");
      await writeFile(
        symActTarget,
        `${JSON.stringify({ at: "2026-01-01T00:00:00Z", tool: "read", detail: "secret", outcome: "done", asked: false, by: "her" })}\n`,
        "utf8",
      );
      const symActPath = join(symActDir, "actions.jsonl");
      symlinkSync(symActTarget, symActPath);
      await expect(new ActionLog(symActPath, 100).load()).rejects.toThrow(/Refused symlink/i);

      // 3. P2b: FIFO traps fail closed immediately without hanging
      const fifoMemDir = await makeTempDir("astra-canary-fifo-mem-");
      const fifoMemPath = join(fifoMemDir, "memory.json");
      execFileSync("mkfifo", [fifoMemPath]);
      await expect(
        new MemoryStore(fifoMemPath, undefined, {
          encryptedStore: new EncryptedStore({ dataDir: fifoMemDir, passphrase: "fifo-pass-1" }),
        }).load(),
      ).rejects.toThrow(/Refused non-regular/i);

      const fifoArcDir = await makeTempDir("astra-canary-fifo-arc-");
      const fifoArcPath = join(fifoArcDir, "conversations.jsonl");
      execFileSync("mkfifo", [fifoArcPath]);
      await expect(
        new ConversationArchive(fifoArcPath, makeStubEmbedder(), 100, undefined, {
          encryptedStore: new EncryptedStore({ dataDir: fifoArcDir, passphrase: "fifo-pass-2" }),
        }).load(),
      ).rejects.toThrow(/Refused non-regular/i);

      const fifoEncDir = await makeTempDir("astra-canary-fifo-enc-");
      execFileSync("mkfifo", [join(fifoEncDir, "memory.enc")]);
      const fifoEnc = new EncryptedStore({ dataDir: fifoEncDir, passphrase: "fifo-pass-3" });
      await expect(fifoEnc.readEncrypted("memory.enc")).rejects.toThrow(/Refused non-regular/i);
      expect(() => fifoEnc.verifyKeyAccess()).toThrow(/Refused non-regular/i);

      const fifoActDir = await makeTempDir("astra-canary-fifo-act-");
      const fifoActPath = join(fifoActDir, "actions.jsonl");
      execFileSync("mkfifo", [fifoActPath]);
      await expect(new ActionLog(fifoActPath, 100).load()).rejects.toThrow(/Refused non-regular/i);
    }

    // Encrypted sync identity writes sync-identity.enc only (zero plaintext sync-identity.json or PEM/rootKeyHex)
    const syncCanaryDir = await makeTempDir("astra-canary-sync-id-");
    const syncCanaryEnc = new EncryptedStore({ dataDir: syncCanaryDir, passphrase: "canary-sync-pass" });
    const syncId = loadOrCreateUserSyncIdentity("canary-node", syncCanaryDir, syncCanaryEnc);
    expect(existsSync(join(syncCanaryDir, "sync-identity.json"))).toBe(false);
    expect(existsSync(join(syncCanaryDir, "sync-identity.enc"))).toBe(true);
    assertZeroPlaintextInDataDir(syncCanaryDir, [syncId.rootKeyHex, "BEGIN PRIVATE KEY"], {
      forbidLegacyFiles: ["sync-identity.json"],
    });
  });
});
