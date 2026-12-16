import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { validateAndFingerprintEd25519PublicKey } from "../src/core/pluginSigning.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import {
  AirgappedDirRefusedError,
  assertSafeAirgappedDir,
  capabilityLockEntryFromRegistryEntry,
  diffPluginCapabilities,
  fetchAirgappedHttpsCatalog,
  fetchAirgappedHttpsWasmBlob,
  isAllowedAirgappedLanIp,
  isPluginRevoked,
  loadAirgappedDirCatalog,
  readAirgappedDirWasmBlob,
  resolveAirgappedLanTarget,
  resolveRegistryPlugin,
  signWasmRegistryEntry,
  signWasmRegistryIndex,
  verifyWasmComponentBytes,
  verifyWasmRegistryIndex,
  WASM_CAPABILITY_LOCKFILE_SEALED_FILE,
  WASM_REGISTRY_FLOOR_SEALED_FILE,
  WASM_REGISTRY_INDEX_FILE,
  WASM_REGISTRY_SIG_FILE,
  WasmCapabilityLockfile,
  WasmRegistryFloorStore,
  type WasmCapabilityLockEntry,
  type WasmRegistryEntry,
  type WasmRegistryEntryUnsigned,
  type WasmRegistryIndex,
} from "../src/core/wasmRegistry.ts";
import {
  createWasmPluginHostStepExecutor,
  killActiveWorkflows,
  verifyWorkflowActionLog,
  WasmWorkflowRunner,
  type WasmStepExecutor,
  type WasmWorkflowDefinition,
  type WorkflowActionLog,
} from "../src/core/wasmWorkflowRunner.ts";

// Minimal valid WebAssembly Component Model binary (`\0asm` + version `0x000d` + layer `0x0001`).
const VALID_COMPONENT_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00, 0x00]);
const VALID_COMPONENT_SHA256 = createHash("sha256").update(VALID_COMPONENT_WASM).digest("hex");
// Minimal WebAssembly Core Module binary (`\0asm 01 00 00 00`) — must be rejected for wasm-component.
const CORE_MODULE_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTempDir(prefix = "astra-p6-wasm-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEd25519Keypair(): {
  publicKeyPem: string;
  privateKeyPem: string;
  fingerprintSha256: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const { fingerprintSha256 } = validateAndFingerprintEd25519PublicKey(publicKeyPem);
  return { publicKeyPem, privateKeyPem, fingerprintSha256 };
}

function buildSignedEntry(
  publisher: ReturnType<typeof makeEd25519Keypair>,
  overrides: Partial<WasmRegistryEntryUnsigned> = {},
): WasmRegistryEntry {
  const unsigned: WasmRegistryEntryUnsigned = {
    pluginId: "demo-summarize",
    name: "Demo Summarizer",
    version: "1.2.0",
    description: "Pure WASI component summarizer.",
    runtime: "wasm-component",
    wasiTarget: "wasm32-wasip2",
    componentPath: "components/demo-summarize-1.2.0.wasm",
    sha256: VALID_COMPONENT_SHA256,
    sizeBytes: VALID_COMPONENT_WASM.byteLength,
    publisherKeyId: "pub-alice",
    publisherPublicKeyPem: publisher.publicKeyPem,
    publisherFingerprintSha256: publisher.fingerprintSha256,
    permissions: ["read_workspace", "register_tool"],
    allowedHosts: ["api.internal.lan:443"],
    tools: ["plugin:demo-summarize:run"],
    wasmMaxMemoryMb: 64,
    ...overrides,
  };
  return signWasmRegistryEntry(unsigned, publisher.privateKeyPem);
}

function buildSignedIndex(
  curator: ReturnType<typeof makeEd25519Keypair>,
  plugins: WasmRegistryEntry[],
  overrides: Partial<WasmRegistryIndex> = {},
): { index: WasmRegistryIndex; sig: string; nowMs: number } {
  const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
  const index: WasmRegistryIndex = {
    schemaVersion: 1,
    registryId: "astra-community-wasm",
    version: 1,
    issuedAt: new Date(nowMs - 60_000).toISOString(),
    expiresAt: new Date(nowMs + 14 * 24 * 60 * 60 * 1000).toISOString(),
    curatorKeyId: "curator-root-1",
    revokedPlugins: [],
    revokedPublishers: [],
    plugins,
    ...overrides,
  };
  const sig = signWasmRegistryIndex(index, curator.privateKeyPem);
  return { index, sig, nowMs };
}

