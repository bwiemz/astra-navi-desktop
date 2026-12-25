import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  computeRuntimeManifestSha256,
  MAX_MANIFEST_LIFETIME_MS,
  MAX_ROOT_MANIFEST_AGE_MS,
  signManifestTimestampAttestation,
  signRuntimeManifest,
  UpdateFloorStore,
  verifySignedRuntimeManifest,
  type UnsignedSignedRuntimeManifest,
} from "../src/core/signedRuntimeManifest.ts";
import {
  countersignRuntimeManifestTimestamp,
  renewRuntimeManifestFromExisting,
  selectPublishedReleaseTagsForRenewal,
  signChecksums,
} from "../scripts/sign-release.ts";

const ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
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

function makeManifest(overrides: Partial<UnsignedSignedRuntimeManifest> = {}): UnsignedSignedRuntimeManifest {
  const issuedAtMs = Date.parse("2026-12-01T00:00:00.000Z");
  return {
    schemaVersion: 1,
    sequenceNumber: 100,
    issuedAt: new Date(issuedAtMs).toISOString(),
    expiresAt: new Date(issuedAtMs + MAX_MANIFEST_LIFETIME_MS).toISOString(),
    appVersion: "1.0.0-beta.6",
    tag: "v1.0.0-beta.6",
    releaseUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.0.0-beta.6",
    minCompanionProtocolVersion: 1,
    rollbackFloor: 100,
    keyId: "release-test",
    artifacts: [
      {
        id: "app-linux-x64-appimage",
        kind: "app",
        version: "1.0.0-beta.6",
        platform: "linux",
        arch: "x64",
        format: "AppImage",
        url: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0-beta.6/Astra-Navi-Desktop-1.0.0-beta.6-x86_64.AppImage",
        sha256: "a".repeat(64),
        sizeBytes: 1024,
        osSignaturePolicy: "ed25519-only",
      },
    ],
    ...overrides,
  };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});

