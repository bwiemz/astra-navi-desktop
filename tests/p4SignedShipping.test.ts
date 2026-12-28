import { execFile } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { deflateRawSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildEffectiveElectronBuilderConfig } from "../scripts/package-release.ts";
import {
  DOCTOR_FORBIDDEN_FIX_TARGETS,
  runDoctor,
} from "../src/core/doctorFix.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  isPatternStateFile,
  PROFILE_STATE_FILES,
} from "../src/core/profileBackup.ts";
import {
  computeRuntimeManifestSha256,
  computeSha256Hex,
  downloadPinnedArtifact,
  MAX_MANIFEST_LIFETIME_MS,
  negotiateCompanionProtocol,
  signManifestTimestampAttestation,
  signRuntimeManifest,
  stageVerifiedBytesAtomically,
  UPDATE_FLOOR_SEALED_FILE,
  UpdateFloorStore,
  verifyPinnedBinaryBeforeSpawn,
  verifySignedRuntimeManifest,
  type SignedRuntimeArtifact,
  type UnsignedSignedRuntimeManifest,
} from "../src/core/signedRuntimeManifest.ts";
import {
  checkGithubReleaseUpdate,
  checkSignedRuntimeUpdate,
  detectManagedDistributionChannel,
  type ManagedDistributionChannel,
} from "../src/core/updateCheck.ts";
import {
  extractWasmtimeFromTar,
  extractWasmtimeFromZip,
  provisionWasmtime,
  resolveManagedWasmtimeDir,
  validateArchiveEntryPath,
  WASMTIME_PROVISIONER_AUTO_DOWNLOAD_ON_BOOT,
} from "../src/core/wasmtimeProvisioner.ts";
import {
  AutoUpdaterController,
  BootCrashTracker,
  CRASH_ROLLBACK_THRESHOLD,
  CRASH_ROLLBACK_WINDOW_MS,
  registerAutoUpdater,
  verifyOsNativeSignature,
  type UpdateInhibitorKind,
} from "../src/main/signedUpdater.ts";
import { pythonImportsGate } from "./helpers/pythonDbus.ts";
import { SEALED_FILES, SEALED_NAME } from "./helpers/zpDataDir.ts";

const PY_YAML = pythonImportsGate("python-yaml", "PyYAML (python3-yaml)", "import yaml");

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = "astra-p4-ship-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEd25519KeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