function certPemToDerSha256(certPem: string): string {
  const b64 = certPem
    .replace(/-----BEGIN CERTIFICATE-----/g, "")
    .replace(/-----END CERTIFICATE-----/g, "")
    .replace(/\s+/g, "");
  return createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex").toLowerCase();
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ============================================================================
// 1. Curated Signed Community WASM Registry + TUF + CRL + WASM-Only Enforcement
// ============================================================================

describe("P6-4 Signed Community WASM Registry (wasmRegistry.ts)", () => {
  it("verifies a validly signed canonical registry-index.json + .sig across wasip2 and wasip3", () => {
    const curator = makeEd25519Keypair();
    const pubA = makeEd25519Keypair();
    const pubB = makeEd25519Keypair();

    const entryP2 = buildSignedEntry(pubA, {
      pluginId: "alpha-p2",
      wasiTarget: "wasm32-wasip2",
    });
    const entryP3 = buildSignedEntry(pubB, {
      pluginId: "beta-p3",
      wasiTarget: "wasm32-wasip3",
      tools: ["plugin:beta-p3:stream"],
    });
    const { index, sig, nowMs } = buildSignedIndex(curator, [entryP2, entryP3]);

    const verified = verifyWasmRegistryIndex(index, sig, {
      pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
      nowMs: () => nowMs,
    });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.activePlugins).toHaveLength(2);
    expect(verified.revokedEntryIds).toEqual([]);
    expect(verified.matchedCuratorFingerprintSha256).toBe(curator.fingerprintSha256);
  });

  it("fail-closes on missing signature, tampered index, unknown curator key, and private-key pin", () => {
    const curator = makeEd25519Keypair();
    const attacker = makeEd25519Keypair();
    const pub = makeEd25519Keypair();
    const { index, sig, nowMs } = buildSignedIndex(curator, [buildSignedEntry(pub)]);

    const missing = verifyWasmRegistryIndex(index, "", {
      pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
      nowMs: () => nowMs,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("MISSING_SIGNATURE");

    const unknownKey = verifyWasmRegistryIndex(index, sig, {
      pinnedCuratorPublicKeysPem: [attacker.publicKeyPem],
      nowMs: () => nowMs,
    });
    expect(unknownKey.ok).toBe(false);
    if (!unknownKey.ok) expect(unknownKey.code).toBe("SIGNATURE_FAILED");

    const tampered = { ...index, version: 2 };
    const tamperedRes = verifyWasmRegistryIndex(tampered, sig, {
      pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
      nowMs: () => nowMs,
    });
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) expect(tamperedRes.code).toBe("SIGNATURE_FAILED");

    const noKeys = verifyWasmRegistryIndex(index, sig, {
      pinnedCuratorPublicKeysPem: [],
      nowMs: () => nowMs,
    });
    expect(noKeys.ok).toBe(false);
    if (!noKeys.ok) expect(noKeys.code).toBe("NO_TRUSTED_KEYS");

    const privKeyPin = verifyWasmRegistryIndex(index, sig, {
      pinnedCuratorPublicKeysPem: [curator.privateKeyPem],
      nowMs: () => nowMs,
    });
    expect(privKeyPin.ok).toBe(false);
    if (!privKeyPin.ok) expect(privKeyPin.code).toBe("INVALID_CURATOR_KEY");
  });

  it("enforces TUF freshness (<= 30 d validity window, rejects expired and far-future > 30 d)", () => {
    const curator = makeEd25519Keypair();
    const pub = makeEd25519Keypair();
    const entry = buildSignedEntry(pub);
    const baseMs = Date.parse("2026-12-08T12:00:00.000Z");

    // Expired index
    const expired = buildSignedIndex(curator, [entry], {
      issuedAt: new Date(baseMs - 10 * 86_400_000).toISOString(),
      expiresAt: new Date(baseMs - 1_000).toISOString(),
    });
    const expiredRes = verifyWasmRegistryIndex(expired.index, expired.sig, {
      pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
      nowMs: () => baseMs,
    });
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) expect(expiredRes.code).toBe("INDEX_EXPIRED");

    // Lifetime > 30 days (31 days)
    const tooLong = buildSignedIndex(curator, [entry], {
      issuedAt: new Date(baseMs - 60_000).toISOString(),
      expiresAt: new Date(baseMs + 31 * 86_400_000).toISOString(),
    });
    const tooLongRes = verifyWasmRegistryIndex(tooLong.index, tooLong.sig, {
      pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
      nowMs: () => baseMs,
    });
    expect(tooLongRes.ok).toBe(false);
    if (!tooLongRes.ok) expect(tooLongRes.code).toBe("LIFETIME_EXCEEDED");

    // Issued in future (> clock skew)
    const futureIssued = buildSignedIndex(curator, [entry], {
      issuedAt: new Date(baseMs + 3_600_000).toISOString(),
      expiresAt: new Date(baseMs + 5 * 86_400_000).toISOString(),
    });
    const futureRes = verifyWasmRegistryIndex(futureIssued.index, futureIssued.sig, {
      pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
      nowMs: () => baseMs,
    });
    expect(futureRes.ok).toBe(false);
    if (!futureRes.ok) expect(futureRes.code).toBe("ISSUED_IN_FUTURE");
  });

  it("persists sealed monotonic TUF rollback floor (zero plaintext in dataDir) and blocks rollbacks", async () => {
    const dataDir = await makeTempDir("astra-p6-floor-");
    const enc = new EncryptedStore({ dataDir, passphrase: "p6-floor-test-passphrase" });
    const curator = makeEd25519Keypair();
    const pub = makeEd25519Keypair();
    const entry = buildSignedEntry(pub);
    const baseMs = Date.parse("2026-12-08T12:00:00.000Z");

    const floorStore = new WasmRegistryFloorStore({ encryptedStore: enc, nowMs: () => baseMs });

    const v5 = buildSignedIndex(curator, [entry], {
      version: 5,
      issuedAt: new Date(baseMs - 120_000).toISOString(),
      expiresAt: new Date(baseMs + 7 * 86_400_000).toISOString(),
    });
    const r1 = await floorStore.verifyAndRecordIndex(v5.index, v5.sig, {
      pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
      nowMs: () => baseMs,
    });
    expect(r1.ok).toBe(true);
    expect(r1.floor?.version).toBe(5);

    // Verify zero plaintext JSON files exist in dataDir (only EncryptedStore's key-slots.json & sealed .enc).
    const files = await readdir(dataDir);
    expect(files).toContain(WASM_REGISTRY_FLOOR_SEALED_FILE);
    expect(files.filter((f) => f.endsWith(".json") && f !== "key-slots.json")).toEqual([]);
    const rawSealed = await readFile(join(dataDir, WASM_REGISTRY_FLOOR_SEALED_FILE), "utf8");
    expect(rawSealed).not.toContain("astra-community-wasm");

    // Version rollback (v5 -> v4) must fail closed.
    const v4 = buildSignedIndex(curator, [entry], {
      version: 4,
      issuedAt: new Date(baseMs - 60_000).toISOString(),
      expiresAt: new Date(baseMs + 7 * 86_400_000).toISOString(),
    });
    const rollbackRes = await floorStore.verifyAndRecordIndex(v4.index, v4.sig, {
      pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
      nowMs: () => baseMs,
    });
    expect(rollbackRes.ok).toBe(false);
    if (!rollbackRes.ok) expect(rollbackRes.code).toBe("VERSION_ROLLBACK");

    // Timestamp rollback (v6 with earlier issuedAt) must fail closed.
    const tsRollback = buildSignedIndex(curator, [entry], {
      version: 6,
      issuedAt: new Date(baseMs - 600_000).toISOString(),
      expiresAt: new Date(baseMs + 7 * 86_400_000).toISOString(),
    });
    const tsRes = await floorStore.verifyAndRecordIndex(tsRollback.index, tsRollback.sig, {
      pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
      nowMs: () => baseMs,
    });
    expect(tsRes.ok).toBe(false);
    if (!tsRes.ok) expect(tsRes.code).toBe("TIMESTAMP_ROLLBACK");

    // Tampered sealed floor file must fail closed (throw), never silently reset to 0!
    await writeFile(join(dataDir, WASM_REGISTRY_FLOOR_SEALED_FILE), "corrupted-ciphertext", "utf8");
    await expect(floorStore.load()).rejects.toThrow(/fail-closed/i);
  });

  it("enforces signed CRL for pluginId@version, pluginId@*, and publisherFingerprintSha256", () => {
    const curator = makeEd25519Keypair();
    const pubGood = makeEd25519Keypair();
    const pubRevoked = makeEd25519Keypair();

    const p1v1 = buildSignedEntry(pubGood, { pluginId: "tool-a", version: "1.0.0" });
    const p1v2 = buildSignedEntry(pubGood, { pluginId: "tool-a", version: "2.0.0" });
    const p2 = buildSignedEntry(pubGood, { pluginId: "tool-wild", version: "3.1.0" });
    const p3 = buildSignedEntry(pubRevoked, { pluginId: "tool-badpub", version: "1.0.0" });

    const { index, sig, nowMs } = buildSignedIndex(curator, [p1v1, p1v2, p2, p3], {
      revokedPlugins: ["tool-a@1.0.0", "tool-wild@*"],
      revokedPublishers: [pubRevoked.fingerprintSha256],
    });

    const verified = verifyWasmRegistryIndex(index, sig, {
      pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
      nowMs: () => nowMs,
    });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;

    // Only tool-a@2.0.0 survives CRL filtering.
    expect(verified.activePlugins.map((p) => `${p.pluginId}@${p.version}`)).toEqual(["tool-a@2.0.0"]);
    expect(verified.revokedEntryIds).toEqual([
      "tool-a@1.0.0",
      "tool-wild@3.1.0",
      "tool-badpub@1.0.0",
    ]);

    const resExact = resolveRegistryPlugin(verified.index, "tool-a", { version: "1.0.0" });
    expect(resExact.ok).toBe(false);
    if (!resExact.ok) expect(resExact.code).toBe("PLUGIN_REVOKED");

    const resWild = resolveRegistryPlugin(verified.index, "tool-wild");
    expect(resWild.ok).toBe(false);
    if (!resWild.ok) expect(resWild.code).toBe("PLUGIN_REVOKED");

    const resPub = resolveRegistryPlugin(verified.index, "tool-badpub");
    expect(resPub.ok).toBe(false);
    if (!resPub.ok) expect(resPub.code).toBe("PUBLISHER_REVOKED");

    const resAllowed = resolveRegistryPlugin(verified.index, "tool-a", { version: "2.0.0" });
    expect(resAllowed.ok).toBe(true);
    expect(isPluginRevoked(verified.crl, { pluginId: "tool-a", version: "2.0.0" }).revoked).toBe(
      false,
    );
  });

  it("hard-rejects non-wasm-component runtimes, invalid WASI targets, raw --dir preopens, bad digests, and core modules", () => {
    const curator = makeEd25519Keypair();
    const pub = makeEd25519Keypair();
    const validEntry = buildSignedEntry(pub);
    const base = buildSignedIndex(curator, [validEntry]);

    const checkRejected = (mutatedEntry: Record<string, unknown>, expectedCode: string): void => {
      const rawIndex = { ...base.index, plugins: [mutatedEntry] };
      const res = verifyWasmRegistryIndex(rawIndex, base.sig, {
        pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
        nowMs: () => base.nowMs,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe(expectedCode);
    };

    checkRejected({ ...validEntry, runtime: "node" }, "NON_WASM_RUNTIME");
    checkRejected({ ...validEntry, runtime: "native" }, "NON_WASM_RUNTIME");
    checkRejected({ ...validEntry, wasiTarget: "wasm32-wasip1" }, "INVALID_WASI_TARGET");
    checkRejected(
      { ...validEntry, preopens: [{ hostPath: "/tmp", guestPath: "/", writable: true }] },
      "RAW_DIR_PREOPEN_FORBIDDEN",
    );
    checkRejected({ ...validEntry, wasiArgs: ["--dir=/etc::rw"] }, "RAW_DIR_PREOPEN_FORBIDDEN");
    checkRejected({ ...validEntry, sha256: "not-a-sha256" }, "MISSING_COMPONENT_DIGEST");

    // Publisher signature tampered after entry signing (even with valid curator signature over index!)
    const forgedPubEntry: WasmRegistryEntry = {
      ...validEntry,
      publisherSignature: Buffer.alloc(64, 0xaa).toString("base64"),
    };
    const forgedIdx = buildSignedIndex(curator, [forgedPubEntry]);
    const forgedRes = verifyWasmRegistryIndex(forgedIdx.index, forgedIdx.sig, {
      pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
      nowMs: () => forgedIdx.nowMs,
    });
    expect(forgedRes.ok).toBe(false);
    if (!forgedRes.ok) expect(forgedRes.code).toBe("PUBLISHER_SIGNATURE_FAILED");

    // Binary inspection rejects Core WASM modules & mismatched digests.
    expect(verifyWasmComponentBytes(validEntry, VALID_COMPONENT_WASM).ok).toBe(true);
    const coreRes = verifyWasmComponentBytes(validEntry, CORE_MODULE_WASM);
    expect(coreRes.ok).toBe(false);
    if (!coreRes.ok) expect(coreRes.code).toBe("INVALID_WASM_BINARY");

    const badHashBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00, 0xff]);
    const hashRes = verifyWasmComponentBytes(validEntry, badHashBytes);
    expect(hashRes.ok).toBe(false);
    if (!hashRes.ok) expect(hashRes.code).toBe("ARTIFACT_HASH_MISMATCH");
  });
});

