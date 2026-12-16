import { createCipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import {
  ANLIFE_DEFAULT_SCRYPT_PARAMS,
  ANLIFE_ENVELOPE_MAGIC,
  ANLIFE_SCHEMA_VERSION,
  exportAnlifeBundle,
  importAnlifeBundle,
  openAnlifeStoresForDataDir,
  verifyAnlifeBundle,
} from "../src/core/anlifeBundle.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ErasureReceiptStore, executeCryptographicErasure } from "../src/core/erasureCascade.ts";
import { MEMORY_OS_SEALED_FILE, MemoryOsStore } from "../src/core/memoryOs.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function captureStream(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      cb();
    },
  });
  return { stream, text: () => chunks.join("") };
}

describe("Phase v5.1 Portable .anlife (astra.companion.v2) Companion Bundle", () => {
  it("round-trips 6-tier Memory OS + bitemporal graph + persona, fails closed on tamper/gzip-bomb, and excludes erased canaries & credentials", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-anlife-rt-"));
    tempDirs.push(root);
    const srcDataDir = join(root, "src-data");
    const dstDataDir = join(root, "dst-data");
    const outDir = join(root, "exports");
    await mkdir(srcDataDir, { recursive: true });
    await mkdir(dstDataDir, { recursive: true });
    await mkdir(outDir, { recursive: true });

    const srcEnc = new EncryptedStore({ dataDir: srcDataDir, key: randomBytes(32) });
    const srcMemOs = new MemoryOsStore({ encryptedStore: srcEnc });
    const srcReceipts = new ErasureReceiptStore({ encryptedStore: srcEnc });

    // Populate active 6-tier state + bitemporal history + hypergraph + active compartment
    await srcMemOs.upsertCoreFact({
      id: "core-1",
      key: "coding_language",
      value: "TypeScript and Rust",
      pinned: true,
    });
    await srcMemOs.recordEpisodicFact({
      id: "ep-1",
      entity: "owner",
      attribute: "editor",
      value: "VSCode",
      validFrom: "2025-01-01T00:00:00.000Z",
      ingestedAt: "2025-01-01T01:00:00.000Z",
    });
    await srcMemOs.recordEpisodicFact({
      id: "ep-2",
      entity: "owner",
      attribute: "editor",
      value: "Neovim",
      validFrom: "2025-08-01T00:00:00.000Z",
      ingestedAt: "2025-08-01T01:00:00.000Z",
    });
    const noteA = await srcMemOs.addSemanticNote({
      id: "note-a",
      title: "Portable Companion Architecture",
      content: "Uses scrypt + AES-256-GCM + SHA-256 manifest verification.",
      tags: ["anlife", "security"],
    });
    await srcMemOs.addSemanticNote({
      id: "note-b",
      title: "Destination HKDF Re-sealing",
      content: "Re-derives fresh per-compartment HKDF keys on import.",
      tags: ["anlife", "crypto"],
      links: [{ targetId: noteA.id, relation: "protects", weight: 2 }],
    });
    await srcMemOs.recordProceduralSkill({
      id: "skill-1",
      name: "Run Full CI Gate",
      triggerPattern: "verify release",
      steps: ["npm run typecheck", "npm run build"],
      verified: true,
    });
    await srcMemOs.indexResourceArtifact({
      id: "art-1",
      kind: "code",
      uriOrPath: "src/core/anlifeBundle.ts",
      contentForHash: "anlife-v2",
      title: "Anlife Bundle Module",
    });
    await srcMemOs.storeCompartmentSecret({
      compartmentId: "active-work-vault",
      entryId: "work-1",
      label: "Active Work Note",
      payload: { project: "Resonant Horizon", status: "green" },
    });

    // Plant and then ERASE a sensitive compartment + canary before exporting!
    const ERASED_CANARY = "CANARY_ERASED_BEFORE_ANLIFE_9921";
    await srcMemOs.storeCompartmentSecret({
      compartmentId: "shredded-comp",
      entryId: "erased-vault-1",
      label: "Should Never Export",
      payload: { secret: ERASED_CANARY },
    });
    await srcMemOs.recordEpisodicFact({
      id: "ep-erased-1",
      entity: "secret",
      attribute: "token",
      value: ERASED_CANARY,
      compartmentId: "shredded-comp",
    });
    await executeCryptographicErasure({
      targetIds: ["ep-erased-1"],
      compartmentId: "shredded-comp",
      matchTokens: [ERASED_CANARY],
      reason: "Erase before .anlife export",
      surfaces: {
        memoryOs: srcMemOs,
        receiptStore: srcReceipts,
        dataDir: srcDataDir,
      },
    });

    const bundlePath = join(outDir, "companion.anlife");
    const passphrase = "portable-companion-passphrase-v2";

    // Reject raw API key credential leakage inside personaSoul fail-closed
    await expect(
      exportAnlifeBundle({
        outputPath: join(outDir, "bad-cred.anlife"),
        passphrase,
        memoryOs: srcMemOs,
        personaSoul: {
          toneSummary: "leaked sk-live-1234567890abcdefghijklmnop",
        },
        dataDir: srcDataDir,
      }),
    ).rejects.toThrow(/credential/i);

    // Export clean .anlife bundle
    const exported = await exportAnlifeBundle({
      outputPath: bundlePath,
      passphrase,
      memoryOs: srcMemOs,
      receiptStore: srcReceipts,
      personaSoul: {
        characterName: "Astra Navi",
        userAddress: "Captain",
        toneSummary: "Warm, grounded local partner",
        mood: "calm",
        trustTier: "close",
      },
      dataDir: srcDataDir,
    });
    expect(exported.schema).toBe(ANLIFE_SCHEMA_VERSION);
    expect(exported.counts.episodicEvents).toBe(2);
    expect(exported.counts.semanticNotes).toBe(2);
    expect(exported.counts.activeCompartments).toBe(1);
    expect(exported.counts.vaultEntries).toBe(1);
    expect(exported.exclusionsAudit.excludedErasedRecords).toBe(true);
    expect(exported.exclusionsAudit.excludedMachineCredentials).toBe(true);
    expect(exported.exclusionsAudit.excludedUnredactedCrashLogs).toBe(true);

    // Raw archive file MUST NOT contain plaintext or erased canary
    const rawArchive = await readFile(bundlePath, "utf8");
    expect(rawArchive).not.toContain(ERASED_CANARY);
    expect(rawArchive).not.toContain("Resonant Horizon");
    expect(rawArchive).not.toContain("Neovim");

    // Verify passes with right passphrase
    const verified = await verifyAnlifeBundle(bundlePath, passphrase);
    expect(verified.ok).toBe(true);
    expect(verified.manifestSha256).toBe(exported.manifestSha256);
    expect(JSON.stringify(verified.payload)).not.toContain(ERASED_CANARY);

    // Wrong passphrase fails closed
    await expect(verifyAnlifeBundle(bundlePath, "wrong-passphrase-123")).rejects.toThrow();

    // Tampered ciphertext fails closed
    const tamperedPath = join(outDir, "tampered.anlife");
    const envObj = JSON.parse(rawArchive) as Record<string, unknown>;
    const ct = Buffer.from(String(envObj["ciphertextB64"]), "base64");
    ct[0] = (ct[0] ?? 0) ^ 0xff;
    envObj["ciphertextB64"] = ct.toString("base64");
    await writeFile(tamperedPath, JSON.stringify(envObj), "utf8");
    await expect(verifyAnlifeBundle(tamperedPath, passphrase)).rejects.toThrow();

    // Bounded decompression limit blocks oversized/gzip-bomb payload fail-closed
    await expect(
      verifyAnlifeBundle(bundlePath, passphrase, { maxUncompressedBytes: 1024 }),
    ).rejects.toThrow(/decompression|gzip bomb/i);

    // Import into clean destination dataDir with fresh EncryptedStore key
    const dstEnc = new EncryptedStore({ dataDir: dstDataDir, key: randomBytes(32) });
    const dstMemOs = new MemoryOsStore({ encryptedStore: dstEnc });
    let restoredPersonaName = "";
    const imported = await importAnlifeBundle({
      inputPath: bundlePath,
      passphrase,
      targetMemoryOs: dstMemOs,
      onRestorePersonaSoul: (p) => {
        restoredPersonaName = p.characterName;
      },
    });
    expect(imported.ok).toBe(true);
    expect(imported.personaRestored).toBe(true);
    expect(restoredPersonaName).toBe("Astra Navi");
    expect(imported.importedStats.episodicTotalCount).toBe(2);
    expect(imported.importedStats.semanticNoteCount).toBe(2);
    expect(imported.importedStats.activeCompartmentCount).toBe(1);
    expect(imported.importedStats.vaultEntryCount).toBe(1);

    // Verify 100% bitemporal & hypergraph fidelity on clean destination
    const curEditor = await dstMemOs.queryBitemporal({ entity: "owner", attribute: "editor" });
    expect(curEditor[0]?.value).toBe("Neovim");
    const oldEditor = await dstMemOs.queryBitemporal({
      entity: "owner",
      attribute: "editor",
      asOfValid: "2025-03-01T00:00:00.000Z",
    });
    expect(oldEditor[0]?.value).toBe("VSCode");
    const graphHops = await dstMemOs.traverseSemanticGraph(["note-a"], { maxHops: 1 });
    expect(graphHops.map((h) => h.note.id)).toEqual(["note-a", "note-b"]);
    const restoredVault = await dstMemOs.readCompartmentSecret<{ project: string }>(
      "active-work-vault",
      "work-1",
    );
    expect(restoredVault?.project).toBe("Resonant Horizon");

    // Verify 0 resurrected erased canaries
    const dstAuditJson = await dstMemOs.inspectActiveTextForAudit();
    expect(dstAuditJson).not.toContain(ERASED_CANARY);

    // Multi-hop .anlife export (dst -> hop2) MUST preserve erasedCompartmentDigests intact!
    const hop2Path = join(outDir, "companion-hop2.anlife");
    await exportAnlifeBundle({
      outputPath: hop2Path,
      passphrase,
      memoryOs: dstMemOs,
      dataDir: dstDataDir,
    });
    const hop2Verified = await verifyAnlifeBundle(hop2Path, passphrase);
    expect(hop2Verified.payload.erasureAntiResurrection.erasedCompartmentDigests.length).toBeGreaterThanOrEqual(1);
    expect(hop2Verified.payload.erasureAntiResurrection.erasedCompartmentDigests).toEqual(
      verified.payload.erasureAntiResurrection.erasedCompartmentDigests,
    );

    // Reject PEM private key or ANRK1 recovery key inside Tier-6 vault entries fail-closed!
    const pemVaultDir = join(root, "pem-vault-data");
    await mkdir(pemVaultDir, { recursive: true });
    const pemEnc = new EncryptedStore({ dataDir: pemVaultDir, key: randomBytes(32) });
    const pemMemOs = new MemoryOsStore({ encryptedStore: pemEnc });
    await pemMemOs.storeCompartmentSecret({
      compartmentId: "bad-key-comp",
      entryId: "pem-entry-1",
      label: "Private Key Leak",
      payload: { key: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg...\n-----END PRIVATE KEY-----" },
    });
    await expect(
      exportAnlifeBundle({
        outputPath: join(outDir, "pem-vault.anlife"),
        passphrase,
        memoryOs: pemMemOs,
        dataDir: pemVaultDir,
      }),
    ).rejects.toThrow(/private key|credential/i);

    // Reject forged manifest.counts mismatch even when payloadSha256 & AES-GCM tag are freshly re-signed
    const forgedPayload = structuredClone(verified.payload);
    forgedPayload.manifest.counts.episodicEvents = 999;
    const forgedBody = {
      schema: forgedPayload.schema,
      bundleId: forgedPayload.bundleId,
      exportedAt: forgedPayload.exportedAt,
      personaSoul: forgedPayload.personaSoul,
      memoryOs: forgedPayload.memoryOs,
      erasureAntiResurrection: forgedPayload.erasureAntiResurrection,
      exclusionsAudit: forgedPayload.exclusionsAudit,
    };
    const forgedDigest = createHash("sha256").update(JSON.stringify(forgedBody), "utf8").digest("hex");
    forgedPayload.manifest.payloadSha256 = forgedDigest;
    const fCompressed = gzipSync(Buffer.from(JSON.stringify(forgedPayload), "utf8"));
    const fSalt = randomBytes(32);
    const fIv = randomBytes(12);
    const fKey = scryptSync(passphrase, fSalt, 32, ANLIFE_DEFAULT_SCRYPT_PARAMS);
    const fCipher = createCipheriv("aes-256-gcm", fKey, fIv);
    fCipher.setAAD(Buffer.from(`${ANLIFE_ENVELOPE_MAGIC}|${ANLIFE_SCHEMA_VERSION}|${forgedDigest}`, "utf8"));
    const fCt = Buffer.concat([fCipher.update(fCompressed), fCipher.final()]);
    const fTag = fCipher.getAuthTag();
    const forgedBundlePath = join(outDir, "forged-counts.anlife");
    await writeFile(
      forgedBundlePath,
      JSON.stringify({
        magic: ANLIFE_ENVELOPE_MAGIC,
        schema: ANLIFE_SCHEMA_VERSION,
        version: 2,
        alg: "aes-256-gcm",
        kdf: "scrypt",
        kdfParams: { N: ANLIFE_DEFAULT_SCRYPT_PARAMS.N, r: 8, p: 1, keyLength: 32 },
        compression: "gzip",
        saltB64: fSalt.toString("base64"),
        ivB64: fIv.toString("base64"),
        tagB64: fTag.toString("base64"),
        manifestSha256: forgedDigest,
        ciphertextB64: fCt.toString("base64"),
      }),
      "utf8",
    );
    await expect(verifyAnlifeBundle(forgedBundlePath, passphrase)).rejects.toThrow(
      /manifest count mismatch/i,
    );

    // Fail closed when openAnlifeStoresForDataDir receives null EncryptedStore
    expect(() => openAnlifeStoresForDataDir({ dataDir: dstDataDir, encryptedStore: null })).toThrow(
      /EncryptedStore/i,
    );
  });

  it("supports CLI astra life export, verify, and import end-to-end", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-life-cli-"));
    tempDirs.push(root);
    const srcDir = join(root, "src");
    const dstDir = join(root, "dst");
    const bundlePath = join(root, "cli-test.anlife");
    await mkdir(srcDir, { recursive: true });
    await mkdir(dstDir, { recursive: true });

    const cliPass = "cli-test-pass-99";
    const srcEnc = new EncryptedStore({ dataDir: srcDir, passphrase: cliPass });
    const srcMem = new MemoryOsStore({ encryptedStore: srcEnc });
    await srcMem.recordEpisodicFact({
      id: "ep-cli-1",
      entity: "owner",
      attribute: "os",
      value: "Arch Linux",
    });
    expect(existsSync(join(srcDir, MEMORY_OS_SEALED_FILE))).toBe(true);
    expect(existsSync(join(srcDir, "memory-os.json"))).toBe(false);

    const noKeyring = () => ({
      available: false,
      backendName: "none" as const,
      probe: { platform: "linux" as const, safeStorageAvailable: false, hasSecretService: false },
    });

    const out1 = captureStream();
    const err1 = captureStream();
    const code1 = await runCli(
      ["life", "export", bundlePath, "--bundle-passphrase", cliPass, "--data-dir", srcDir, "--json"],
      { stdout: out1.stream, stderr: err1.stream, osKeyring: noKeyring },
    );
    expect(code1, err1.text()).toBe(0);
    const expJson = JSON.parse(out1.text()) as { schema: string; counts: { episodicEvents: number } };
    expect(expJson.schema).toBe(ANLIFE_SCHEMA_VERSION);
    expect(expJson.counts.episodicEvents).toBe(1);

    const out2 = captureStream();
    const err2 = captureStream();
    const code2 = await runCli(
      ["life", "verify", bundlePath, "--bundle-passphrase", cliPass, "--json"],
      { stdout: out2.stream, stderr: err2.stream, osKeyring: noKeyring },
    );
    expect(code2, err2.text()).toBe(0);
    expect((JSON.parse(out2.text()) as { ok: boolean }).ok).toBe(true);

    const out3 = captureStream();
    const err3 = captureStream();
    const code3 = await runCli(
      ["life", "import", bundlePath, "--bundle-passphrase", cliPass, "--data-dir", dstDir, "--json"],
      { stdout: out3.stream, stderr: err3.stream, osKeyring: noKeyring },
    );
    expect(code3, err3.text()).toBe(0);
    const impJson = JSON.parse(out3.text()) as { ok: boolean; importedStats: { episodicTotalCount: number } };
    expect(impJson.ok).toBe(true);
    expect(impJson.importedStats.episodicTotalCount).toBe(1);

    // Zero-plaintext dataDir invariant: CLI import MUST seal memory-os.enc and NEVER write plaintext memory-os.json!
    expect(existsSync(join(dstDir, MEMORY_OS_SEALED_FILE))).toBe(true);
    expect(existsSync(join(dstDir, "memory-os.json"))).toBe(false);
  });
});