/** Builds a minimal valid ZIP buffer in pure Node.js (supports STORE/DEFLATE + custom Unix mode). */
function buildTestZip(
  entries: readonly {
    name: string;
    data: Buffer;
    compress?: boolean;
    unixMode?: number;
  }[],
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.compress ? 8 : 0;
    const payload = entry.compress ? deflateRawSync(entry.data) : entry.data;
    const unixMode = entry.unixMode ?? 0o100755;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14); // crc not required by extractor (full SHA-256 verified)
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix host OS
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((unixMode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, payload);
    centralParts.push(central);
    offset += local.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/** Builds a minimal POSIX/USTAR TAR buffer in pure Node.js. */
function buildTestTar(
  entries: readonly {
    name: string;
    data?: Buffer;
    typeFlag?: string;
    linkName?: string;
  }[],
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.data ?? Buffer.alloc(0);
    const header = Buffer.alloc(512, 0);
    Buffer.from(entry.name, "utf8").copy(header, 0, 0, Math.min(100, entry.name.length));
    Buffer.from("0000755\0", "ascii").copy(header, 100);
    Buffer.from("0000000\0", "ascii").copy(header, 108);
    Buffer.from("0000000\0", "ascii").copy(header, 116);
    Buffer.from(`${data.length.toString(8).padStart(11, "0")}\0`, "ascii").copy(header, 124);
    Buffer.from("00000000000\0", "ascii").copy(header, 136);
    header.fill(0x20, 148, 156);
    header[156] = (entry.typeFlag ?? "0").charCodeAt(0);
    if (entry.linkName) {
      Buffer.from(entry.linkName, "utf8").copy(header, 157, 0, Math.min(100, entry.linkName.length));
    }
    Buffer.from("ustar\0", "ascii").copy(header, 257);
    Buffer.from("00", "ascii").copy(header, 263);

    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
    Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(header, 148);

    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

function makeBaseManifest(
  overrides: Partial<UnsignedSignedRuntimeManifest> = {},
): UnsignedSignedRuntimeManifest {
  const sampleDigest = "a".repeat(64);
  return {
    schemaVersion: 1,
    sequenceNumber: 10,
    issuedAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2026-12-20T00:00:00.000Z", // 19 days <= 30 days
    appVersion: "1.1.0",
    tag: "v1.1.0",
    releaseUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.1.0",
    minCompanionProtocolVersion: 3,
    companionCapabilities: [
      { name: "chat", minProtocolVersion: 1, essential: true },
      { name: "approvals", minProtocolVersion: 1, essential: true },
      { name: "voice-streaming", minProtocolVersion: 3, essential: false },
      { name: "live-screen-preview", minProtocolVersion: 3, essential: false },
    ],
    artifacts: [
      {
        kind: "app",
        id: "astra-linux-x64",
        version: "1.1.0",
        platform: "linux",
        arch: "x64",
        format: "AppImage",
        url: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/Astra-Navi-Desktop-1.1.0.AppImage",
        sha256: sampleDigest,
        osSignaturePolicy: "ed25519-only",
      },
      {
        kind: "llama-server",
        id: "llama-server-cuda-linux-x64",
        version: "0.9.1",
        platform: "linux",
        arch: "x64",
        format: "tar.gz",
        url: "https://github.com/ggml-org/llama.cpp/releases/download/b4500/llama-b4500-bin-ubuntu-x64.tar.gz",
        sha256: "b".repeat(64),
        extractedBinaryPath: "build/bin/llama-server",
        extractedBinarySha256: "c".repeat(64),
        osSignaturePolicy: "ed25519-only",
        gpuBackend: "cuda",
      },
    ],
    ...overrides,
  };
}

describe("P4-6b: Unified SignedRuntimeManifest, Sealed TUF Anti-Rollback Floor & Companion Negotiation", () => {
  const NOW_VALID = Date.parse("2026-12-08T12:00:00.000Z");

  it("verifies valid Ed25519 SignedRuntimeManifest and rejects tampered, expired, >30d lifetime, and untrusted URLs", () => {
    const { publicKeyPem, privateKeyPem } = makeEd25519KeyPair();
    const unsigned = makeBaseManifest();
    const signed = signRuntimeManifest(unsigned, privateKeyPem);

    const okRes = verifySignedRuntimeManifest(signed, {
      trustedPublicKeysPem: [publicKeyPem],
      currentVersion: "1.0.0",
      nowMs: () => NOW_VALID,
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.updateAvailable).toBe(true);
      expect(okRes.manifest.sequenceNumber).toBe(10);
      expect(okRes.manifest.artifacts).toHaveLength(2);
    }

    // Tampered manifest fails closed
    const tampered = { ...signed, appVersion: "9.9.9" };
    const tamperedRes = verifySignedRuntimeManifest(tampered, {
      trustedPublicKeysPem: [publicKeyPem],
      currentVersion: "1.0.0",
      nowMs: () => NOW_VALID,
    });
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) expect(tamperedRes.code).toBe("SIGNATURE_FAILED");

    // Domain separation: raw JSON signature without context header must fail closed
    const rawNoContextSig = sign(null, Buffer.from(JSON.stringify(unsigned), "utf8"), privateKeyPem).toString("base64");
    const noCtxRes = verifySignedRuntimeManifest(
      { ...unsigned, signature: rawNoContextSig },
      { trustedPublicKeysPem: [publicKeyPem], nowMs: () => NOW_VALID },
    );
    expect(noCtxRes.ok).toBe(false);
    if (!noCtxRes.ok) expect(noCtxRes.code).toBe("SIGNATURE_FAILED");

    // Lifetime > 30 days rejected fail-closed even with a valid signature!
    const over30d = signRuntimeManifest(
      makeBaseManifest({
        issuedAt: "2026-12-01T00:00:00.000Z",
        expiresAt: "2027-01-01T00:00:01.000Z", // 31 days + 1s > 30 days
      }),
      privateKeyPem,
    );
    const over30dRes = verifySignedRuntimeManifest(over30d, {
      trustedPublicKeysPem: [publicKeyPem],
      nowMs: () => NOW_VALID,
    });
    expect(over30dRes.ok).toBe(false);
    if (!over30dRes.ok) expect(over30dRes.code).toBe("LIFETIME_EXCEEDED");

    // Exact 30-day lifetime is accepted
    const exact30dStart = Date.parse("2026-12-01T00:00:00.000Z");
    const exact30d = signRuntimeManifest(
      makeBaseManifest({
        issuedAt: new Date(exact30dStart).toISOString(),
        expiresAt: new Date(exact30dStart + MAX_MANIFEST_LIFETIME_MS).toISOString(),
      }),
      privateKeyPem,
    );
    expect(
      verifySignedRuntimeManifest(exact30d, {
        trustedPublicKeysPem: [publicKeyPem],
        nowMs: () => NOW_VALID,
      }).ok,
    ).toBe(true);

    // Expired manifest fails closed
    const expiredRes = verifySignedRuntimeManifest(signed, {
      trustedPublicKeysPem: [publicKeyPem],
      nowMs: () => Date.parse("2026-12-21T00:00:00.000Z"),
    });
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) expect(expiredRes.code).toBe("MANIFEST_EXPIRED");

    // Untrusted non-pinned artifact URL fails closed
    const evilUrlManifest = signRuntimeManifest(
      makeBaseManifest({
        artifacts: [
          {
            kind: "app",
            id: "evil",
            version: "1.1.0",
            platform: "linux",
            arch: "x64",
            url: "https://evil.example/bwiemz/astra-navi-desktop/releases/download/v1.1.0/app.AppImage",
            sha256: "a".repeat(64),
            osSignaturePolicy: "ed25519-only",
          },
        ],
      }),
      privateKeyPem,
    );
    const evilUrlRes = verifySignedRuntimeManifest(evilUrlManifest, {
      trustedPublicKeysPem: [publicKeyPem],
      nowMs: () => NOW_VALID,
    });
    expect(evilUrlRes.ok).toBe(false);
    if (!evilUrlRes.ok) expect(evilUrlRes.code).toBe("UNTRUSTED_URL");
  });

  it("persists TUF anti-rollback floor sealed in update-floor.enc (zero plaintext), rejects valid older signed manifests, and matches backup/zpDataDir registries", async () => {
    // Registry & zero-writeFileSync static invariants
    for (const rel of [
      "src/core/signedRuntimeManifest.ts",
      "src/core/updateCheck.ts",
      "src/main/signedUpdater.ts",
      "src/core/wasmtimeProvisioner.ts",
    ]) {
      const src = readFileSync(join(ROOT, rel), "utf8");
      expect(src, `${rel} must never call fs.writeFileSync`).not.toContain("writeFileSync");
    }
    expect(UPDATE_FLOOR_SEALED_FILE).toBe("update-floor.enc");
    expect(SEALED_NAME.test(UPDATE_FLOOR_SEALED_FILE)).toBe(true);
    expect(SEALED_FILES.some(([stem]) => stem === "update-floor")).toBe(true);
    expect(isPatternStateFile(UPDATE_FLOOR_SEALED_FILE)).toBe(true);
    expect(PROFILE_STATE_FILES.length).toBe(37);

    const { publicKeyPem, privateKeyPem } = makeEd25519KeyPair();
    const dataDir = await makeTempDir("astra-p4-floor-");
    const enc = new EncryptedStore({ dataDir, passphrase: "p4-floor-test-passphrase" });
    const floorStore = new UpdateFloorStore({ encryptedStore: enc, nowMs: () => NOW_VALID });

    const manifestV2 = signRuntimeManifest(
      makeBaseManifest({ sequenceNumber: 12, appVersion: "1.2.0", tag: "v1.2.0" }),
      privateKeyPem,
    );
    const rec = await floorStore.verifyAndRecordManifest(manifestV2, {
      trustedPublicKeysPem: [publicKeyPem],
      currentVersion: "1.0.0",
      nowMs: () => NOW_VALID,
    });
    expect(rec.ok).toBe(true);

    // Must be sealed in update-floor.enc with ZERO plaintext update-floor.json
    expect(existsSync(join(dataDir, UPDATE_FLOOR_SEALED_FILE))).toBe(true);
    expect(existsSync(join(dataDir, "update-floor.json"))).toBe(false);
    const rawSealed = await readFile(join(dataDir, UPDATE_FLOOR_SEALED_FILE), "utf8");
    expect(rawSealed).not.toContain("minInstalledVersion");
    const envelope = JSON.parse(rawSealed) as { alg?: string; context?: string };
    expect(envelope.alg).toBe("aes-256-gcm");
    expect(envelope.context).toBe(UPDATE_FLOOR_SEALED_FILE);

    // Validly signed older sequenceNumber (11 < 12) MUST be rejected fail-closed!
    const olderSeqManifest = signRuntimeManifest(
      makeBaseManifest({ sequenceNumber: 11, appVersion: "1.2.1", tag: "v1.2.1" }),
      privateKeyPem,
    );
    const rollbackSeq = await floorStore.verifyAndRecordManifest(olderSeqManifest, {
      trustedPublicKeysPem: [publicKeyPem],
      currentVersion: "1.0.0",
      nowMs: () => NOW_VALID,
    });
    expect(rollbackSeq.ok).toBe(false);
    if (!rollbackSeq.ok) expect(rollbackSeq.code).toBe("SEQUENCE_ROLLBACK");

    // 1.2.0 was only looked at, so the installed version on record is still the running one.
    expect((await floorStore.load())?.minInstalledVersion).toBe("1.0.0");

    // Validly signed higher sequenceNumber but older than the installed version MUST be rejected!
    const olderVerManifest = signRuntimeManifest(
      makeBaseManifest({ sequenceNumber: 13, appVersion: "1.1.0", tag: "v1.1.0" }),
      privateKeyPem,
    );
    const rollbackVer = await floorStore.verifyAndRecordManifest(olderVerManifest, {
      trustedPublicKeysPem: [publicKeyPem],
      currentVersion: "1.2.0",
      nowMs: () => NOW_VALID,
    });
    expect(rollbackVer.ok).toBe(false);
    if (!rollbackVer.ok) expect(rollbackVer.code).toBe("VERSION_ROLLBACK");

    // The same release is an update for someone who still runs 1.0.0 (1.2.0 was withdrawn).
    const afterWithdrawal = await floorStore.verifyAndRecordManifest(olderVerManifest, {
      trustedPublicKeysPem: [publicKeyPem],
      currentVersion: "1.0.0",
      nowMs: () => NOW_VALID,
    });
    expect(afterWithdrawal.ok).toBe(true);

    // Tampered update-floor.enc fails closed (throws rather than resetting floor to 0!)
    await writeFile(join(dataDir, UPDATE_FLOOR_SEALED_FILE), "TAMPERED-FLOOR", "utf8");
    await expect(floorStore.load()).rejects.toThrow(/fail-closed/i);
  });

  it("verifies TUF two-key timestampAttestation over expired root manifests and enforces monotonic timestamp rollback floors", async () => {
    const rootKeys = makeEd25519KeyPair();
    const tsKeys = makeEd25519KeyPair();
    const otherKeys = makeEd25519KeyPair();
    const pastIssuedMs = Date.parse("2026-10-01T00:00:00.000Z");
    const unsigned = makeBaseManifest({
      sequenceNumber: 10,
      issuedAt: new Date(pastIssuedMs).toISOString(),
      expiresAt: new Date(pastIssuedMs + MAX_MANIFEST_LIFETIME_MS).toISOString(),
      rollbackFloor: 10,
    });
    const baseSigned = signRuntimeManifest(unsigned, rootKeys.privateKeyPem);
    const baseSha256 = computeRuntimeManifestSha256(unsigned);

    // Base manifest alone is expired at NOW_VALID (2026-12-10).
    const baseExpired = verifySignedRuntimeManifest(baseSigned, {
      trustedPublicKeysPem: [rootKeys.publicKeyPem],
      trustedTimestampPublicKeysPem: [tsKeys.publicKeyPem],
      nowMs: () => NOW_VALID,
    });
    expect(baseExpired.ok).toBe(false);
    if (!baseExpired.ok) expect(baseExpired.code).toBe("MANIFEST_EXPIRED");

    // Valid fresh timestampAttestation revives the authentic base manifest.
    const tsNowMs = NOW_VALID - 60_000;
    const validAttestation = signManifestTimestampAttestation(
      {
        schemaVersion: 1,
        manifestSha256: baseSha256,
        sequenceNumber: 20,
        issuedAt: new Date(tsNowMs).toISOString(),
        expiresAt: new Date(tsNowMs + MAX_MANIFEST_LIFETIME_MS).toISOString(),
        keyId: "timestamp-test",
      },
      tsKeys.privateKeyPem,
    );
    const renewed = { ...baseSigned, timestampAttestation: validAttestation };
    const dataDir = await makeTempDir("astra-p4-tuf-floor-");
    const enc = new EncryptedStore({ dataDir, passphrase: "p4-tuf-floor-passphrase" });
    const floorStore = new UpdateFloorStore({ encryptedStore: enc, nowMs: () => NOW_VALID });
    const okRes = await floorStore.verifyAndRecordManifest(renewed, {
      trustedPublicKeysPem: [rootKeys.publicKeyPem],
      trustedTimestampPublicKeysPem: [tsKeys.publicKeyPem],
      currentVersion: "1.0.0",
      nowMs: () => NOW_VALID,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.floor?.sequenceNumber).toBe(20);

    // Replay of an older timestampAttestation (seq 19 < sealed floor 20) fails closed.
    const olderTs = signManifestTimestampAttestation(
      {
        schemaVersion: 1,
        manifestSha256: baseSha256,
        sequenceNumber: 19,
        issuedAt: new Date(tsNowMs - 10_000).toISOString(),
        expiresAt: new Date(tsNowMs - 10_000 + MAX_MANIFEST_LIFETIME_MS).toISOString(),
      },
      tsKeys.privateKeyPem,
    );
    const replayRes = await floorStore.verifyAndRecordManifest(
      { ...baseSigned, timestampAttestation: olderTs },
      {
        trustedPublicKeysPem: [rootKeys.publicKeyPem],
        trustedTimestampPublicKeysPem: [tsKeys.publicKeyPem],
        nowMs: () => NOW_VALID,
      },
    );
    expect(replayRes.ok).toBe(false);
    if (!replayRes.ok) expect(replayRes.code).toBe("SEQUENCE_ROLLBACK");

    // Timestamp key cannot sign a base manifest.
    const forgedBase = signRuntimeManifest(
      makeBaseManifest({ sequenceNumber: 99 }),
      tsKeys.privateKeyPem,
    );
    const forgedBaseRes = verifySignedRuntimeManifest(forgedBase, {
      trustedPublicKeysPem: [rootKeys.publicKeyPem],
      trustedTimestampPublicKeysPem: [tsKeys.publicKeyPem],
      nowMs: () => NOW_VALID,
    });
    expect(forgedBaseRes.ok).toBe(false);
    if (!forgedBaseRes.ok) expect(forgedBaseRes.code).toBe("SIGNATURE_FAILED");

    // Wrong manifestSha256 rejected fail-closed.
    const wrongHashTs = signManifestTimestampAttestation(
      {
        schemaVersion: 1,
        manifestSha256: "f".repeat(64),
        sequenceNumber: 25,
        issuedAt: new Date(tsNowMs).toISOString(),
        expiresAt: new Date(tsNowMs + MAX_MANIFEST_LIFETIME_MS).toISOString(),
      },
      tsKeys.privateKeyPem,
    );
    const wrongHashRes = verifySignedRuntimeManifest(
      { ...baseSigned, timestampAttestation: wrongHashTs },
      {
        trustedPublicKeysPem: [rootKeys.publicKeyPem],
        trustedTimestampPublicKeysPem: [tsKeys.publicKeyPem],
        nowMs: () => NOW_VALID,
      },
    );
    expect(wrongHashRes.ok).toBe(false);
    if (!wrongHashRes.ok) expect(wrongHashRes.code).toBe("SIGNATURE_FAILED");

    // > 30-day timestamp attestation lifetime rejected fail-closed.
    const over30dTs = signManifestTimestampAttestation(
      {
        schemaVersion: 1,
        manifestSha256: baseSha256,
        sequenceNumber: 26,
        issuedAt: new Date(tsNowMs).toISOString(),
        expiresAt: new Date(tsNowMs + MAX_MANIFEST_LIFETIME_MS + 1000).toISOString(),
      },
      tsKeys.privateKeyPem,
    );
    const over30dRes = verifySignedRuntimeManifest(
      { ...baseSigned, timestampAttestation: over30dTs },
      {
        trustedPublicKeysPem: [rootKeys.publicKeyPem],
        trustedTimestampPublicKeysPem: [tsKeys.publicKeyPem],
        nowMs: () => NOW_VALID,
      },
    );
    expect(over30dRes.ok).toBe(false);
    if (!over30dRes.ok) expect(over30dRes.code).toBe("LIFETIME_EXCEEDED");

    // Expired timestamp attestation rejected fail-closed.
    const expiredTsRes = verifySignedRuntimeManifest(renewed, {
      trustedPublicKeysPem: [rootKeys.publicKeyPem],
      trustedTimestampPublicKeysPem: [tsKeys.publicKeyPem],
      nowMs: () => tsNowMs + MAX_MANIFEST_LIFETIME_MS + 1000,
    });
    expect(expiredTsRes.ok).toBe(false);
    if (!expiredTsRes.ok) expect(expiredTsRes.code).toBe("MANIFEST_EXPIRED");

    // Wrong timestamp signing key rejected fail-closed.
    const wrongTsKey = signManifestTimestampAttestation(
      {
        schemaVersion: 1,
        manifestSha256: baseSha256,
        sequenceNumber: 27,
        issuedAt: new Date(tsNowMs).toISOString(),
        expiresAt: new Date(tsNowMs + MAX_MANIFEST_LIFETIME_MS).toISOString(),
      },
      otherKeys.privateKeyPem,
    );
    const wrongTsKeyRes = verifySignedRuntimeManifest(
      { ...baseSigned, timestampAttestation: wrongTsKey },
      {
        trustedPublicKeysPem: [rootKeys.publicKeyPem],
        trustedTimestampPublicKeysPem: [tsKeys.publicKeyPem],
        nowMs: () => NOW_VALID,
      },
    );
    expect(wrongTsKeyRes.ok).toBe(false);
    if (!wrongTsKeyRes.ok) expect(wrongTsKeyRes.code).toBe("SIGNATURE_FAILED");
  });

  it("gracefully degrades older companion phones away from home instead of locking them out", () => {
    const manifest = makeBaseManifest({ minCompanionProtocolVersion: 3 });

    // Modern phone -> full compatibility
    const modern = negotiateCompanionProtocol({
      manifest,
      companionProtocolVersion: 3,
      companionCapabilities: ["chat", "approvals", "voice-streaming", "live-screen-preview"],
    });
    expect(modern.status).toBe("compatible");
    expect(modern.allowConnection).toBe(true);
    expect(modern.degradedMode).toBe(false);
    expect(modern.disabledCapabilities).toEqual([]);

    // Older phone away from home -> degraded-compatible, NOT locked out!
    const awayOldPhone = negotiateCompanionProtocol({
      manifest,
      companionProtocolVersion: 1,
      companionCapabilities: ["chat", "approvals"],
      isAwayFromHome: true,
    });
    expect(awayOldPhone.status).toBe("degraded-compatible");
    expect(awayOldPhone.allowConnection).toBe(true);
    expect(awayOldPhone.degradedMode).toBe(true);
    expect(awayOldPhone.upgradeRecommended).toBe(true);
    expect(awayOldPhone.enabledCapabilities).toEqual(expect.arrayContaining(["chat", "approvals"]));
    expect(awayOldPhone.disabledCapabilities).toEqual(
      expect.arrayContaining(["voice-streaming", "live-screen-preview"]),
    );
    expect(awayOldPhone.notice).toMatch(/compatibility mode/i);

    // Malformed protocol version 0 -> refused
    const invalid = negotiateCompanionProtocol({
      manifest,
      companionProtocolVersion: 0,
    });
    expect(invalid.status).toBe("unsupported");
    expect(invalid.allowConnection).toBe(false);
  });
});

describe("P4-6b: Pinned HTTPS Redirect Rejection, openNoFollow Pre-Spawn Symlink Trap & Distribution Channels", () => {
  it("blocks cross-origin redirects off pinned HTTPS origins and enforces constant-time SHA-256", async () => {
    const goodBytes = Buffer.from("authentic-release-binary-payload", "utf8");
    const goodSha = computeSha256Hex(goodBytes);
    const url =
      "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/Astra.AppImage";

    // 1. Cross-origin 302 redirect off github.com -> blocked fail-closed!
    const redirectBlocked = await downloadPinnedArtifact({
      url,
      expectedSha256: goodSha,
      kind: "app",
      fetchImpl: vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://attacker.example/evil.AppImage" },
          }),
      ) as unknown as typeof fetch,
    });
    expect(redirectBlocked.ok).toBe(false);
    if (!redirectBlocked.ok) expect(redirectBlocked.code).toBe("CROSS_ORIGIN_REDIRECT");

    // 2. Spoofed response.url off pinned origin -> blocked fail-closed!
    const spoofedResp = await downloadPinnedArtifact({
      url,
      expectedSha256: goodSha,
      kind: "app",
      fetchImpl: vi.fn(async () => {
        const res = new Response(goodBytes, { status: 200 });
        Object.defineProperty(res, "url", { value: "https://cdn-attacker.example/evil.AppImage" });
        return res;
      }) as unknown as typeof fetch,
    });
    expect(spoofedResp.ok).toBe(false);
    if (!spoofedResp.ok) expect(spoofedResp.code).toBe("CROSS_ORIGIN_REDIRECT");

    // 3. SHA-256 mismatch -> blocked fail-closed!
    const badHash = await downloadPinnedArtifact({
      url,
      expectedSha256: goodSha,
      kind: "app",
      fetchImpl: vi.fn(async () => new Response(Buffer.from("tampered"), { status: 200 })) as unknown as typeof fetch,
    });
    expect(badHash.ok).toBe(false);
    if (!badHash.ok) expect(badHash.code).toBe("SHA256_MISMATCH");

    // 4. Valid pinned HTTPS download passes
    const good = await downloadPinnedArtifact({
      url,
      expectedSha256: goodSha,
      kind: "app",
      fetchImpl: vi.fn(async () => new Response(goodBytes, { status: 200 })) as unknown as typeof fetch,
    });
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.sha256).toBe(goodSha);
  });

  it("stages atomically via openNoFollow and catches symlink swap traps & post-stage tampering before spawn", async () => {
    if (process.platform === "win32") return;
    const dir = await makeTempDir("astra-p4-nofollow-");
    const payload = Buffer.from("#!/bin/sh\necho ok\n", "utf8");
    const sha = computeSha256Hex(payload);
    const dest = join(dir, "astra-binary");

    const staged = await stageVerifiedBytesAtomically(dest, payload, sha, { mode: 0o700 });
    expect(staged.ok).toBe(true);

    const preOk = await verifyPinnedBinaryBeforeSpawn(dest, { expectedSha256: sha });
    expect(preOk.ok).toBe(true);

    // Swap file with a symlink pointing to an identical copy -> MUST be refused with SYMLINK_REFUSED!
    const decoy = join(dir, "decoy-copy");
    await writeFile(decoy, payload);
    await rm(dest);
    await symlink(decoy, dest);

    const symRes = await verifyPinnedBinaryBeforeSpawn(dest, { expectedSha256: sha });
    expect(symRes.ok).toBe(false);
    if (!symRes.ok) expect(symRes.code).toBe("SYMLINK_REFUSED");

    // Staging directly onto a symlink target MUST also refuse!
    const stageOnLink = await stageVerifiedBytesAtomically(dest, payload, sha);
    expect(stageOnLink.ok).toBe(false);

    // Regular file tampered in-place -> SHA256_MISMATCH!
    await rm(dest);
    await writeFile(dest, Buffer.from("#!/bin/sh\necho pwned\n", "utf8"));
    const tamperRes = await verifyPinnedBinaryBeforeSpawn(dest, { expectedSha256: sha });
    expect(tamperRes.ok).toBe(false);
    if (!tamperRes.ok) expect(tamperRes.code).toBe("SHA256_MISMATCH");
  });

  it("auto-disables in-app updates on flatpak, msix, steam, itch, homebrew, deb, rpm, and aur with zero network calls", async () => {
    const cases: readonly {
      expected: ManagedDistributionChannel;
      env: Record<string, string | undefined>;
      exists?: (p: string) => boolean;
      execPath?: string;
      platform?: NodeJS.Platform;
      windowsStore?: boolean;
    }[] = [
      { expected: "flatpak", env: { FLATPAK_ID: "app.astranavi.Desktop" } },
      { expected: "msix", env: {}, windowsStore: true, platform: "win32" },
      { expected: "msix", env: {}, execPath: "C:\\Program Files\\WindowsApps\\AstraNavi\\Astra.exe", platform: "win32" },
      { expected: "steam", env: { SteamAppId: "3141590" } },
      { expected: "itch", env: { BUTLER_INSTALL: "1" } },
      {
        expected: "homebrew",
        env: {},
        platform: "darwin",
        execPath: "/opt/homebrew/Caskroom/astra-navi-desktop/1.0.0/Astra.app/Contents/MacOS/Astra",
      },
      {
        expected: "deb",
        env: {},
        platform: "linux",
        execPath: "/opt/Astra Navi Desktop/astra-navi-desktop",
        exists: (p) => p === "/var/lib/dpkg/info/astra-navi-desktop.list",
      },
      {
        expected: "rpm",
        env: {},
        platform: "linux",
        exists: (p) => p === "/usr/share/astra-navi-desktop/.rpm-managed",
      },
      {
        expected: "aur",
        env: {},
        platform: "linux",
        exists: (p) => p === "/usr/share/astra-navi-desktop/.aur-managed",
      },
    ];

    for (const tc of cases) {
      const detected = detectManagedDistributionChannel(tc.env, tc.exists ?? (() => false), {
        ...(tc.execPath ? { execPath: tc.execPath } : {}),
        ...(tc.platform ? { platform: tc.platform } : {}),
        ...(tc.windowsStore !== undefined ? { windowsStore: tc.windowsStore } : {}),
      });
      expect(detected).toBe(tc.expected);

      const fetchSpy = vi.fn();
      const ghRes = await checkGithubReleaseUpdate({
        currentVersion: "1.0.0",
        env: tc.env,
        exists: tc.exists ?? (() => false),
        ...(tc.execPath ? { execPath: tc.execPath } : {}),
        ...(tc.platform ? { platform: tc.platform } : {}),
        ...(tc.windowsStore !== undefined ? { windowsStore: tc.windowsStore } : {}),
        fetchImpl: fetchSpy as unknown as typeof fetch,
      });
      expect(ghRes.status).toBe("disabled");

      const signedRes = await checkSignedRuntimeUpdate({
        currentVersion: "1.0.0",
        env: tc.env,
        exists: tc.exists ?? (() => false),
        ...(tc.execPath ? { execPath: tc.execPath } : {}),
        ...(tc.platform ? { platform: tc.platform } : {}),
        ...(tc.windowsStore !== undefined ? { windowsStore: tc.windowsStore } : {}),
        fetchImpl: fetchSpy as unknown as typeof fetch,
      });
      expect(signedRes.status).toBe("disabled");
      expect(signedRes.managedChannel).toBe(tc.expected);
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  });
});