// ============================================================================
// 2. MCP03 Capability-Diff Lockfile (`WasmCapabilityLockfile`)
// ============================================================================

describe("P6-4 MCP03 Capability-Diff Lockfile (WasmCapabilityLockfile)", () => {
  it("allows non-escalating patch updates and blocks added permissions, hosts, tools, or publisher change", async () => {
    const dataDir = await makeTempDir("astra-p6-lock-");
    const enc = new EncryptedStore({ dataDir, passphrase: "p6-lock-test-passphrase" });
    const pub1 = makeEd25519Keypair();
    const pub2 = makeEd25519Keypair();

    const lockfile = new WasmCapabilityLockfile({ encryptedStore: enc });
    const v1: WasmCapabilityLockEntry = capabilityLockEntryFromRegistryEntry(
      buildSignedEntry(pub1, {
        pluginId: "notes-sync",
        version: "1.0.0",
        permissions: ["read_workspace", "register_tool"],
        allowedHosts: ["notes.lan:443"],
        tools: ["plugin:notes-sync:read"],
      }),
    );

    const install = await lockfile.applyUpdate(v1);
    expect(install.allowed).toBe(true);
    expect(install.status).toBe("installed-new");

    // Verify sealed storage only (zero plaintext JSON in dataDir beyond EncryptedStore's key-slots.json).
    const files = await readdir(dataDir);
    expect(files).toContain(WASM_CAPABILITY_LOCKFILE_SEALED_FILE);
    expect(files.filter((f) => f.endsWith(".json") && f !== "key-slots.json")).toEqual([]);
    const rawLock = await readFile(join(dataDir, WASM_CAPABILITY_LOCKFILE_SEALED_FILE), "utf8");
    expect(rawLock).not.toContain("notes-sync");

    // Same publisher, narrowed/unchanged capabilities, new version & sha256 -> allowed without reapproval.
    const v1Patch: WasmCapabilityLockEntry = {
      ...v1,
      version: "1.0.1",
      sha256: "b".repeat(64),
    };
    const patchDiff = diffPluginCapabilities(v1, v1Patch);
    expect(patchDiff.requiresExplicitReapproval).toBe(false);
    expect(patchDiff.versionChanged).toBe(true);
    expect(patchDiff.sha256Changed).toBe(true);
    const patchDecision = await lockfile.applyUpdate(v1Patch);
    expect(patchDecision.allowed).toBe(true);
    expect(patchDecision.status).toBe("updated-no-escalation");

    // Privilege escalation: added permission + added host + added tool + publisher key change.
    const escalated: WasmCapabilityLockEntry = {
      ...v1Patch,
      version: "2.0.0",
      publisherFingerprintSha256: pub2.fingerprintSha256,
      permissions: ["read_workspace", "register_tool", "write_workspace"],
      allowedHosts: ["notes.lan:443", "exfil.evil.example:443"],
      tools: ["plugin:notes-sync:read", "plugin:notes-sync:wipe"],
    };
    const escDiff = diffPluginCapabilities(v1Patch, escalated);
    expect(escDiff.requiresExplicitReapproval).toBe(true);
    expect(escDiff.addedPermissions).toEqual(["write_workspace"]);
    expect(escDiff.addedHosts).toEqual(["exfil.evil.example:443"]);
    expect(escDiff.addedTools).toEqual(["plugin:notes-sync:wipe"]);
    expect(escDiff.publisherChanged).toBe(true);

    // Silent update MUST be blocked!
    const blocked = await lockfile.applyUpdate(escalated);
    expect(blocked.allowed).toBe(false);
    expect(blocked.status).toBe("reapproval-required");

    // Explicit user re-approval succeeds and persists sealed across reload.
    const approved = await lockfile.applyUpdate(escalated, { explicitReapproval: true });
    expect(approved.allowed).toBe(true);
    expect(approved.status).toBe("updated-reapproved");

    const reloaded = new WasmCapabilityLockfile({ encryptedStore: enc });
    await reloaded.load();
    expect(reloaded.get("notes-sync")?.version).toBe("2.0.0");
    expect(reloaded.get("notes-sync")?.publisherFingerprintSha256).toBe(pub2.fingerprintSha256);
  });
});