describe("Fourth look Wave 3: TUF bounds, key rotation, renewal workflow, Play disclosure & release gating", () => {
  it("3.1: enforces separate rootSequenceNumber anti-rollback floor and caps timestamp extension at 180 days", async () => {
    const rootKeys = makeEd25519KeyPair();
    const tsKeys = makeEd25519KeyPair();
    const dataDir = await makeTempDir("astra-fl4-w3-tuf-");
    const enc = new EncryptedStore({ dataDir, passphrase: "w3-tuf-passphrase" });

    const baseNow = Date.parse("2026-12-10T00:00:00.000Z");
    const floorStore = new UpdateFloorStore({ encryptedStore: enc, nowMs: () => baseNow });

    // Record newer root manifest (root seq = 200, version 1.0.0-beta.7)
    const newerUnsigned = makeManifest({
      sequenceNumber: 200,
      rollbackFloor: 200,
      appVersion: "1.0.0-beta.7",
      tag: "v1.0.0-beta.7",
      releaseUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.0.0-beta.7",
      issuedAt: new Date(baseNow - 60_000).toISOString(),
      expiresAt: new Date(baseNow - 60_000 + MAX_MANIFEST_LIFETIME_MS).toISOString(),
    });
    const newerSigned = signRuntimeManifest(newerUnsigned, rootKeys.privateKeyPem);
    const first = await floorStore.verifyAndRecordManifest(newerSigned, {
      trustedPublicKeysPem: [rootKeys.publicKeyPem],
      trustedTimestampPublicKeysPem: [tsKeys.publicKeyPem],
      nowMs: () => baseNow,
    });
    expect(first.ok).toBe(true);
    expect(first.floor?.rootSequenceNumber).toBe(200);

    // Compromised timestamp key tries to resurrect an older root manifest (root seq = 150)
    // with same version and a high timestamp sequenceNumber = 500 -> MUST FAIL CLOSED!
    const olderRootUnsigned = makeManifest({
      sequenceNumber: 150,
      rollbackFloor: 150,
      appVersion: "1.0.0-beta.7",
      tag: "v1.0.0-beta.7",
      releaseUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.0.0-beta.7",
      issuedAt: new Date(baseNow - 120_000).toISOString(),
      expiresAt: new Date(baseNow - 120_000 + MAX_MANIFEST_LIFETIME_MS).toISOString(),
    });
    const olderRootSigned = signRuntimeManifest(olderRootUnsigned, rootKeys.privateKeyPem);
    const highTs = signManifestTimestampAttestation(
      {
        schemaVersion: 1,
        manifestSha256: computeRuntimeManifestSha256(olderRootUnsigned),
        sequenceNumber: 500,
        issuedAt: new Date(baseNow + 1_000).toISOString(),
        expiresAt: new Date(baseNow + 1_000 + MAX_MANIFEST_LIFETIME_MS).toISOString(),
        keyId: "timestamp-compromised",
      },
      tsKeys.privateKeyPem,
    );
    const resurrected = await floorStore.verifyAndRecordManifest(
      { ...olderRootSigned, timestampAttestation: highTs },
      {
        trustedPublicKeysPem: [rootKeys.publicKeyPem],
        trustedTimestampPublicKeysPem: [tsKeys.publicKeyPem],
        nowMs: () => baseNow + 2_000,
      },
    );
    expect(resurrected.ok).toBe(false);
    if (!resurrected.ok) {
      expect(resurrected.code).toBe("SEQUENCE_ROLLBACK");
      expect(resurrected.reason).toMatch(/root floor 200/i);
    }

    // Timestamp key tries to keep a >180-day-old root manifest alive -> MUST FAIL CLOSED!
    const ancientIssuedMs = baseNow - MAX_ROOT_MANIFEST_AGE_MS - 24 * 60 * 60 * 1000;
    const ancientUnsigned = makeManifest({
      sequenceNumber: 201,
      rollbackFloor: 201,
      issuedAt: new Date(ancientIssuedMs).toISOString(),
      expiresAt: new Date(ancientIssuedMs + MAX_MANIFEST_LIFETIME_MS).toISOString(),
    });
    const ancientSigned = signRuntimeManifest(ancientUnsigned, rootKeys.privateKeyPem);
    const ancientTs = signManifestTimestampAttestation(
      {
        schemaVersion: 1,
        manifestSha256: computeRuntimeManifestSha256(ancientUnsigned),
        sequenceNumber: 600,
        issuedAt: new Date(baseNow).toISOString(),
        expiresAt: new Date(baseNow + MAX_MANIFEST_LIFETIME_MS).toISOString(),
      },
      tsKeys.privateKeyPem,
    );
    const ancientRes = verifySignedRuntimeManifest(
      { ...ancientSigned, timestampAttestation: ancientTs },
      {
        trustedPublicKeysPem: [rootKeys.publicKeyPem],
        trustedTimestampPublicKeysPem: [tsKeys.publicKeyPem],
        nowMs: () => baseNow + 1_000,
      },
    );
    expect(ancientRes.ok).toBe(false);
    if (!ancientRes.ok) {
      expect(ancientRes.code).toBe("MANIFEST_EXPIRED");
      expect(ancientRes.reason).toMatch(/180 days/i);
    }
  });

  it("3.2: falls back to valid unexpired root-signed base manifest when timestamp key was rotated to an unknown keyId", async () => {
    const rootKeys = makeEd25519KeyPair();
    const oldTsKeys = makeEd25519KeyPair();
    const newTsKeys = makeEd25519KeyPair();
    const now = Date.parse("2026-12-10T00:00:00.000Z");

    const baseUnsigned = makeManifest({
      sequenceNumber: 300,
      rollbackFloor: 300,
      issuedAt: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now - 60_000 + MAX_MANIFEST_LIFETIME_MS).toISOString(),
    });
    const baseSigned = signRuntimeManifest(baseUnsigned, rootKeys.privateKeyPem);
    const rotatedTs = signManifestTimestampAttestation(
      {
        schemaVersion: 1,
        manifestSha256: computeRuntimeManifestSha256(baseUnsigned),
        sequenceNumber: 310,
        issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + MAX_MANIFEST_LIFETIME_MS).toISOString(),
        keyId: "timestamp-rotated-newkey",
      },
      newTsKeys.privateKeyPem,
    );

    // Older app only trusts oldTsKeys, but the root-signed base manifest is STILL unexpired -> accepts base!
    const fallbackRes = verifySignedRuntimeManifest(
      { ...baseSigned, timestampAttestation: rotatedTs },
      {
        trustedPublicKeysPem: [rootKeys.publicKeyPem],
        trustedTimestampPublicKeysPem: [oldTsKeys.publicKeyPem],
        nowMs: () => now + 5_000,
      },
    );
    expect(fallbackRes.ok).toBe(true);
    if (fallbackRes.ok) {
      // Unverified rotated attestation must be stripped so the floor only records verified root seq 300.
      expect(fallbackRes.manifest.timestampAttestation).toBeUndefined();
      expect(fallbackRes.manifest.sequenceNumber).toBe(300);
    }

    // Once the base manifest IS expired, the unknown rotated timestamp key MUST fail closed!
    const afterExpiry = verifySignedRuntimeManifest(
      { ...baseSigned, timestampAttestation: rotatedTs },
      {
        trustedPublicKeysPem: [rootKeys.publicKeyPem],
        trustedTimestampPublicKeysPem: [oldTsKeys.publicKeyPem],
        nowMs: () => now + MAX_MANIFEST_LIFETIME_MS + 10_000,
      },
    );
    expect(afterExpiry.ok).toBe(false);
    if (!afterExpiry.ok) {
      expect(afterExpiry.code).toBe("SIGNATURE_FAILED");
    }

    const releasingDoc = await readFile(join(ROOT, "docs/RELEASING.md"), "utf8");
    expect(releasingDoc).toContain("DEFAULT_TRUSTED_TIMESTAMP_PUBLIC_KEYS_PEM");
    expect(releasingDoc).toContain("two-release overlap");
  });

  it("3.3, 3.4 & 3.5: selects both latest stable and newer beta, strips timestampAttestation on root renewal, and hardens renewal workflow", async () => {
    // 3.4: After 1.0.0 stable, a newer beta (1.1.0-beta.1) MUST renew BOTH v1.0.0 and v1.1.0-beta.1!
    expect(
      selectPublishedReleaseTagsForRenewal([
        { tag_name: "v1.0.0-beta.6", prerelease: true },
        { tag_name: "v1.0.0", prerelease: false },
        { tag_name: "v1.1.0-beta.1", prerelease: true },
        { tag_name: "v1.2.0-beta.1", prerelease: true, draft: true },
      ]),
    ).toEqual(["v1.0.0", "v1.1.0-beta.1"]);

    // When stable is newer than all betas, renew only stable.
    expect(
      selectPublishedReleaseTagsForRenewal([
        { tag_name: "v1.0.0-beta.6", prerelease: true },
        { tag_name: "v1.0.0", prerelease: false },
      ]),
    ).toEqual(["v1.0.0"]);

    // Pre-1.0 (betas only): renew highest published beta.
    expect(
      selectPublishedReleaseTagsForRenewal([
        { tag_name: "v1.0.0-beta.5", prerelease: true, draft: true },
        { tag_name: "v1.0.0-beta.6", prerelease: true },
      ]),
    ).toEqual(["v1.0.0-beta.6"]);

    // 3.5: Root-key renewal succeeds on a manifest that was already countersigned by the timestamp key!
    const rootKeys = makeEd25519KeyPair();
    const tsKeys = makeEd25519KeyPair();
    const dir = await makeTempDir("astra-fl4-w3-root-renew-");
    const checksumsPath = join(dir, "SHA256SUMS.txt");
    const manifestPath = join(dir, "runtime-manifest.json");
    const t0 = Date.parse("2026-12-01T00:00:00.000Z");

    const sumLine = `${"a".repeat(64)}  Astra-Navi-Desktop-1.0.0-beta.6-x86_64.AppImage\n`;
    await writeFile(checksumsPath, sumLine, "utf8");
    const sig = signChecksums(Buffer.from(sumLine, "utf8"), rootKeys.privateKeyPem);
    await writeFile(`${checksumsPath}.sig`, sig, "utf8");

    const baseSigned = signRuntimeManifest(
      makeManifest({
        sequenceNumber: 100,
        rollbackFloor: 100,
        issuedAt: new Date(t0).toISOString(),
        expiresAt: new Date(t0 + MAX_MANIFEST_LIFETIME_MS).toISOString(),
      }),
      rootKeys.privateKeyPem,
    );
    await writeFile(manifestPath, JSON.stringify(baseSigned, null, 2), "utf8");

    // Countersign with online timestamp key at t0 + 10 days.
    const tsRenewed = await countersignRuntimeManifestTimestamp({
      timestampPrivateKeyPem: tsKeys.privateKeyPem,
      expectedPublicKeyPem: rootKeys.publicKeyPem,
      expectedTimestampPublicKeyPem: tsKeys.publicKeyPem,
      manifestPath,
      checksumsPath,
      nowMs: t0 + 10 * 24 * 60 * 60 * 1000,
      sequenceNumber: 110,
    });
    await writeFile(manifestPath, JSON.stringify(tsRenewed, null, 2), "utf8");

    // Now renew with the ROOT key (no timestamp key supplied) -> MUST SUCCEED and bump past seq 110!
    const rootRenewed = await renewRuntimeManifestFromExisting({
      privateKeyPem: rootKeys.privateKeyPem,
      expectedPublicKeyPem: rootKeys.publicKeyPem,
      manifestPath,
      checksumsPath,
      nowMs: t0 + 20 * 24 * 60 * 60 * 1000,
    });
    expect(rootRenewed.sequenceNumber).toBeGreaterThan(110);
    expect(rootRenewed.timestampAttestation).toBeUndefined();

    // 3.3: Renewal workflow runs weekly, backs up before upload, restores on failure, and opens an issue on failure.
    const wf = await readFile(join(ROOT, ".github/workflows/renew-runtime-manifest.yml"), "utf8");
    expect(wf).toContain('cron: "0 6 * * 1"');
    expect(wf).toContain("resolve-release-tags");
    expect(wf).toContain("runtime-manifest.backup.json");
    expect(wf).toContain("issues: write");
    expect(wf).toContain("gh issue create");
  });

  it("3.6 & 3.7: discloses all presence telemetry fields across EN/JA/ZH + docs and gates Google Play upload after release checks", async () => {
    const enXml = await readFile(join(ROOT, "phone-app/res/values/strings.xml"), "utf8");
    expect(enXml).toContain("never anything about your Wi-Fi or router");
    expect(enXml).toContain("phone model");
    expect(enXml).toContain("whether your phone is unlocked");
    expect(enXml).toContain("never GPS coordinates");

    const jaXml = await readFile(join(ROOT, "phone-app/res/values-ja/strings.xml"), "utf8");
    expect(jaXml).toContain("Wi-Fi・ルーターに関する情報は一切送信せず");
    expect(jaXml).toContain("端末モデル名");
    expect(jaXml).toContain("ロック解除状態");

    const zhXml = await readFile(join(ROOT, "phone-app/res/values-zh/strings.xml"), "utf8");
    expect(zhXml).toContain("任何有关 Wi-Fi 或路由器的信息");
    expect(zhXml).toContain("手机型号");
    expect(zhXml).toContain("是否已解锁");

    const privacy = await readFile(join(ROOT, "docs/PRIVACY_POLICY.md"), "utf8");
    expect(privacy).toContain("phone manufacturer/model");
    expect(privacy).toContain("whether the phone is unlocked");
    expect(privacy).toContain("never a router's address or a hash of one");

    // The phone works out home or away itself; nothing that names his network leaves the app,
    // neither to the PC nor to the page the PC serves inside it.
    const station = join(ROOT, "phone-app/java/app/astranavi/station");
    const monitor = await readFile(join(station, "PresenceMonitorService.java"), "utf8");
    const sent = [...monitor.matchAll(/new JSONObject\(\)([\s\S]*?);/g)].flatMap(([, puts = ""]) =>
      [...puts.matchAll(/\.put\("(\w+)"/g)].map(([, key]) => key),
    );
    expect(new Set(sent)).toEqual(
      new Set(["state", "source", "deviceName", "timestamp", "immediate", "endpoint", "active", "unlocked"]),
    );
    expect(monitor).not.toMatch(/bssid/i);
    const main = await readFile(join(station, "MainActivity.java"), "utf8");
    const bridge = main.slice(main.indexOf("private final class Bridge {"));
    expect(bridge).not.toMatch(/KEY_PRESENCE_HOME/);
    for (const xml of [enXml, jaXml, zhXml]) expect(xml).not.toMatch(/bssid/i);

    // 3.7: Google Play upload is moved out of `android-apk` into `publish-google-play` gated by `draft-github-release`.
    const releaseYml = await readFile(join(ROOT, ".github/workflows/release.yml"), "utf8");
    const androidJobStart = releaseYml.indexOf("\n  android-apk:");
    const verifyPluginsStart = releaseYml.indexOf("\n  verify-plugins:", androidJobStart);
    expect(androidJobStart).toBeGreaterThan(-1);
    expect(verifyPluginsStart).toBeGreaterThan(androidJobStart);
    const androidJobBody = releaseYml.slice(androidJobStart, verifyPluginsStart);
    expect(androidJobBody).not.toContain("publish-google-play.mjs");

    const publishJobStart = releaseYml.indexOf("\n  publish-google-play:");
    expect(publishJobStart).toBeGreaterThan(verifyPluginsStart);
    const publishJobBody = releaseYml.slice(publishJobStart, releaseYml.indexOf("\n  update-winget-manifests:", publishJobStart));
    expect(publishJobBody).toContain("needs: [android-apk, verify-plugins, verify-packaging-manifests, draft-github-release]");
    expect(publishJobBody).toContain("scripts/publish-google-play.mjs");
  });
});