describe("P4-6b: Dual-Verified Delta Auto-Updater, UpdateInhibitors & 2-Crash Rollback", () => {
  const NOW = Date.parse("2026-12-08T12:00:00.000Z");

  it("enforces dual verification (Ed25519 + OS native signature), defers restarts under all 4 inhibitor types, and supports 2-crash-in-15s rollback", async () => {
    const { publicKeyPem, privateKeyPem } = makeEd25519KeyPair();
    const root = await makeTempDir("astra-p4-updater-");
    const dataDir = join(root, "data");
    const stagingDir = join(root, "cache-updates");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const enc = new EncryptedStore({ dataDir, passphrase: "p4-updater-passphrase" });

    const installerBytes = Buffer.from("signed-delta-installer-v1.1.0", "utf8");
    const blockmapBytes = Buffer.from("delta-blockmap-v1.1.0", "utf8");
    const artifact: SignedRuntimeArtifact = {
      kind: "app",
      id: "astra-linux-x64-delta",
      version: "1.1.0",
      platform: "linux",
      arch: "x64",
      format: "AppImage",
      url: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/Astra-1.1.0.AppImage",
      sha256: computeSha256Hex(installerBytes),
      deltaFromVersion: "1.0.0",
      blockmapUrl:
        "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/Astra-1.1.0.AppImage.blockmap",
      blockmapSha256: computeSha256Hex(blockmapBytes),
      osSignaturePolicy: "ed25519-only",
    };
    const manifest = signRuntimeManifest(
      makeBaseManifest({ sequenceNumber: 20, appVersion: "1.1.0", artifacts: [artifact] }),
      privateKeyPem,
    );

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("runtime-manifest.json")) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (url.endsWith(".blockmap")) {
        return new Response(blockmapBytes, { status: 200 });
      }
      return new Response(installerBytes, { status: 200 });
    }) as unknown as typeof fetch;

    const launchMock = vi.fn();
    const deferredReadyMock = vi.fn();
    const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();

    const handle = registerAutoUpdater({
      currentVersion: "1.0.0",
      previousStableVersion: "0.9.9",
      encryptedStore: enc,
      stagingDir,
      dataDir,
      platform: "linux",
      arch: "x64",
      env: {},
      exists: () => false,
      trustedPublicKeysPem: [publicKeyPem],
      nowMs: () => NOW,
      fetchImpl,
      launchInstallerAndQuit: launchMock,
      onDeferredRestartReady: deferredReadyMock,
      registerIpcHandle: (ch, fn) => {
        ipcHandlers.set(ch, fn);
      },
    });
    expect(ipcHandlers.has("updater:status")).toBe(true);
    expect(ipcHandlers.has("updater:check")).toBe(true);
    expect(ipcHandlers.has("updater:restart")).toBe(true);

    // Check + stage verified delta update
    const check = await handle.checkForUpdate();
    expect(check.status).toBe("update-available");
    const staged = await handle.controller.stageUpdate();
    expect(staged.ok).toBe(true);
    if (staged.ok) {
      expect(staged.staged.isDelta).toBe(true);
      expect(staged.staged.blockmapVerified).toBe(true);
      expect(staged.staged.osSignature.ok).toBe(true);
      expect(staged.floor?.sequenceNumber).toBe(20);
      // Staged is not installed yet.
      expect(staged.floor?.minInstalledVersion).toBe("1.0.0");
    }

    // Acquire ALL 4 inhibitor types and verify restart is strictly deferred!
    const kinds: UpdateInhibitorKind[] = [
      "voice-session",
      "call-hushing",
      "game-mode",
      "mission-active",
    ];
    const leases = kinds.map((k) => handle.acquireInhibitor(k, `active-${k}`));

    const deferredRes = await handle.requestRestartForUpdate();
    expect(deferredRes.status).toBe("deferred");
    if (deferredRes.status === "deferred") {
      expect(deferredRes.activeInhibitors).toHaveLength(4);
    }
    expect(launchMock).not.toHaveBeenCalled();

    // Releasing 3 of 4 still keeps restart deferred!
    leases[0]?.release();
    leases[1]?.release();
    leases[2]?.release();
    expect(deferredReadyMock).not.toHaveBeenCalled();
    expect((await handle.requestRestartForUpdate()).status).toBe("deferred");
    expect(launchMock).not.toHaveBeenCalled();

    // Releasing the last inhibitor fires onDeferredRestartReady and allows restart
    leases[3]?.release();
    expect(deferredReadyMock).toHaveBeenCalledTimes(1);

    const restartRes = await handle.requestRestartForUpdate();
    expect(restartRes.status).toBe("restarting");
    expect(launchMock).toHaveBeenCalledTimes(1);

    // Reject staging when OS native signature verification fails (and delete staged file!)
    const badOsUpdater = new AutoUpdaterController({
      currentVersion: "1.0.0",
      encryptedStore: enc,
      stagingDir: join(root, "cache-bad-sig"),
      dataDir,
      platform: "linux",
      arch: "x64",
      env: {},
      exists: () => false,
      trustedPublicKeysPem: [publicKeyPem],
      nowMs: () => NOW,
      fetchImpl,
      osSignatureVerifier: async () => ({
        ok: false,
        verifier: "authenticode",
        reason: "Untrusted publisher",
      }),
    });
    const manifestNext = signRuntimeManifest(
      makeBaseManifest({ sequenceNumber: 21, appVersion: "1.1.1", artifacts: [artifact] }),
      privateKeyPem,
    );
    const badStage = await badOsUpdater.stageUpdate(manifestNext);
    expect(badStage.ok).toBe(false);
    if (!badStage.ok) expect(badStage.code).toBe("OS_SIGNATURE_FAILED");
    badOsUpdater.dispose();
    handle.dispose();
  });

  it("verifies Windows Authenticode (+ publisher + timestamp) and macOS codesign (+ TeamID) native signature hooks", async () => {
    const winArt: SignedRuntimeArtifact = {
      kind: "app",
      id: "astra-win-x64",
      version: "1.1.0",
      platform: "win32",
      arch: "x64",
      url: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/Setup.exe",
      sha256: "a".repeat(64),
      osSignaturePolicy: "authenticode",
      publisherName: "CN=Astra Navi Publisher",
    };

    // Valid Windows Authenticode with RFC 3161 timestamp & matching publisher
    const winOk = await verifyOsNativeSignature("C:\\staging\\Setup.exe", winArt, {
      platform: "win32",
      runExecFile: (_file, _args, _opts, cb) => {
        cb(
          null,
          JSON.stringify({
            Status: "Valid",
            Subject: "CN=Astra Navi Publisher, O=Astra Navi",
            HasTimestamp: true,
          }),
          "",
        );
      },
    });
    expect(winOk.ok).toBe(true);
    expect(winOk.timestamped).toBe(true);

    // Wrong publisher -> fail closed!
    const winWrongPub = await verifyOsNativeSignature("C:\\staging\\Setup.exe", winArt, {
      platform: "win32",
      runExecFile: (_file, _args, _opts, cb) => {
        cb(
          null,
          JSON.stringify({ Status: "Valid", Subject: "CN=Evil Corp", HasTimestamp: true }),
          "",
        );
      },
    });
    expect(winWrongPub.ok).toBe(false);

    // Missing RFC 3161 timestamp -> fail closed!
    const winNoTsa = await verifyOsNativeSignature("C:\\staging\\Setup.exe", winArt, {
      platform: "win32",
      runExecFile: (_file, _args, _opts, cb) => {
        cb(
          null,
          JSON.stringify({
            Status: "Valid",
            Subject: "CN=Astra Navi Publisher",
            HasTimestamp: false,
          }),
          "",
        );
      },
    });
    expect(winNoTsa.ok).toBe(false);

    // macOS codesign --verify --deep --strict + TeamIdentifier check
    const macArt: SignedRuntimeArtifact = {
      kind: "app",
      id: "astra-mac-arm64",
      version: "1.1.0",
      platform: "darwin",
      arch: "arm64",
      url: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/Astra.dmg",
      sha256: "a".repeat(64),
      osSignaturePolicy: "codesign-notarized",
      appleTeamId: "ABCD123456",
    };
    const macOk = await verifyOsNativeSignature("/tmp/Astra.app", macArt, {
      platform: "darwin",
      runExecFile: (_file, args, _opts, cb) => {
        if (args.includes("--verify")) cb(null, "", "");
        else cb(null, "", "Authority=Developer ID Application: Astra\nTeamIdentifier=ABCD123456\n");
      },
    });
    expect(macOk.ok).toBe(true);
    expect(macOk.teamId).toBe("ABCD123456");

    const macWrongTeam = await verifyOsNativeSignature("/tmp/Astra.app", macArt, {
      platform: "darwin",
      runExecFile: (_file, args, _opts, cb) => {
        if (args.includes("--verify")) cb(null, "", "");
        else cb(null, "", "TeamIdentifier=ZZZZ999999\n");
      },
    });
    expect(macWrongTeam.ok).toBe(false);
  });

  it("offers automatic rollback strictly after 2 crashes within 15s and resets after healthy boot", () => {
    expect(CRASH_ROLLBACK_THRESHOLD).toBe(2);
    expect(CRASH_ROLLBACK_WINDOW_MS).toBe(15_000);

    let clock = 1_000_000;
    const tracker = new BootCrashTracker({ nowMs: () => clock });

    // Boot 1 starts at t = 0
    const b1 = tracker.recordBootAttempt({ version: "1.1.0", previousStableVersion: "1.0.0" });
    expect(b1.rollbackRecommended).toBe(false);
    expect(b1.consecutiveRapidCrashes).toBe(0);

    // Crash 1 -> Boot 2 starts 5s later (<= 15s)
    clock += 5_000;
    const b2 = tracker.recordBootAttempt({ version: "1.1.0" });
    expect(b2.rollbackRecommended).toBe(false);
    expect(b2.consecutiveRapidCrashes).toBe(1);

    // Crash 2 -> Boot 3 starts 6s later (<= 15s) -> triggers rollback offer!
    clock += 6_000;
    const b3 = tracker.recordBootAttempt({ version: "1.1.0" });
    expect(b3.rollbackRecommended).toBe(true);
    expect(b3.consecutiveRapidCrashes).toBe(2);
    expect(b3.previousStableVersion).toBe("1.0.0");
    expect(b3.reason).toMatch(/2 crashes within 15s/i);

    // Marking boot healthy clears crash streak
    tracker.markBootHealthy();
    expect(tracker.shouldOfferRollback().rollbackRecommended).toBe(false);
    expect(tracker.shouldOfferRollback().consecutiveRapidCrashes).toBe(0);
  });
});