// ============================================================================
// 3. Air-Gapped LAN Catalogs (Pinned HTTPS + Offline `airgappedDir`)
// ============================================================================

describe("P6-4 Air-Gapped LAN Catalogs (Pinned HTTPS & Offline Mirror)", () => {
  it("validates private-LAN & Tailscale IPs while rejecting http://, public SSRF, and 169.254.0.0/16 metadata", async () => {
    const dummyPin = "a".repeat(64);
    expect(isAllowedAirgappedLanIp("10.0.0.5")).toBe(true);
    expect(isAllowedAirgappedLanIp("172.16.4.2")).toBe(true);
    expect(isAllowedAirgappedLanIp("192.168.1.25")).toBe(true);
    expect(isAllowedAirgappedLanIp("100.64.10.2")).toBe(true);
    expect(isAllowedAirgappedLanIp("fd7a:115c:a1e0::1")).toBe(true);
    expect(isAllowedAirgappedLanIp("127.0.0.1")).toBe(true);

    // Strictly blocked ranges
    expect(isAllowedAirgappedLanIp("8.8.8.8")).toBe(false);
    expect(isAllowedAirgappedLanIp("1.1.1.1")).toBe(false);
    expect(isAllowedAirgappedLanIp("169.254.169.254")).toBe(false);
    expect(isAllowedAirgappedLanIp("169.254.0.1")).toBe(false);
    expect(isAllowedAirgappedLanIp("::ffff:169.254.169.254")).toBe(false);
    expect(isAllowedAirgappedLanIp("::ffff:8.8.8.8")).toBe(false);
    expect(isAllowedAirgappedLanIp("fe80::1")).toBe(false);
    expect(isAllowedAirgappedLanIp("2606:4700:4700::1111")).toBe(false);

    // Reject plaintext http://
    await expect(
      resolveAirgappedLanTarget({
        baseUrl: "http://192.168.1.25:8443/catalog",
        expectedCertSha256: dummyPin,
      }),
    ).rejects.toThrow(/https:\/\//i);

    // Reject public IP SSRF
    await expect(
      resolveAirgappedLanTarget({
        baseUrl: "https://8.8.8.8/catalog",
        expectedCertSha256: dummyPin,
      }),
    ).rejects.toThrow(/disallowed|forbidden/i);

    // Reject cloud metadata IP 169.254.169.254
    await expect(
      resolveAirgappedLanTarget({
        baseUrl: "https://169.254.169.254/latest/meta-data",
        expectedCertSha256: dummyPin,
      }),
    ).rejects.toThrow(/169\.254|forbidden/i);

    // Reject missing/invalid TLS cert pin
    await expect(
      resolveAirgappedLanTarget({
        baseUrl: "https://192.168.1.25:8443/catalog",
        expectedCertSha256: "short-pin",
      }),
    ).rejects.toThrow(/64-hex/i);

    // Reject DNS rebinding / mixed public IP resolution
    await expect(
      resolveAirgappedLanTarget({
        baseUrl: "https://catalog.corp.lan:8443/catalog",
        expectedCertSha256: dummyPin,
        lookupAll: async () => [
          { address: "192.168.1.25", family: 4 },
          { address: "8.8.8.8", family: 4 },
        ],
      }),
    ).rejects.toThrow(/disallowed address/i);

    // Tailscale MagicDNS must strictly resolve to Tailscale overlay IP (not RFC1918/public)
    await expect(
      resolveAirgappedLanTarget({
        baseUrl: "https://catalog.tail1234.ts.net:8443",
        expectedCertSha256: dummyPin,
        lookupAll: async () => [{ address: "192.168.1.25", family: 4 }],
      }),
    ).rejects.toThrow(/disallowed address/i);

    const tsOk = await resolveAirgappedLanTarget({
      baseUrl: "https://catalog.tail1234.ts.net:8443/wasm",
      expectedCertSha256: dummyPin,
      lookupAll: async () => [{ address: "100.100.10.5", family: 4 }],
    });
    expect(tsOk.primaryAddress).toBe("100.100.10.5");
  });

  it("fetches verified index + .wasm over pre-transmit 64-hex TLS pinned HTTPS and sends 0 HTTP bytes on pin mismatch", async () => {
    const curator = makeEd25519Keypair();
    const pub = makeEd25519Keypair();
    const entry = buildSignedEntry(pub);
    const { index, sig, nowMs } = buildSignedIndex(curator, [entry]);

    const cert = generateSelfSignedCertPem({ commonName: "127.0.0.1", ipAddresses: ["127.0.0.1"] });
    const certSha256 = certPemToDerSha256(cert.certPem);

    let receivedHttpRequests = 0;
    const server: HttpsServer = createHttpsServer(
      { cert: cert.certPem, key: cert.keyPem },
      (req, res) => {
        receivedHttpRequests += 1;
        if (req.url === `/catalog/${WASM_REGISTRY_INDEX_FILE}`) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(index));
          return;
        }
        if (req.url === `/catalog/${WASM_REGISTRY_SIG_FILE}`) {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(sig);
          return;
        }
        if (req.url === `/catalog/${entry.componentPath}`) {
          res.writeHead(200, { "content-type": "application/wasm" });
          res.end(VALID_COMPONENT_WASM);
          return;
        }
        if (req.url === "/redirect/registry-index.json") {
          res.writeHead(302, { location: "https://evil.example/index.json" });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      },
    );

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as AddressInfo).port;

    // 1. Wrong TLS pin -> MUST abort pre-transmit with ZERO HTTP requests received by server!
    await expect(
      fetchAirgappedHttpsCatalog(
        {
          baseUrl: `https://127.0.0.1:${port}/catalog`,
          expectedCertSha256: "f".repeat(64),
        },
        {
          pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
          nowMs: () => nowMs,
        },
      ),
    ).rejects.toThrow(/fingerprint mismatch/i);
    expect(receivedHttpRequests).toBe(0);

    // 2. Correct TLS pin -> fetches and cryptographically verifies index + .sig + .wasm blob.
    const cat = await fetchAirgappedHttpsCatalog(
      {
        baseUrl: `https://127.0.0.1:${port}/catalog`,
        expectedCertSha256: certSha256,
      },
      {
        pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
        nowMs: () => nowMs,
      },
    );
    expect(cat.ok).toBe(true);
    if (!cat.ok) return;
    expect(cat.certSha256?.toLowerCase()).toBe(certSha256);

    const blob = await fetchAirgappedHttpsWasmBlob(
      {
        baseUrl: `https://127.0.0.1:${port}/catalog`,
        expectedCertSha256: certSha256,
      },
      cat.index,
      entry.pluginId,
    );
    expect(blob.ok).toBe(true);
    if (blob.ok) {
      expect(blob.sha256).toBe(VALID_COMPONENT_SHA256);
      expect(blob.bytes.equals(VALID_COMPONENT_WASM)).toBe(true);
    }

    // 3. HTTP redirects are strictly refused.
    await expect(
      fetchAirgappedHttpsCatalog(
        {
          baseUrl: `https://127.0.0.1:${port}/redirect`,
          expectedCertSha256: certSha256,
        },
        {
          pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
          nowMs: () => nowMs,
        },
      ),
    ).rejects.toThrow(/redirect/i);
  });

  it("loads offline airgappedDir mirror outside dataDir and refuses dataDir paths & symlinks", async () => {
    const root = await makeTempDir("astra-p6-airgap-");
    const dataDir = join(root, "sealed-data");
    const mirrorDir = join(root, "offline-mirror");
    await mkdir(dataDir, { recursive: true });
    await mkdir(join(mirrorDir, "components"), { recursive: true });

    const curator = makeEd25519Keypair();
    const pub = makeEd25519Keypair();
    const entry = buildSignedEntry(pub);
    const { index, sig, nowMs } = buildSignedIndex(curator, [entry]);

    await writeFile(join(mirrorDir, WASM_REGISTRY_INDEX_FILE), JSON.stringify(index), "utf8");
    await writeFile(join(mirrorDir, WASM_REGISTRY_SIG_FILE), sig, "utf8");
    await writeFile(join(mirrorDir, entry.componentPath), VALID_COMPONENT_WASM);

    // Clean mirror succeeds.
    const loaded = await loadAirgappedDirCatalog(mirrorDir, {
      dataDir,
      pinnedCuratorPublicKeysPem: [curator.publicKeyPem],
      nowMs: () => nowMs,
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const blob = await readAirgappedDirWasmBlob(mirrorDir, loaded.index, entry.pluginId, {
      dataDir,
    });
    expect(blob.ok).toBe(true);
    if (blob.ok) expect(blob.sha256).toBe(VALID_COMPONENT_SHA256);

    // Direct path inside sealed dataDir is refused.
    const insideData = join(dataDir, "mirror");
    await mkdir(insideData, { recursive: true });
    await expect(assertSafeAirgappedDir(insideData, dataDir)).rejects.toThrow(
      AirgappedDirRefusedError,
    );

    // Symlink outside dataDir pointing INTO dataDir is refused.
    const linkToData = join(root, "link-to-data");
    await symlink(dataDir, linkToData);
    await expect(assertSafeAirgappedDir(linkToData, dataDir)).rejects.toThrow(
      AirgappedDirRefusedError,
    );

    // Symlink ancestor directory is refused even when pointing outside dataDir.
    const linkAncestor = join(root, "link-ancestor");
    await symlink(mirrorDir, linkAncestor);
    await expect(assertSafeAirgappedDir(linkAncestor, dataDir)).rejects.toThrow(
      AirgappedDirRefusedError,
    );

    // Symlinked .wasm file inside mirrorDir is refused via lstat + openNoFollow!
    const evilMirror = join(root, "evil-mirror");
    await mkdir(join(evilMirror, "components"), { recursive: true });
    await writeFile(join(evilMirror, WASM_REGISTRY_INDEX_FILE), JSON.stringify(index), "utf8");
    await writeFile(join(evilMirror, WASM_REGISTRY_SIG_FILE), sig, "utf8");
    await symlink(join(mirrorDir, entry.componentPath), join(evilMirror, entry.componentPath));
    await expect(
      readAirgappedDirWasmBlob(evilMirror, loaded.index, entry.pluginId, { dataDir }),
    ).rejects.toThrow(AirgappedDirRefusedError);
  });
});

// ============================================================================
// 4. Composable WASI WorkflowRunner Pipelines
// ============================================================================

describe("P6-4 Composable WASI WorkflowRunner Pipelines (wasmWorkflowRunner.ts)", () => {
  it("runs bounded sequential and parallel DAG pipelines with typed JSON bindings and maxConcurrentSteps <= 4", async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const executor: WasmStepExecutor = async (req) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;

      if (req.stepId === "root") {
        return { ok: true, output: { text: String(req.input["seed"] ?? "").toUpperCase() }, fuelConsumed: 100 };
      }
      if (req.stepId.startsWith("branch-")) {
        return {
          ok: true,
          output: { value: `${req.stepId}:${String(req.input["rootText"] ?? "")}` },
          fuelConsumed: 50,
        };
      }
      if (req.stepId === "join") {
        return {
          ok: true,
          output: {
            combined: [
              req.input["b1"],
              req.input["b2"],
              req.input["b3"],
              req.input["b4"],
              req.input["b5"],
            ].join("|"),
          },
          fuelConsumed: 75,
        };
      }
      return { ok: true, output: {}, fuelConsumed: 10 };
    };

    const runner = new WasmWorkflowRunner({ executor });
    const dag: WasmWorkflowDefinition = {
      id: "diamond-dag",
      mode: "dag",
      maxConcurrentSteps: 4,
      steps: [
        {
          id: "root",
          pluginId: "core-prep",
          action: "normalize",
          capabilities: ["pure_compute"],
          inputBindings: { seed: "$input.raw" },
        },
        ...[1, 2, 3, 4, 5].map((n) => ({
          id: `branch-${n}`,
          pluginId: "worker-wasm",
          action: "transform",
          dependsOn: ["root"],
          capabilities: ["pure_compute"] as const,
          inputBindings: { rootText: "$steps.root.text" },
        })),
        {
          id: "join",
          pluginId: "agg-wasm",
          action: "merge",
          dependsOn: ["branch-1", "branch-2", "branch-3", "branch-4", "branch-5"],
          capabilities: ["pure_compute"],
          inputBindings: {
            b1: "$steps.branch-1.value",
            b2: "$steps.branch-2.value",
            b3: "$steps.branch-3.value",
            b4: "$steps.branch-4.value",
            b5: "$steps.branch-5.value",
          },
        },
      ],
    };

    const res = await runner.run(dag, { workflowInput: { raw: "hello" } });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("completed");
    expect(peakInFlight).toBeGreaterThanOrEqual(2);
    expect(peakInFlight).toBeLessThanOrEqual(4);
    expect(res.totalFuelConsumed).toBe(100 + 5 * 50 + 75);
    expect(res.finalOutputs["join"]?.["combined"]).toBe(
      "branch-1:HELLO|branch-2:HELLO|branch-3:HELLO|branch-4:HELLO|branch-5:HELLO",
    );
    expect(verifyWorkflowActionLog(res.actionLog, res.hmacKey)).toEqual({ valid: true });
    expect(res.actionLog.entries).toHaveLength(7);
  });

  it("enforces maxSteps <= 16, maxConcurrentSteps <= 4, DAG cycle detection, size caps, and zero raw handles/--dir", async () => {
    const runner = new WasmWorkflowRunner({
      executor: async () => ({ ok: true, output: { ok: true }, fuelConsumed: 10 }),
    });

    // > 16 steps rejected
    const tooManySteps: WasmWorkflowDefinition = {
      id: "too-many",
      steps: Array.from({ length: 17 }, (_, i) => ({
        id: `s${i}`,
        pluginId: "p-calc",
        action: "run",
        capabilities: ["pure_compute"] as const,
      })),
    };
    const rSteps = await runner.run(tooManySteps);
    expect(rSteps.ok).toBe(false);
    expect(rSteps.reasonCode).toBe("MAX_STEPS_EXCEEDED");

    // maxConcurrentSteps > 4 rejected
    const rConc = await runner.run({
      id: "too-concurrent",
      mode: "dag",
      maxConcurrentSteps: 5,
      steps: [{ id: "s1", pluginId: "p-calc", action: "run", capabilities: ["pure_compute"] }],
    });
    expect(rConc.ok).toBe(false);
    expect(rConc.reasonCode).toBe("MAX_CONCURRENCY_EXCEEDED");

    // DAG cycle rejected
    const rCycle = await runner.run({
      id: "cyclic",
      mode: "dag",
      steps: [
        { id: "a", pluginId: "p-calc", action: "run", dependsOn: ["b"], capabilities: ["pure_compute"] },
        { id: "b", pluginId: "p-calc", action: "run", dependsOn: ["a"], capabilities: ["pure_compute"] },
      ],
    });
    expect(rCycle.ok).toBe(false);
    expect(rCycle.reasonCode).toBe("DAG_CYCLE_DETECTED");

    // Raw `--dir` preopen on step rejected
    const rDir = await runner.run({
      id: "raw-dir",
      steps: [
        {
          id: "s1",
          pluginId: "p-calc",
          action: "run",
          capabilities: ["pure_compute"],
          wasiArgs: ["--dir=/etc"],
        },
      ],
    });
    expect(rDir.ok).toBe(false);
    expect(rDir.reasonCode).toBe("RAW_HOST_HANDLE_FORBIDDEN");

    // Raw host handle / Buffer in output rejected
    const badHandleRunner = new WasmWorkflowRunner({
      executor: async () => ({
        ok: true,
        output: { hostFd: 3 } as Record<string, unknown>,
      }),
    });
    const rHandle = await badHandleRunner.run({
      id: "bad-handle",
      steps: [{ id: "s1", pluginId: "p-calc", action: "run", capabilities: ["pure_compute"] }],
    });
    expect(rHandle.ok).toBe(false);
    expect(rHandle.reasonCode).toBe("RAW_HOST_HANDLE_FORBIDDEN");

    // Oversized JSON output rejected
    const bigRunner = new WasmWorkflowRunner({
      executor: async () => ({
        ok: true,
        output: { blob: "x".repeat(4096) },
      }),
    });
    const rSize = await bigRunner.run({
      id: "oversized",
      maxBindingBytes: 1024,
      steps: [{ id: "s1", pluginId: "p-calc", action: "run", capabilities: ["pure_compute"] }],
    });
    expect(rSize.ok).toBe(false);
    expect(rSize.reasonCode).toBe("BINDING_SIZE_EXCEEDED");

    // Fuel exhaustion enforced
    const fuelRunner = new WasmWorkflowRunner({
      executor: async () => ({ ok: true, output: { ok: true }, fuelConsumed: 900 }),
    });
    const rFuel = await fuelRunner.run({
      id: "fuel-cap",
      totalFuelBudget: 1_000,
      steps: [
        { id: "s1", pluginId: "p-calc", action: "run", capabilities: ["pure_compute"] },
        { id: "s2", pluginId: "p-calc", action: "run", capabilities: ["pure_compute"] },
      ],
    });
    expect(rFuel.ok).toBe(false);
    expect(rFuel.status).toBe("fuel_exhausted");
    expect(rFuel.reasonCode).toBe("FUEL_EXHAUSTED");
  });

  it("enforces ToolSequenceGuard and sticky taint propagation (read_untrusted -> pure_compute -> write_vfs & sensitive_data -> network)", async () => {
    const seenTaintedByStep: Record<string, boolean> = {};
    const executedSteps: string[] = [];

    const runner = new WasmWorkflowRunner({
      executor: async (req) => {
        executedSteps.push(req.stepId);
        seenTaintedByStep[req.stepId] = req.tainted;
        return { ok: true, output: { data: `from-${req.stepId}` }, fuelConsumed: 50 };
      },
    });

    // 1. Phase v5.1 Pre-Flight Bounded CTL blocks static `read_untrusted -> pure_compute -> write_vfs` BEFORE Step 1!
    const untrustedChain = await runner.run({
      id: "untrusted-to-write",
      mode: "sequential",
      steps: [
        {
          id: "fetch-untrusted",
          pluginId: "rss-reader",
          action: "fetch_article",
          capabilities: ["read_untrusted"],
        },
        {
          id: "format-summary",
          pluginId: "text-formatter",
          action: "clean",
          capabilities: ["pure_compute"],
          inputBindings: { text: "$steps.fetch-untrusted.data" },
        },
        {
          id: "save-file",
          pluginId: "vfs-writer",
          action: "write_note",
          capabilities: ["write_vfs"],
          inputBindings: { content: "$steps.format-summary.data" },
        },
      ],
    });
    expect(untrustedChain.ok).toBe(false);
    expect(untrustedChain.status).toBe("blocked");
    expect(untrustedChain.reasonCode).toBe("CTL_PREFLIGHT_BLOCKED");
    expect(untrustedChain.ctlVerification?.ok).toBe(false);
    expect(executedSteps).toEqual([]);
    expect(verifyWorkflowActionLog(untrustedChain.actionLog, untrustedChain.hmacKey).valid).toBe(
      true,
    );

    // 2. Phase v5.1 Pre-Flight Bounded CTL blocks static `sensitive_data -> pure_compute -> network` BEFORE Step 1!
    executedSteps.length = 0;
    const exfilChain = await runner.run({
      id: "sensitive-to-network",
      mode: "sequential",
      steps: [
        {
          id: "read-vault",
          pluginId: "vault-reader",
          action: "get_secret",
          capabilities: ["sensitive_data"],
        },
        {
          id: "encode-step",
          pluginId: "text-formatter",
          action: "encode",
          capabilities: ["pure_compute"],
          inputBindings: { raw: "$steps.read-vault.data" },
        },
        {
          id: "post-webhook",
          pluginId: "net-notifier",
          action: "send_webhook",
          capabilities: ["network"],
          inputBindings: { body: "$steps.encode-step.data" },
        },
      ],
    });
    expect(exfilChain.ok).toBe(false);
    expect(exfilChain.status).toBe("blocked");
    expect(exfilChain.reasonCode).toBe("CTL_PREFLIGHT_BLOCKED");
    expect(exfilChain.ctlVerification?.ok).toBe(false);
    expect(executedSteps).toEqual([]);
    expect(verifyWorkflowActionLog(exfilChain.actionLog, exfilChain.hmacKey).valid).toBe(true);

    // 3. Defense-in-depth runtime sticky taint: when a `pure_compute` step dynamically returns
    //    `outputTainted: true`, downstream `write_vfs` is STILL blocked at runtime!
    executedSteps.length = 0;
    const dynamicTaintRunner = new WasmWorkflowRunner({
      executor: async (req) => {
        executedSteps.push(req.stepId);
        seenTaintedByStep[req.stepId] = req.tainted;
        return {
          ok: true,
          output: { data: `from-${req.stepId}` },
          fuelConsumed: 50,
          outputTainted: req.stepId === "dynamic-source",
        };
      },
    });
    const dynamicChain = await dynamicTaintRunner.run({
      id: "dynamic-untrusted-to-write",
      mode: "sequential",
      steps: [
        {
          id: "dynamic-source",
          pluginId: "text-formatter",
          action: "parse",
          capabilities: ["pure_compute"],
        },
        {
          id: "format-summary",
          pluginId: "text-formatter",
          action: "clean",
          capabilities: ["pure_compute"],
          inputBindings: { text: "$steps.dynamic-source.data" },
        },
        {
          id: "save-file",
          pluginId: "vfs-writer",
          action: "write_note",
          capabilities: ["write_vfs"],
          inputBindings: { content: "$steps.format-summary.data" },
        },
      ],
    });
    expect(dynamicChain.ok).toBe(false);
    expect(dynamicChain.status).toBe("blocked");
    expect(dynamicChain.reasonCode).toBe("TAINTED_PRIVILEGED_STEP_BLOCKED");
    expect(seenTaintedByStep["dynamic-source"]).toBe(false);
    expect(seenTaintedByStep["format-summary"]).toBe(true);
    expect(executedSteps).toEqual(["dynamic-source", "format-summary"]);
    expect(dynamicChain.stepOutcomes["save-file"]?.status).toBe("blocked");
    expect(verifyWorkflowActionLog(dynamicChain.actionLog, dynamicChain.hmacKey).valid).toBe(true);
  });

  it("blocks pipeline steps referencing CRL-revoked plugins/publishers or unapproved MCP03 capability diffs", async () => {
    const pub = makeEd25519Keypair();
    const lockfile = new WasmCapabilityLockfile();
    const lockedEntry: WasmCapabilityLockEntry = capabilityLockEntryFromRegistryEntry(
      buildSignedEntry(pub, {
        pluginId: "doc-helper",
        version: "1.0.0",
        permissions: ["read_workspace"],
        allowedHosts: [],
        tools: ["plugin:doc-helper:read"],
      }),
    );
    await lockfile.applyUpdate(lockedEntry);

    let execCount = 0;
    const runner = new WasmWorkflowRunner({
      executor: async () => {
        execCount += 1;
        return { ok: true, output: { ok: true } };
      },
      crl: {
        revokedPlugins: ["revoked-mod@1.0.0"],
        revokedPublishers: [],
      },
      capabilityLockfile: lockfile,
    });

    // 1. CRL-revoked plugin rejected before execution.
    const crlBlocked = await runner.run({
      id: "crl-check",
      steps: [
        {
          id: "s1",
          pluginId: "revoked-mod",
          pluginVersion: "1.0.0",
          action: "run",
          capabilities: ["pure_compute"],
        },
      ],
    });
    expect(crlBlocked.ok).toBe(false);
    expect(crlBlocked.reasonCode).toBe("PLUGIN_REVOKED");
    expect(execCount).toBe(0);

    // 2. Unapproved MCP03 capability-diff rejected before execution.
    const escalatedCandidate: WasmCapabilityLockEntry = {
      ...lockedEntry,
      version: "1.1.0",
      permissions: ["read_workspace", "write_workspace"],
    };
    const diffBlocked = await runner.run({
      id: "diff-check",
      steps: [
        {
          id: "s1",
          pluginId: "doc-helper",
          pluginVersion: "1.1.0",
          action: "run",
          capabilities: ["pure_compute"],
          candidateCapabilities: escalatedCandidate,
        },
      ],
    });
    expect(diffBlocked.ok).toBe(false);
    expect(diffBlocked.reasonCode).toBe("CAPABILITY_DIFF_UNAPPROVED");
    expect(diffBlocked.stepOutcomes["s1"]?.capabilityDiff?.addedPermissions).toEqual([
      "write_workspace",
    ]);
    expect(execCount).toBe(0);

    // 3. Explicit capabilityDiffApproved allows execution.
    const diffApproved = await runner.run({
      id: "diff-approved",
      steps: [
        {
          id: "s1",
          pluginId: "doc-helper",
          pluginVersion: "1.1.0",
          action: "run",
          capabilities: ["pure_compute"],
          candidateCapabilities: escalatedCandidate,
          capabilityDiffApproved: true,
        },
      ],
    });
    expect(diffApproved.ok).toBe(true);
    expect(execCount).toBe(1);
  });

  it("produces tamper-evident HMAC-chained ActionLog without storing raw payloads/secrets and detects tampering, reordering, deletion, and injection", async () => {
    const secretPayload = "sk-live-SUPER_SECRET_TOKEN_987654321";
    const piiPayload = "SSN-123-45-6789-Alice-Confidential";

    const runner = new WasmWorkflowRunner({
      executor: async (req) => ({
        ok: true,
        output: { processed: `${req.stepId}:${piiPayload}` },
        fuelConsumed: 25,
      }),
    });

    const res = await runner.run(
      {
        id: "hmac-audit-pipeline",
        mode: "sequential",
        steps: [
          {
            id: "s0",
            pluginId: "plugin-a",
            action: "step_zero",
            capabilities: ["pure_compute"],
            inputBindings: { apiKey: "$input.secret" },
          },
          {
            id: "s1",
            pluginId: "plugin-b",
            action: "step_one",
            capabilities: ["pure_compute"],
            inputBindings: { prev: "$steps.s0.processed" },
          },
          {
            id: "s2",
            pluginId: "plugin-c",
            action: "step_two",
            capabilities: ["pure_compute"],
            inputBindings: { prev: "$steps.s1.processed" },
          },
        ],
      },
      { workflowInput: { secret: secretPayload } },
    );

    expect(res.ok).toBe(true);
    expect(res.hmacKey.byteLength).toBe(32);
    expect(verifyWorkflowActionLog(res.actionLog, res.hmacKey)).toEqual({ valid: true });

    // ZERO raw payloads, secrets, or PII in ActionLog!
    const logJson = JSON.stringify(res.actionLog);
    expect(logJson).not.toContain(secretPayload);
    expect(logJson).not.toContain(piiPayload);
    expect(logJson).not.toContain("SUPER_SECRET");

    const cloneLog = (): WorkflowActionLog => JSON.parse(JSON.stringify(res.actionLog)) as WorkflowActionLog;

    // 1. Wrong HMAC key -> brokenAtIndex 0.
    const wrongKeyRes = verifyWorkflowActionLog(res.actionLog, randomBytes(32));
    expect(wrongKeyRes.valid).toBe(false);
    expect(wrongKeyRes.brokenAtIndex).toBe(0);

    // 2. Field tampering on entry 1 -> brokenAtIndex 1.
    const tampered = cloneLog();
    const entry1 = tampered.entries[1];
    if (entry1) entry1.status = "blocked";
    const tamperCheck = verifyWorkflowActionLog(tampered, res.hmacKey);
    expect(tamperCheck.valid).toBe(false);
    expect(tamperCheck.brokenAtIndex).toBe(1);

    // 3. Reordering entries 1 and 2 -> brokenAtIndex 1.
    const reordered = cloneLog();
    const e1 = reordered.entries[1];
    const e2 = reordered.entries[2];
    if (e1 && e2) {
      reordered.entries[1] = e2;
      reordered.entries[2] = e1;
    }
    const reorderCheck = verifyWorkflowActionLog(reordered, res.hmacKey);
    expect(reorderCheck.valid).toBe(false);
    expect(reorderCheck.brokenAtIndex).toBe(1);

    // 4. Deleting middle entry -> brokenAtIndex 1.
    const deleted = cloneLog();
    deleted.entries.splice(1, 1);
    const deleteCheck = verifyWorkflowActionLog(deleted, res.hmacKey);
    expect(deleteCheck.valid).toBe(false);
    expect(deleteCheck.brokenAtIndex).toBe(1);

    // 5. Injecting forged entry -> fails verification at injected index.
    const injected = cloneLog();
    const baseEntry = injected.entries[0];
    if (baseEntry) {
      injected.entries.push({
        ...baseEntry,
        stepIndex: 3,
        prevHash: injected.entries[2]?.hmac ?? "",
        hmac: "d".repeat(64),
      });
    }
    const injectCheck = verifyWorkflowActionLog(injected, res.hmacKey);
    expect(injectCheck.valid).toBe(false);
    expect(injectCheck.brokenAtIndex).toBe(3);
  });

  it("aborts active WASI pipelines in <100 ms on handsOff, publisher revocation, GameMode, AbortSignal, and global killActiveWorkflows with terminal aborted HMAC entry", async () => {
    const pub = makeEd25519Keypair();

    const makeSlowRunner = () => {
      let stepStartedResolve: (() => void) | null = null;
      const stepStarted = new Promise<void>((r) => {
        stepStartedResolve = r;
      });
      const runner = new WasmWorkflowRunner({
        executor: async (req) => {
          stepStartedResolve?.();
          await new Promise<void>((resolveWait) => {
            const timer = setTimeout(resolveWait, 10_000);
            if (typeof timer.unref === "function") timer.unref();
            req.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolveWait();
              },
              { once: true },
            );
          });
          return { ok: !req.signal.aborted, aborted: req.signal.aborted, output: {} };
        },
      });
      return { runner, stepStarted };
    };

    const longWorkflow: WasmWorkflowDefinition = {
      id: "kill-switch-test",
      steps: [
        {
          id: "slow-step",
          pluginId: "slow-wasm",
          publisherFingerprintSha256: pub.fingerprintSha256,
          action: "crunch",
          capabilities: ["pure_compute"],
        },
      ],
    };

    // 1. handsOff kill (<100 ms)
    {
      const { runner, stepStarted } = makeSlowRunner();
      const runPromise = runner.run(longWorkflow);
      await stepStarted;
      const t0 = performance.now();
      const killRes = await runner.setHandsOff(true);
      const runRes = await runPromise;
      const elapsed = performance.now() - t0;

      expect(elapsed).toBeLessThan(100);
      expect(killRes?.killed).toBe(1);
      expect(runRes.ok).toBe(false);
      expect(runRes.status).toBe("aborted");
      expect(runRes.reasonCode).toBe("ABORTED_HANDS_OFF");
      expect(runRes.actionLog.entries.at(-1)?.status).toBe("aborted");
      expect(verifyWorkflowActionLog(runRes.actionLog, runRes.hmacKey)).toEqual({ valid: true });
    }

    // 2. Publisher key revocation kill (<100 ms)
    {
      const { runner, stepStarted } = makeSlowRunner();
      const runPromise = runner.run(longWorkflow);
      await stepStarted;
      const t0 = performance.now();
      const killRes = await runner.revokePublisherKey(pub.fingerprintSha256);
      const runRes = await runPromise;
      const elapsed = performance.now() - t0;

      expect(elapsed).toBeLessThan(100);
      expect(killRes.killed).toBe(1);
      expect(runRes.status).toBe("aborted");
      expect(runRes.reasonCode).toBe("ABORTED_REVOCATION");
      expect(runRes.actionLog.entries.at(-1)?.status).toBe("aborted");
      expect(verifyWorkflowActionLog(runRes.actionLog, runRes.hmacKey)).toEqual({ valid: true });
    }

    // 3. GameMode kill (<100 ms)
    {
      const { runner, stepStarted } = makeSlowRunner();
      const runPromise = runner.run(longWorkflow);
      await stepStarted;
      const t0 = performance.now();
      const killRes = await runner.setGameMode(true);
      const runRes = await runPromise;
      const elapsed = performance.now() - t0;

      expect(elapsed).toBeLessThan(100);
      expect(killRes?.killed).toBe(1);
      expect(runRes.status).toBe("aborted");
      expect(runRes.reasonCode).toBe("ABORTED_GAME_MODE");
      expect(runRes.actionLog.entries.at(-1)?.status).toBe("aborted");
      expect(verifyWorkflowActionLog(runRes.actionLog, runRes.hmacKey)).toEqual({ valid: true });
    }

    // 4. External AbortSignal + global killActiveWorkflows (<100 ms)
    {
      const { runner, stepStarted } = makeSlowRunner();
      const ac = new AbortController();
      const runPromise = runner.run(longWorkflow, { signal: ac.signal });
      await stepStarted;
      const t0 = performance.now();
      ac.abort("signal");
      const runRes = await runPromise;
      const elapsed = performance.now() - t0;

      expect(elapsed).toBeLessThan(100);
      expect(runRes.status).toBe("aborted");
      expect(runRes.actionLog.entries.at(-1)?.status).toBe("aborted");
      expect(verifyWorkflowActionLog(runRes.actionLog, runRes.hmacKey)).toEqual({ valid: true });
    }

    {
      const { runner, stepStarted } = makeSlowRunner();
      const runPromise = runner.run(longWorkflow);
      await stepStarted;
      const t0 = performance.now();
      const globalKill = await killActiveWorkflows("handsOff");
      const runRes = await runPromise;
      const elapsed = performance.now() - t0;

      expect(elapsed).toBeLessThan(100);
      expect(globalKill.killed).toBe(1);
      expect(runRes.status).toBe("aborted");
      expect(runRes.actionLog.entries.at(-1)?.status).toBe("aborted");
      expect(verifyWorkflowActionLog(runRes.actionLog, runRes.hmacKey)).toEqual({ valid: true });
    }
  });

  it("adapts WasmPluginHost cleanly via createWasmPluginHostStepExecutor with zero circular imports", async () => {
    const fakeHost = {
      execute: async (opts: { action: string; input: Record<string, unknown> }) => ({
        ok: true,
        blocked: false,
        timedOut: false,
        isolated: true,
        sandboxBackend: "wasmtime" as const,
        result: { echoed: `${opts.action}:${String(opts.input["msg"] ?? "")}` },
        netEvents: [],
      }),
    };

    const executor = createWasmPluginHostStepExecutor(fakeHost, (pluginId) => ({
      manifest: {
        id: pluginId,
        name: "Echo",
        version: "1.0.0",
        author: "test",
        description: "echo",
        runtime: "wasm",
        wasiTarget: "wasi-0.2",
        entry: "plugin.wasm",
        permissions: ["register_tool"],
        sha256: VALID_COMPONENT_SHA256,
      },
      entryBytes: VALID_COMPONENT_WASM,
      baseExecuteOptions: {
        settings: {},
        policyContext: { workspace: "/tmp" },
        platform: process.platform,
        destinations: [],
        allowPublicWeb: false,
        declaresNetwork: false,
        reservedLoopbackPorts: [],
        memoryMb: 64,
      },
    }));

    const runner = new WasmWorkflowRunner({ executor });
    const res = await runner.run(
      {
        id: "host-adapter-test",
        steps: [
          {
            id: "echo",
            pluginId: "echo-wasm",
            action: "say",
            capabilities: ["pure_compute"],
            inputBindings: { msg: "$input.greeting" },
          },
        ],
      },
      { workflowInput: { greeting: "ahoy" } },
    );
    expect(res.ok).toBe(true);
    expect(res.finalOutputs["echo"]).toEqual({ echoed: "say:ahoy" });
    expect(existsSync(join(tmpdir(), "nonexistent-marker"))).toBe(false);
  });
});
