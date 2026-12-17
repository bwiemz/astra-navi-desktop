import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CRASH_HEALTH_SEALED_FILE, CrashHealthStore } from "../src/core/crashReport.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  auditErasureCanaryResiduals,
  ERASURE_RECEIPTS_SEALED_FILE,
  ErasureReceiptStore,
  executeCryptographicErasure,
  probeCowFilesystemSnapshots,
  verifyErasureCascadeReceipt,
} from "../src/core/erasureCascade.ts";
import {
  INTERRUPTION_LOG_SEALED_FILE,
  InterruptionTelemetryStore,
} from "../src/core/interruptionTelemetry.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { MEMORY_OS_SEALED_FILE, MemoryOsStore } from "../src/core/memoryOs.ts";
import { generatePeerKeypair, PeerStateSyncEngine } from "../src/core/peerSync.ts";
import { SessionVcrRecorder } from "../src/core/sessionVcr.ts";
import { ShadowIfcTracker } from "../src/core/shadowIfc.ts";
import { HerStore, packVector } from "../src/core/store.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Phase v5.1 Widened 7-Surface Cryptographic Erasure Cascade", () => {
  it("erases planted canaries across ALL 7 surfaces with 0 of N residual leaks and blocks peer resurrection", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-erasure-7surf-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    const vcrDir = join(root, "vcr");
    const logsDir = join(root, "eval-logs");
    await mkdir(dataDir, { recursive: true });
    await mkdir(vcrDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });

    const key = randomBytes(32);
    const enc = new EncryptedStore({ dataDir, key });
    const herStore = await HerStore.open(join(dataDir, "her.db"), { encryptedStore: enc });
    const memoryStore = new MemoryStore(join(dataDir, "memory.json"), herStore, {
      encryptedStore: enc,
    });
    await memoryStore.load();

    const memoryOs = new MemoryOsStore({ encryptedStore: enc });
    const interruptionStore = new InterruptionTelemetryStore({ encryptedStore: enc });
    const crashStore = new CrashHealthStore({ encryptedStore: enc });
    const receiptStore = new ErasureReceiptStore({ encryptedStore: enc });
    const shadowIfc = new ShadowIfcTracker();

    const kpA = generatePeerKeypair("node-desktop-a");
    const kpB = generatePeerKeypair("node-laptop-b");
    const sharedSecret = randomBytes(32);
    const peerA = new PeerStateSyncEngine({
      nodeId: kpA.nodeId,
      privateKeyPem: kpA.privateKeyPem,
      publicKeyPem: kpA.publicKeyPem,
      sharedSecret,
      trustedPeers: { [kpB.nodeId]: kpB.publicKeyPem },
    });
    const peerB = new PeerStateSyncEngine({
      nodeId: kpB.nodeId,
      privateKeyPem: kpB.privateKeyPem,
      publicKeyPem: kpB.publicKeyPem,
      sharedSecret,
      trustedPeers: { [kpA.nodeId]: kpA.publicKeyPem },
    });

    const COMPARTMENT_ID = "compartment-sensitive-alpha";
    const canaries = [
      { id: "c1-sqlite", token: "CANARY_SQLITE_ROW_7F3A91" },
      { id: "c2-vault", token: "CANARY_HKDF_VAULT_4B8E22" },
      { id: "c3-hypergraph", token: "CANARY_DERIVED_ZETTEL_9D1C44" },
      { id: "c4-vcr", token: "CANARY_VCR_CASSETTE_2E6F55" },
      { id: "c5-logs", token: "CANARY_EVAL_LOG_8A0D66" },
      { id: "c6-peer", token: "CANARY_PEER_REPLICA_5C7B77" },
    ] as const;

    // 1. Plant Surface 1 (SQLite her.db + MemoryStore + vector cache)
    const { memory: sqliteMem } = await memoryStore.save({
      kind: "fact",
      text: `Sensitive lab memo containing ${canaries[0].token}`,
      namespace: COMPARTMENT_ID,
      provenanceClass: "owner_direct",
    });
    herStore.run(
      "INSERT OR REPLACE INTO memory_vectors (id, kind, hash, vector) VALUES (?, ?, ?, ?)",
      sqliteMem.id,
      "fact",
      "hash-canary-vec",
      packVector(new Float32Array([0.1, 0.2, 0.3, 0.4])),
    );

    // 2. Plant Surface 2 (HKDF Compartment Vault) + Surface 3 (Provenance-Hypergraph Descendants)
    await memoryOs.storeCompartmentSecret({
      compartmentId: COMPARTMENT_ID,
      entryId: "vault-canary-1",
      label: "Private Vault Entry",
      payload: { secret: canaries[1].token },
    });
    const rootEp = await memoryOs.recordEpisodicFact({
      id: "ep-root-secret",
      entity: "project",
      attribute: "codename",
      value: canaries[0].token,
      compartmentId: COMPARTMENT_ID,
    });
    // Derived note in DEFAULT compartment whose provenance parent is inside the erased root!
    const derivedNote = await memoryOs.addSemanticNote({
      id: "note-derived-summary",
      title: "Derived Summary",
      content: `Summary derived from secret: ${canaries[2].token}`,
      provenanceParents: [rootEp.record.id],
    });
    // 2nd-hop derived skill also in default compartment!
    await memoryOs.recordProceduralSkill({
      id: "skill-derived-playbook",
      name: "Derived Playbook",
      triggerPattern: "run derived check",
      steps: [`Check ${canaries[2].token}`],
      provenanceParents: [derivedNote.id],
    });

    // Also store a safe unrelated memory that MUST survive erasure intact!
    await memoryOs.recordEpisodicFact({
      id: "ep-safe-survivor",
      entity: "owner",
      attribute: "favorite_tea",
      value: "Genmaicha",
    });

    // 3. Plant Surface 4 (Session VCR cassettes — both plain .vcr.json and .vcr.json.gz)
    const vcrRec = new SessionVcrRecorder({ cassetteId: "cass-erased-1", sessionId: "sess-erased-1" });
    vcrRec.startTurn(`Turn referencing ${canaries[3].token}`);
    vcrRec.finishTurn(`Ack ${canaries[3].token}`);
    await vcrRec.saveCassette(join(vcrDir, "erased-1.vcr.json"), { dataDir });
    await vcrRec.saveCassette(join(vcrDir, "erased-1.vcr.json.gz"), { dataDir, compress: true });

    const safeVcr = new SessionVcrRecorder({ cassetteId: "cass-safe-1", sessionId: "sess-safe-1" });
    safeVcr.startTurn("Hello Astra");
    safeVcr.finishTurn("Hi Captain");
    await safeVcr.saveCassette(join(vcrDir, "safe-1.vcr.json"), { dataDir });

    // 4. Plant Surface 5 (Interruption log, Crash health ledger, Shadow IFC buffer, Eval JSONL log)
    const intEv = await interruptionStore.recordInterruption({
      triggerCategory: "system_notice",
      foregroundAppCategory: "ide_editor",
      gameModeActive: false,
      attentionState: "conversational",
      decision: "deliver_desktop",
    });
    await crashStore.recordCrash({
      error: new Error(`Crash mentioning ${canaries[4].token}`),
      appVersion: "1.0.0-beta.2",
      channel: "beta",
    });
    shadowIfc.registerUserInput(`Input with ${canaries[4].token}`);
    const evalLogPath = join(logsDir, "eval-trace.jsonl");
    await writeFile(
      evalLogPath,
      [
        JSON.stringify({ id: "keep-1", note: "harmless baseline line" }),
        JSON.stringify({ id: "drop-1", note: `Sensitive eval entry ${canaries[4].token}` }),
        "",
      ].join("\n"),
      "utf8",
    );

    // 5. Plant Surface 6 (E2E-synced LAN peer replica)
    const tWrite = Date.now() - 10_000;
    peerA.put(
      "peer-secret-key",
      "memory",
      { text: canaries[5].token, compartmentId: COMPARTMENT_ID },
      tWrite,
    );
    peerA.put("peer-safe-key", "memory", { text: "Safe synced note" }, tWrite);
    // Sync Peer A -> Peer B BEFORE erasure so Peer B holds a full replica!
    const preSyncEnv = peerA.exportEncryptedEnvelope();
    const mergedPre = peerB.importEncryptedEnvelope(preSyncEnv);
    expect(mergedPre.ok).toBe(true);
    expect(peerB.get("memory", "peer-secret-key", kpA.nodeId)).not.toBeNull();

    // Execute the widened 7-surface cryptographic erasure cascade!
    const cascade = await executeCryptographicErasure({
      targetIds: [sqliteMem.id, rootEp.record.id, intEv.id, "peer-secret-key"],
      compartmentId: COMPARTMENT_ID,
      sessionId: "sess-erased-1",
      matchTokens: canaries.map((c) => c.token),
      reason: "Owner right-to-be-forgotten cryptographic erasure audit",
      surfaces: {
        memoryStore,
        herStore,
        memoryOs,
        vcrDir,
        interruptionTelemetry: interruptionStore,
        crashHealth: crashStore,
        shadowIfcTracker: shadowIfc,
        evalLogPaths: [evalLogPath],
        peerSync: peerA,
        dataDir,
        receiptStore,
        signingPrivateKeyPem: kpA.privateKeyPem,
      },
    });

    // Verify receipt signature & all 7 surfaces executed!
    expect(verifyErasureCascadeReceipt(cascade.receipt, kpA.publicKeyPem)).toBe(true);
    expect(cascade.receipt.surfaces.sqliteAndVectors.executed).toBe(true);
    expect(cascade.receipt.surfaces.sqliteAndVectors.vacuumed).toBe(true);
    expect(cascade.receipt.surfaces.sqliteAndVectors.purgedVectorRows).toBeGreaterThanOrEqual(1);
    expect(cascade.receipt.surfaces.hkdfCompartmentKeys.keyDestroyed).toBe(true);
    expect(cascade.receipt.surfaces.hkdfCompartmentKeys.purgedVaultEntries).toBe(1);
    expect(cascade.receipt.surfaces.provenanceHypergraph.descendantCount).toBeGreaterThanOrEqual(2);
    expect(cascade.receipt.surfaces.sessionVcrCassettes.purgedCount).toBe(2);
    expect(cascade.receipt.surfaces.evalAndTelemetryLogs.purgedInterruptionEvents).toBe(1);
    expect(cascade.receipt.surfaces.evalAndTelemetryLogs.purgedCrashRecords).toBe(1);
    expect(cascade.receipt.surfaces.evalAndTelemetryLogs.shadowIfcCleared).toBe(true);
    expect(cascade.receipt.surfaces.evalAndTelemetryLogs.scrubbedEvalLogLines).toBe(1);
    expect(cascade.receipt.surfaces.lanPeerTombstones.signed).toBe(true);
    expect(cascade.emittedPeerTombstone).not.toBeNull();

    // Replicate signed erasure tombstone from Peer A -> Peer B
    const postSyncEnv = peerA.exportEncryptedEnvelope();
    const mergedPost = peerB.importEncryptedEnvelope(postSyncEnv);
    expect(mergedPost.ok).toBe(true);
    expect(peerB.get("memory", "peer-secret-key", kpA.nodeId)).toBeNull();
    expect(peerB.get("memory", "peer-safe-key", kpA.nodeId)).not.toBeNull();

    // Attempt stale resurrection attack on Peer B with older timestamp -> MUST BE REJECTED!
    const resurrectedCount = peerB.mergeRecords([
      {
        key: "peer-secret-key",
        namespace: "memory",
        value: { text: canaries[5].token, compartmentId: COMPARTMENT_ID },
        updatedAtMs: tWrite,
        originNodeId: kpA.nodeId,
        deleted: false,
      },
    ]);
    expect(resurrectedCount).toBe(0);
    expect(peerB.get("memory", "peer-secret-key", kpA.nodeId)).toBeNull();

    // Verify unrelated survivor data stayed intact
    expect(existsSync(join(vcrDir, "safe-1.vcr.json"))).toBe(true);
    const survivorFacts = await memoryOs.queryBitemporal({ entity: "owner", attribute: "favorite_tea" });
    expect(survivorFacts[0]?.value).toBe("Genmaicha");

    // Flush SQLite close cleanly before scanning raw bytes of her.db
    herStore.close();

    // Run mandatory Canary Residual Audit across EVERY surface (raw bytes + decrypted stores + peers!)
    const audit = await auditErasureCanaryResiduals({
      canaries,
      rawFilesToScan: [
        { surface: "sqlite_her_db", path: join(dataDir, "her.db") },
        { surface: "sqlite_wal", path: join(dataDir, "her.db-wal") },
        { surface: "memory_enc", path: join(dataDir, "memory.enc") },
        { surface: "memory_os_enc", path: join(dataDir, MEMORY_OS_SEALED_FILE) },
        { surface: "interruption_enc", path: join(dataDir, INTERRUPTION_LOG_SEALED_FILE) },
        { surface: "crash_health_enc", path: join(dataDir, CRASH_HEALTH_SEALED_FILE) },
        { surface: "erasure_receipts_enc", path: join(dataDir, ERASURE_RECEIPTS_SEALED_FILE) },
        { surface: "eval_jsonl_log", path: evalLogPath },
      ],
      directoriesToScan: [{ surface: "vcr_cassettes_dir", dir: vcrDir }],
      memoryOs,
      memoryStore,
      interruptionTelemetry: interruptionStore,
      crashHealth: crashStore,
      receiptStore,
      peerEngines: [
        { label: "peerA-local", engine: peerA },
        { label: "peerB-replica", engine: peerB },
      ],
      extraTextSurfaces: [
        { surface: "receipt_json", text: JSON.stringify(cascade.receipt) },
      ],
    });

    expect(audit.leaks).toEqual([]);
    expect(audit.leakedCanaries).toBe(0);
    expect(audit.totalCanaries).toBe(canaries.length);
    expect(audit.passed).toBe(true);
  });

  it("detects CoW filesystems (btrfs, ZFS, APFS) and produces actionable snapshot invalidation commands", async () => {
    const btrfsAudit = await probeCowFilesystemSnapshots("/var/lib/astra", {
      overrideFsType: "btrfs",
      overrideMountPoint: "/var/lib",
      detectedSnapshots: ["/var/lib/.snapshots/42/snapshot", "/var/lib/.snapshots/43/snapshot"],
    });
    expect(btrfsAudit.status).toBe("cow_snapshots_present");
    expect(btrfsAudit.isCowFilesystem).toBe(true);
    expect(btrfsAudit.invalidationCommands).toEqual([
      'sudo btrfs subvolume delete "/var/lib/.snapshots/42/snapshot"',
      'sudo btrfs subvolume delete "/var/lib/.snapshots/43/snapshot"',
    ]);

    const zfsAudit = await probeCowFilesystemSnapshots("/tank/astra", {
      overrideFsType: "zfs",
      overrideMountPoint: "/tank",
      detectedSnapshots: ["tank/astra@daily-2026-12-15"],
    });
    expect(zfsAudit.status).toBe("cow_snapshots_present");
    expect(zfsAudit.invalidationCommands).toEqual(['sudo zfs destroy "tank/astra@daily-2026-12-15"']);

    const apfsAudit = await probeCowFilesystemSnapshots("/Users/test/Library", {
      overrideFsType: "apfs",
      overrideMountPoint: "/",
      detectedSnapshots: ["2026-12-15-120000"],
    });
    expect(apfsAudit.status).toBe("cow_snapshots_present");
    expect(apfsAudit.invalidationCommands).toEqual([
      'tmutil deletelocalsnapshots "2026-12-15-120000"',
    ]);
  });

  it("blocks signature stripping, persists plain receipts, refuses symlink eval logs, scrubs Tier-6 vault by matchTokens, and resists peer clock-skew & tombstone deletion", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-erasure-hardening-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const memoryOs = new MemoryOsStore({ encryptedStore: enc });

    // 1. Tier-6 vault entry matched strictly via matchTokens (without compartmentId!)
    const VAULT_TOKEN = "CANARY_VAULT_SECRET_999";
    await memoryOs.storeCompartmentSecret({
      compartmentId: "active-vault-comp",
      entryId: "vault-token-entry",
      label: "Neutral Label",
      payload: { secret: VAULT_TOKEN },
    });

    // 2. Plain receipt store persistence across reload + signature stripping resistance
    const kpA = generatePeerKeypair("node-a");
    const kpB = generatePeerKeypair("node-b");
    const plainReceiptPath = join(root, "plain-receipts.json");
    const receiptStore1 = new ErasureReceiptStore({ plainFilePath: plainReceiptPath });
    const res = await executeCryptographicErasure({
      matchTokens: [VAULT_TOKEN],
      reason: "Hardening regression test",
      surfaces: {
        memoryOs,
        dataDir,
        receiptStore: receiptStore1,
        signingPrivateKeyPem: kpA.privateKeyPem,
      },
    });
    // Vault entry MUST be gone even without passing compartmentId!
    expect(await memoryOs.readCompartmentSecret("active-vault-comp", "vault-token-entry")).toBeNull();
    // Signature stripping MUST fail closed when publicKeyPem is provided
    expect(verifyErasureCascadeReceipt(res.receipt, kpA.publicKeyPem)).toBe(true);
    expect(
      verifyErasureCascadeReceipt({ ...res.receipt, signatureB64: null }, kpA.publicKeyPem),
    ).toBe(false);
    // Plain receipt store MUST reload persisted receipts & hash chain across restart
    const receiptStore2 = new ErasureReceiptStore({ plainFilePath: plainReceiptPath });
    const reloadedReceipts = await receiptStore2.listReceipts();
    expect(reloadedReceipts.length).toBe(1);
    expect(await receiptStore2.latestReceiptHash()).toBe(res.receipt.receiptHash);

    // 3. Symlink in evalLogPaths MUST be refused fail-closed without touching target
    const targetFile = join(root, "victim.txt");
    const linkFile = join(root, "eval-symlink.jsonl");
    await writeFile(targetFile, `keep ${VAULT_TOKEN}\n`, "utf8");
    await symlink(targetFile, linkFile);
    await expect(
      executeCryptographicErasure({
        matchTokens: [VAULT_TOKEN],
        reason: "Symlink refusal test",
        surfaces: {
          evalLogPaths: [linkFile],
          dataDir,
        },
      }),
    ).rejects.toThrow(/symlink/i);
    expect(await readFile(targetFile, "utf8")).toContain(VAULT_TOKEN);

    // 4. PeerSync clock skew (Peer B 1s behind Peer A) + forged `deleted: true` tombstone suppression
    const sharedSecret = randomBytes(32);
    const baseMs = Date.now();
    const peerA = new PeerStateSyncEngine({
      nodeId: kpA.nodeId,
      privateKeyPem: kpA.privateKeyPem,
      publicKeyPem: kpA.publicKeyPem,
      sharedSecret,
      trustedPeers: { [kpB.nodeId]: kpB.publicKeyPem },
      now: () => baseMs,
    });
    const peerB = new PeerStateSyncEngine({
      nodeId: kpB.nodeId,
      privateKeyPem: kpB.privateKeyPem,
      publicKeyPem: kpB.publicKeyPem,
      sharedSecret,
      trustedPeers: { [kpA.nodeId]: kpA.publicKeyPem },
      now: () => baseMs - 1_000, // 1s behind Peer A!
    });
    peerA.put("secret-key-1", "memory", { text: "SKEWED_CANARY" }, baseMs);
    expect(peerB.importEncryptedEnvelope(peerA.exportEncryptedEnvelope()).ok).toBe(true);
    expect(peerB.get("memory", "secret-key-1", kpA.nodeId)).not.toBeNull();

    // Even with clock 1s behind, Peer B MUST purge its local copy and clamp erasedAtMs >= record.updatedAtMs
    const emitRes = peerB.emitErasureTombstone({ targetKeys: ["secret-key-1"] });
    expect(emitRes.purgedLocalCount).toBe(1);
    expect(peerB.get("memory", "secret-key-1", kpA.nodeId)).toBeNull();
    expect(emitRes.tombstone.erasedAtMs).toBeGreaterThanOrEqual(baseMs);

    // Sync tombstone B -> A; Peer A purges its copy too
    expect(peerA.importEncryptedEnvelope(peerB.exportEncryptedEnvelope()).ok).toBe(true);
    expect(peerA.get("memory", "secret-key-1", kpA.nodeId)).toBeNull();

    // Attempt forged `deleted: true` suppression of the active tombstone on Peer A -> MUST BE REJECTED!
    const forgedDelete = peerA.mergeRecords([
      {
        ...emitRes.record,
        deleted: true,
        value: null,
        updatedAtMs: baseMs + 60_000,
      },
    ]);
    expect(forgedDelete).toBe(0);
    const liveTombstoneRecord = peerA
      .allRecords(true)
      .find((r) => r.key === emitRes.tombstone.tombstoneId);
    expect(liveTombstoneRecord?.deleted).toBe(false);
    expect(peerA.listErasureTombstones().length).toBe(1);
  });
});