describe("P4-6b: Explicit-Consent Verified wasmtimeProvisioner & doctorFix wasmtime-runtime Audit", () => {
  const NOW = Date.parse("2026-12-08T12:00:00.000Z");

  it("enforces zero hidden background downloads and rejects managedDir inside sealed dataDir", async () => {
    expect(WASMTIME_PROVISIONER_AUTO_DOWNLOAD_ON_BOOT).toBe(false);

    const { publicKeyPem, privateKeyPem } = makeEd25519KeyPair();
    const root = await makeTempDir("astra-p4-wt-consent-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });

    const manifest = signRuntimeManifest(makeBaseManifest(), privateKeyPem);
    const fetchSpy = vi.fn();

    // Missing explicit consent -> ZERO network calls, immediate CONSENT_REQUIRED
    const denied = await provisionWasmtime({
      explicitUserConsent: false,
      signedManifest: manifest,
      trustedPublicKeysPem: [publicKeyPem],
      dataDir,
      managedDir: join(root, "runtimes"),
      fetchImpl: fetchSpy as unknown as typeof fetch,
      nowMs: () => NOW,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe("CONSENT_REQUIRED");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Managed dir inside sealed dataDir -> refused fail-closed!
    await expect(
      resolveManagedWasmtimeDir({
        dataDir,
        managedDir: join(dataDir, "runtimes", "wasmtime"),
      }),
    ).rejects.toThrow(/inside sealed dataDir/i);
  });

  it("rejects ZipSlip path traversal, symlink entries, and tampered binaries; provisions clean verified ZIP/TAR.GZ outside dataDir", async () => {
    // Direct ZipSlip path validator tests
    expect(validateArchiveEntryPath("../escape").ok).toBe(false);
    expect(validateArchiveEntryPath("a/../../escape").ok).toBe(false);
    expect(validateArchiveEntryPath("/etc/passwd").ok).toBe(false);
    expect(validateArchiveEntryPath("C:\\Windows\\evil.exe").ok).toBe(false);
    expect(validateArchiveEntryPath("wasmtime-v46/wasmtime").ok).toBe(true);

    const fakeBin = Buffer.from("#!/bin/sh\necho 'wasmtime 46.0.0 (abc1234 2026-12-01)'\n", "utf8");
    const fakeBinSha = computeSha256Hex(fakeBin);

    // 1. ZipSlip ZIP rejected fail-closed!
    const zipSlipBuf = buildTestZip([
      { name: "wasmtime-v46/wasmtime", data: fakeBin },
      { name: "../../.bashrc", data: Buffer.from("pwned") },
    ]);
    const slipRes = extractWasmtimeFromZip(zipSlipBuf);
    expect(slipRes.ok).toBe(false);
    if (!slipRes.ok) expect(slipRes.code).toBe("ZIP_SLIP_REFUSED");

    // 2. Symlink entry in ZIP rejected fail-closed!
    const zipSymlinkBuf = buildTestZip([
      { name: "wasmtime-v46/wasmtime", data: Buffer.from("/etc/passwd"), unixMode: 0o120777 },
    ]);
    const zipSymRes = extractWasmtimeFromZip(zipSymlinkBuf);
    expect(zipSymRes.ok).toBe(false);
    if (!zipSymRes.ok) expect(zipSymRes.code).toBe("ARCHIVE_SYMLINK_REFUSED");

    // 3. Symlink entry in TAR rejected fail-closed!
    const tarSymlinkBuf = buildTestTar([
      { name: "wasmtime-v46/wasmtime", typeFlag: "2", linkName: "/bin/sh" },
    ]);
    const tarSymRes = extractWasmtimeFromTar(tarSymlinkBuf);
    expect(tarSymRes.ok).toBe(false);
    if (!tarSymRes.ok) expect(tarSymRes.code).toBe("ARCHIVE_SYMLINK_REFUSED");

    // 4. End-to-end verified provisioning from signed TAR.GZ with explicit consent
    const { publicKeyPem, privateKeyPem } = makeEd25519KeyPair();
    const root = await makeTempDir("astra-p4-wt-ok-");
    const dataDir = join(root, "data");
    const managedDir = join(root, "cache", "runtimes", "wasmtime");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });

    const cleanTarGz = gzipSync(
      buildTestTar([{ name: "wasmtime-v46.0.0-x86_64-linux/wasmtime", data: fakeBin }]),
    );
    const cleanTarGzSha = computeSha256Hex(cleanTarGz);

    const wtArtifact: SignedRuntimeArtifact = {
      kind: "wasmtime",
      id: "wasmtime-46-linux-x64",
      version: "46.0.0",
      platform: "linux",
      arch: "x64",
      format: "tar.gz",
      url: "https://github.com/bytecodealliance/wasmtime/releases/download/v46.0.0/wasmtime-v46.0.0-x86_64-linux.tar.gz",
      sha256: cleanTarGzSha,
      extractedBinaryPath: "wasmtime-v46.0.0-x86_64-linux/wasmtime",
      extractedBinarySha256: fakeBinSha,
      osSignaturePolicy: "ed25519-only",
    };
    const manifest = signRuntimeManifest(
      makeBaseManifest({ artifacts: [wtArtifact] }),
      privateKeyPem,
    );

    const provisioned = await provisionWasmtime({
      explicitUserConsent: true,
      signedManifest: manifest,
      trustedPublicKeysPem: [publicKeyPem],
      platform: "linux",
      arch: "x64",
      dataDir,
      managedDir,
      nowMs: () => NOW,
      fetchImpl: vi.fn(async () => new Response(cleanTarGz, { status: 200 })) as unknown as typeof fetch,
      runExecFile: (_file, _args, _opts, cb) => {
        cb(null, "wasmtime 46.0.0 (abc1234 2026-12-01)\n", "");
      },
    });

    expect(provisioned.ok).toBe(true);
    if (provisioned.ok) {
      expect(provisioned.binaryPath.startsWith(managedDir)).toBe(true);
      expect(provisioned.binaryPath.startsWith(dataDir)).toBe(false);
      expect(provisioned.binarySha256).toBe(fakeBinSha);
      expect(provisioned.locatorResult?.wasi03Supported).toBe(true);
      expect(provisioned.locatorResult?.checksumVerified).toBe(true);
    }

    // 5. Tampered extracted binary hash (archive matches, extracted binary does not) -> rejected!
    const badBinManifest = signRuntimeManifest(
      makeBaseManifest({
        artifacts: [{ ...wtArtifact, extractedBinarySha256: "f".repeat(64) }],
      }),
      privateKeyPem,
    );
    const badBinRes = await provisionWasmtime({
      explicitUserConsent: true,
      signedManifest: badBinManifest,
      trustedPublicKeysPem: [publicKeyPem],
      platform: "linux",
      arch: "x64",
      dataDir,
      managedDir: join(root, "cache", "runtimes", "wasmtime-bad"),
      nowMs: () => NOW,
      fetchImpl: vi.fn(async () => new Response(cleanTarGz, { status: 200 })) as unknown as typeof fetch,
    });
    expect(badBinRes.ok).toBe(false);
    if (!badBinRes.ok) expect(badBinRes.code).toBe("BINARY_SHA256_MISMATCH");
  });

  it("audits wasmtime-runtime read-only in doctorFix (WASI 0.3 ok, WASI 0.2 warn, pin mismatch error, never auto-fixing or downloading)", async () => {
    expect(DOCTOR_FORBIDDEN_FIX_TARGETS).toContain(UPDATE_FLOOR_SEALED_FILE);
    expect(DOCTOR_FORBIDDEN_FIX_TARGETS).toContain("wasmtimePins");

    const root = await makeTempDir("astra-p4-doc-wt-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await chmod(dataDir, 0o700);

    const binPath = join(root, "wasmtime");
    const binBytes = Buffer.from("synthetic-wasmtime-binary", "utf8");
    const binSha = computeSha256Hex(binBytes);
    await writeFile(binPath, binBytes);

    const baseDocOpts = {
      dataDir,
      homeDir: root,
      controlSocketPath: join(root, "none.sock"),
      serviceUnitPath: join(root, "none.service"),
      hardwareProfilePath: join(root, "none-hw.json"),
    };

    // 1. WASI 0.3 + matching SHA-256 pin -> ok
    const okRep = await runDoctor({
      ...baseDocOpts,
      wasmtime: {
        explicitPath: binPath,
        expectedSha256: binSha,
        runExecFile: (_f, _a, _o, cb) => cb(null, "wasmtime 46.0.0 (abc1234 2026-12-01)\n", ""),
      },
    });
    const okFinding = okRep.findings.find((f) => f.id === "wasmtime-runtime");
    expect(okFinding?.severity).toBe("ok");
    expect(okFinding?.fixable).toBe(false);
    expect(okFinding?.summary).toContain("46.0.0");
    expect(okFinding?.summary).toContain("wasi-0.3");

    // 2. WASI 0.2 only (v30.0.0) -> warn, read-only (fixable: false)
    const warnRep = await runDoctor({
      ...baseDocOpts,
      fix: true,
      wasmtime: {
        explicitPath: binPath,
        expectedSha256: binSha,
        runExecFile: (_f, _a, _o, cb) => cb(null, "wasmtime 30.0.0 (abc1234 2025-02-01)\n", ""),
      },
    });
    const warnFinding = warnRep.findings.find((f) => f.id === "wasmtime-runtime");
    expect(warnFinding?.severity).toBe("warn");
    expect(warnFinding?.fixable).toBe(false);
    expect(warnFinding?.fixed).toBe(false);

    // 3. SHA-256 pin mismatch even under fix: true -> error, fail-closed, untouched binary!
    const errRep = await runDoctor({
      ...baseDocOpts,
      fix: true,
      wasmtime: {
        explicitPath: binPath,
        expectedSha256: "0".repeat(64),
        runExecFile: (_f, _a, _o, cb) => cb(null, "wasmtime 46.0.0 (abc1234 2026-12-01)\n", ""),
      },
    });
    const errFinding = errRep.findings.find((f) => f.id === "wasmtime-runtime");
    expect(errFinding?.severity).toBe("error");
    expect(errFinding?.fixable).toBe(false);
    expect(errFinding?.fixed).toBe(false);
    expect(await readFile(binPath)).toEqual(binBytes);

    // 4. Optional Wasmtime absent -> ok, read-only
    const absentRep = await runDoctor({
      ...baseDocOpts,
      wasmtime: {
        env: { PATH: "" },
        isRegularFile: () => false,
      },
    });
    const absentFinding = absentRep.findings.find((f) => f.id === "wasmtime-runtime");
    expect(absentFinding?.severity).toBe("ok");
    expect(absentFinding?.fixable).toBe(false);
  });
});

describe("P4-6b: Packaging, macOS Notarization, TCC Info.plist, Azure Artifact Signing & Release Workflow Contracts", () => {
  it("validates electron-builder.yml canonical appId, mac.extendInfo TCC keys, darwin-hands exclusions, and win.azureSignOptions", async () => {
    const raw = await readFile(join(ROOT, "electron-builder.yml"), "utf8");

    // Canonical unified appId
    expect(raw).toMatch(/^appId:\s*app\.astranavi\.Desktop$/m);

    // macOS TCC Info.plist usage descriptions
    expect(raw).toContain("extendInfo:");
    expect(raw).toContain("NSAudioCaptureUsageDescription:");
    expect(raw).toContain("NSMicrophoneUsageDescription:");
    expect(raw).toContain("NSCameraUsageDescription:");
    expect(raw).toContain("NSAppleEventsUsageDescription:");

    // Exclude darwin-hands Swift source/test/build trees from extraResources
    expect(raw).toContain('"!darwin-hands-native/Sources/**"');
    expect(raw).toContain('"!darwin-hands-native/Tests/**"');
    expect(raw).toContain('"!darwin-hands-native/.build/**"');

    // Windows Azure Artifact Signing + update code signature verification
    expect(raw).toContain("verifyUpdateCodeSignature: true");
    expect(raw).toContain("azureSignOptions:");
    expect(raw).toContain("AZURE_CODE_SIGNING_ENDPOINT");
    expect(raw).toContain("AZURE_CODE_SIGNING_CERT_PROFILE");
    expect(raw).toContain("AZURE_CODE_SIGNING_ACCOUNT");
    expect(raw).toContain("AZURE_CODE_SIGNING_PUBLISHER");
    expect(raw).toContain("http://timestamp.acs.microsoft.com");

    // macOS electron-builder requires icon PNG dimensions >= 512x512 (IHDR width/height at bytes 16..24)
    const iconPng = await readFile(join(ROOT, "assets", "icon.png"));
    expect(iconPng.readUInt32BE(16)).toBeGreaterThanOrEqual(512);
    expect(iconPng.readUInt32BE(20)).toBeGreaterThanOrEqual(512);
  });

  it("validates .github/workflows/release.yml package-macos, win-arm64 NativeAOT leg, and dry-run fallback", async () => {
    const raw = await readFile(join(ROOT, ".github", "workflows", "release.yml"), "utf8");

    // win-arm64 NativeAOT leg alongside win-x64
    expect(raw).toContain("rid: win-x64");
    expect(raw).toContain("rid: win-arm64");
    expect(raw).toContain("win-hands-native-win-arm64");

    // package-macos job on macos-15 with arm64 + x64 matrix, darwin-hands signing/notarization, and dry-run fallback
    expect(raw).toMatch(/\n {2}package-macos:\n/);
    expect(raw).toContain("runs-on: macos-15");
    expect(raw).toContain("arch: [arm64, x64]");
    expect(raw).toContain("hands/darwin-hands-native/bin/darwin-hands");
    expect(raw).toContain("codesign --verify --deep --strict");
    expect(raw).toContain("xcrun stapler validate");
    expect(raw).toContain("ASTRA_NAVI_MAC_UNSIGNED_DRAFT");
    expect(raw).toContain("require_macos_signing");
    expect(raw).toContain("package-macos]");
    expect(raw).toContain("-name '*.dmg'");

    // Confirm real YAML structural validity via Python PyYAML (skipped locally without it;
    // CI=true on Linux must provide python3-yaml).
    if (PY_YAML.run) {
      PY_YAML.require();
      const check = await execFileAsync("python3", [
        "-c",
        [
          "import yaml, sys",
          "b = yaml.safe_load(open(sys.argv[1]))",
          "r = yaml.safe_load(open(sys.argv[2]))",
          "assert b['appId'] == 'app.astranavi.Desktop'",
          "assert 'NSAudioCaptureUsageDescription' in b['mac']['extendInfo']",
          "assert b['win']['verifyUpdateCodeSignature'] is True",
          "assert 'azureSignOptions' in b['win']",
          "assert 'package-macos' in r['jobs']",
          "assert r['jobs']['package-macos']['runs-on'] == 'macos-15'",
          "assert r['jobs']['package-macos']['strategy']['matrix']['arch'] == ['arm64', 'x64']",
          "rids = [m['rid'] for m in r['jobs']['win-hands-native']['strategy']['matrix']['include']]",
          "assert 'win-x64' in rids and 'win-arm64' in rids",
          "print('YAML_OK')",
        ].join("\n"),
        join(ROOT, "electron-builder.yml"),
        join(ROOT, ".github", "workflows", "release.yml"),
      ]);
      expect(check.stdout.trim()).toBe("YAML_OK");
    }
  });

  it("supports --platform mac (--arch arm64 and --arch x64) in scripts/package-release.ts --dry-run", async () => {
    for (const arch of ["arm64", "x64"] as const) {
      const { stdout } = await execFileAsync(process.execPath, [
        join(ROOT, "scripts", "package-release.ts"),
        "--platform",
        "mac",
        "--arch",
        arch,
        "--dry-run",
      ]);
      const plan = JSON.parse(stdout) as {
        platform: string;
        arch: string;
        outputs: string[];
      };
      expect(plan.platform).toBe("mac");
      expect(plan.arch).toBe(arch);
      expect(plan.outputs.some((o) => o.endsWith(`-${arch}.dmg`))).toBe(true);
      expect(plan.outputs.some((o) => o.endsWith(`-${arch}-mac.zip`))).toBe(true);
    }
  });

  it("sanitizes electron-builder.yml via buildEffectiveElectronBuilderConfig, supports --rpm in --dry-run, and configures release.yml Linux deps + NODE_OPTIONS", async () => {
    const rawBuilder = await readFile(join(ROOT, "electron-builder.yml"), "utf8");

    // (a) Stripping win.azureSignOptions removes the block cleanly while keeping win.target, win.icon, mac.extendInfo intact
    const stripped = buildEffectiveElectronBuilderConfig(rawBuilder, {
      stripAzureSignOptions: true,
      disableMacNotarize: false,
    });
    expect(stripped).not.toContain("azureSignOptions");
    expect(stripped).not.toContain("AZURE_CODE_SIGNING_ENDPOINT");
    expect(stripped).toContain("icon: assets/icon.ico");
    expect(stripped).toContain("verifyUpdateCodeSignature: true");
    expect(stripped).toContain("notarize: true");
    expect(stripped).toContain("NSAudioCaptureUsageDescription:");
    expect(stripped).toContain("nsis:");

    // (b) Disabling mac.notarize flips only mac.notarize to false
    const unsignedMac = buildEffectiveElectronBuilderConfig(rawBuilder, {
      stripAzureSignOptions: true,
      disableMacNotarize: true,
    });
    expect(unsignedMac).not.toContain("azureSignOptions");
    expect(unsignedMac).toContain("notarize: false");
    expect(unsignedMac).not.toContain("notarize: true");
    expect(unsignedMac).toContain("NSAudioCaptureUsageDescription:");

    if (PY_YAML.run) {
      PY_YAML.require();
      const tmp = await makeTempDir("astra-eb-effective-");
      const strippedFile = join(tmp, "stripped.yml");
      const unsignedMacFile = join(tmp, "unsigned-mac.yml");
      await writeFile(strippedFile, stripped, "utf8");
      await writeFile(unsignedMacFile, unsignedMac, "utf8");
      const pyRes = await execFileAsync("python3", [
        "-c",
        [
          "import yaml, sys",
          "s = yaml.safe_load(open(sys.argv[1]))",
          "m = yaml.safe_load(open(sys.argv[2]))",
          "assert 'azureSignOptions' not in s['win']",
          "assert s['win']['target'] == ['nsis', 'portable']",
          "assert s['win']['icon'] == 'assets/icon.ico'",
          "assert s['mac']['notarize'] is True",
          "assert 'NSAudioCaptureUsageDescription' in s['mac']['extendInfo']",
          "assert 'azureSignOptions' not in m['win']",
          "assert m['mac']['notarize'] is False",
          "assert 'NSAudioCaptureUsageDescription' in m['mac']['extendInfo']",
          "print('EFFECTIVE_YAML_OK')",
        ].join("\n"),
        strippedFile,
        unsignedMacFile,
      ]);
      expect(pyRes.stdout.trim()).toBe("EFFECTIVE_YAML_OK");
    }

    // (c) --platform linux --arch arm64 --rpm --dry-run includes .rpm
    const { stdout: rpmDryOut } = await execFileAsync(process.execPath, [
      join(ROOT, "scripts", "package-release.ts"),
      "--platform",
      "linux",
      "--arch",
      "arm64",
      "--rpm",
      "--dry-run",
    ]);
    const rpmPlan = JSON.parse(rpmDryOut) as {
      platform: string;
      arch: string;
      outputs: string[];
    };
    expect(rpmPlan.platform).toBe("linux");
    expect(rpmPlan.arch).toBe("arm64");
    expect(rpmPlan.outputs.some((o) => o.endsWith(".rpm"))).toBe(true);
    expect(rpmPlan.outputs.some((o) => o.endsWith(".AppImage"))).toBe(true);
    expect(rpmPlan.outputs.some((o) => o.endsWith(".deb"))).toBe(true);

    // (d) .github/workflows/release.yml sets NODE_OPTIONS=4096, installs Linux test CLI tools, and uses --rpm
    const releaseRaw = await readFile(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
    expect(releaseRaw).toContain('NODE_OPTIONS: "--max-old-space-size=4096"');
    expect(releaseRaw).toContain("bubblewrap");
    expect(releaseRaw).toContain("luajit");
    expect(releaseRaw).toContain("python3-dbus");
    expect(releaseRaw).toContain("python3-gi");
    expect(releaseRaw).toContain("python3-yaml");
    expect(releaseRaw).toContain("kernel.apparmor_restrict_unprivileged_userns=0");
    expect(releaseRaw).toContain("--rpm --checksums");
    expect(releaseRaw).not.toContain(
      'npx --yes electron-builder --config electron-builder.yml --publish never --linux rpm',
    );
  });

  it("documents 2026 Azure Artifact Signing ($9.99/mo), macOS notarization + separate arm64/x64 DMGs, and SignedRuntimeManifest in DISTRIBUTION_PLAYBOOK.md", async () => {
    const doc = await readFile(join(ROOT, "docs", "DISTRIBUTION_PLAYBOOK.md"), "utf8");
    expect(doc).toContain("Azure Artifact Signing");
    expect(doc).toContain("$9.99/month");
    expect(doc).toContain("United States and Canada");
    expect(doc).toContain("app.astranavi.Desktop");
    expect(doc).toContain("SignedRuntimeManifest");
    expect(doc).toContain("update-floor.enc");
    expect(doc).toContain("NSAudioCaptureUsageDescription");
    expect(doc).toContain("arm64");
    expect(doc).toContain("x64");
  });
});
