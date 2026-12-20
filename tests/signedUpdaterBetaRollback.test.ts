import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  computeSha256Hex,
  signRuntimeManifest,
  type UnsignedSignedRuntimeManifest,
} from "../src/core/signedRuntimeManifest.ts";
import {
  SignedUpdater,
  UPDATER_STATE_SEALED_FILE,
  resolveChannelManifestUrl,
  type RollbackEvent,
} from "../src/core/signedUpdater.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function makeRig() {
  const root = await mkdtemp(join(tmpdir(), "astra-signed-updater-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const stagingDir = join(root, "staging");
  const key = randomBytes(32);
  const enc = () => new EncryptedStore({ dataDir, key });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return { root, dataDir, stagingDir, enc, pubPem, privPem };
}

function makeManifest(opts: {
  version: string;
  seq: number;
  bytes: Buffer;
  privPem: string;
  now?: number;
}) {
  const now = opts.now ?? Date.now();
  const unsigned: UnsignedSignedRuntimeManifest = {
    schemaVersion: 1,
    sequenceNumber: opts.seq,
    issuedAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
    appVersion: opts.version,
    tag: `v${opts.version}`,
    releaseUrl: `https://github.com/bwiemz/astra-navi-desktop/releases/tag/v${opts.version}`,
    minCompanionProtocolVersion: 2,
    artifacts: [
      {
        kind: "app",
        id: `astra-linux-x64-${opts.version}`,
        version: opts.version,
        platform: "linux",
        arch: "x64",
        format: "AppImage",
        url: `https://github.com/bwiemz/astra-navi-desktop/releases/download/v${opts.version}/astra-${opts.version}.AppImage`,
        sha256: computeSha256Hex(opts.bytes),
        sizeBytes: opts.bytes.byteLength,
        osSignaturePolicy: "ed25519-only",
      },
    ],
  };
  return signRuntimeManifest(unsigned, opts.privPem);
}

describe("SignedUpdater beta channel, sealed state, and automatic boot-health rollback", () => {
  it("switches between stable and beta channels sealed in updater-state.enc with zero cold-boot network", async () => {
    const rig = await makeRig();
    expect(resolveChannelManifestUrl("beta")).toContain("/beta/");
    expect(resolveChannelManifestUrl("stable")).toContain("/latest/download/");

    const updater = new SignedUpdater({
      encryptedStore: rig.enc(),
      currentVersion: "1.0.0-beta.2",
      trustedPublicKeysPem: [rig.pubPem],
      stagingDir: rig.stagingDir,
      platform: "linux",
      arch: "x64",
      env: {},
      exists: () => false,
    });

    const coldBoot = await updater.recordBootStartup();
    expect(coldBoot.action).toBe("healthy-no-pending");
    expect(existsSync(join(rig.dataDir, UPDATER_STATE_SEALED_FILE))).toBe(false);

    const betaStatus = await updater.setChannel("beta");
    expect(betaStatus.channel).toBe("beta");
    expect(existsSync(join(rig.dataDir, UPDATER_STATE_SEALED_FILE))).toBe(true);
    expect(existsSync(join(rig.dataDir, "updater-state.json"))).toBe(false);

    const rawBytes = await readFile(join(rig.dataDir, UPDATER_STATE_SEALED_FILE), "utf8");
    const envelope = JSON.parse(rawBytes) as { alg?: string; context?: string };
    expect(envelope.alg).toBe("aes-256-gcm");
    expect(envelope.context).toBe(UPDATER_STATE_SEALED_FILE);
    expect(rawBytes).not.toContain("1.0.0-beta.2");

    // Survives reload
    const reloaded = new SignedUpdater({
      encryptedStore: rig.enc(),
      currentVersion: "1.0.0-beta.2",
      trustedPublicKeysPem: [rig.pubPem],
      stagingDir: rig.stagingDir,
      platform: "linux",
      arch: "x64",
      env: {},
      exists: () => false,
    });
    expect((await reloaded.getStatus()).channel).toBe("beta");
  });

  it("respects storefront/package-manager disablement (flatpak, steam, msix) and rejects tampered manifests/artifacts", async () => {
    const rig = await makeRig();
    const bytes = Buffer.from("#!/bin/sh\necho beta3\n", "utf8");
    const manifest = makeManifest({
      version: "1.1.0-beta.1",
      seq: 5,
      bytes,
      privPem: rig.privPem,
    });

    const steamUpdater = new SignedUpdater({
      encryptedStore: rig.enc(),
      currentVersion: "1.0.0-beta.2",
      trustedPublicKeysPem: [rig.pubPem],
      stagingDir: rig.stagingDir,
      platform: "linux",
      arch: "x64",
      env: { SteamAppId: "123456" },
      exists: () => false,
    });
    expect(steamUpdater.isDisabledByDistribution()).toBe(true);
    const checkDisabled = await steamUpdater.checkForUpdate();
    expect(checkDisabled.ok && checkDisabled.status === "disabled").toBe(true);

    const standalone = new SignedUpdater({
      encryptedStore: rig.enc(),
      currentVersion: "1.0.0-beta.2",
      trustedPublicKeysPem: [rig.pubPem],
      stagingDir: rig.stagingDir,
      platform: "linux",
      arch: "x64",
      env: {},
      exists: () => false,
    });

    // Reject prerelease on stable channel before switching to beta.
    const stableReject = await standalone.stageManifestUpdate({
      rawManifest: manifest,
      artifactBytes: bytes,
    });
    expect(stableReject.ok).toBe(false);
    if (!stableReject.ok) expect(stableReject.code).toBe("PRERELEASE_BLOCKED_ON_STABLE");

    await standalone.setChannel("beta");

    const tamperedSig = await standalone.stageManifestUpdate({
      rawManifest: { ...manifest, tag: "v9.9.9" },
      artifactBytes: bytes,
    });
    expect(tamperedSig.ok).toBe(false);
    if (!tamperedSig.ok) expect(tamperedSig.code).toBe("SIGNATURE_FAILED");

    const tamperedBytes = await standalone.stageManifestUpdate({
      rawManifest: manifest,
      artifactBytes: Buffer.from("corrupted-bytes", "utf8"),
    });
    expect(tamperedBytes.ok).toBe(false);
    if (!tamperedBytes.ok) expect(tamperedBytes.code).toBe("SHA256_MISMATCH");

    // Same-version manifest (not newer than currentVersion) must fail closed on stage.
    const sameVerManifest = makeManifest({
      version: "1.0.0-beta.2",
      seq: 6,
      bytes,
      privPem: rig.privPem,
    });
    const sameVerRes = await standalone.stageManifestUpdate({
      rawManifest: sameVerManifest,
      artifactBytes: bytes,
    });
    expect(sameVerRes.ok).toBe(false);
    if (!sameVerRes.ok) expect(sameVerRes.code).toBe("ALREADY_UP_TO_DATE");
  });

  it("automatically rolls back to previousVersion after 2 failed boots, quarantines the broken version, and logs a structured RollbackEvent", async () => {
    const rig = await makeRig();
    const prevPath = join(rig.root, "astra-1.0.0-beta.2.AppImage");
    await writeFile(prevPath, "v1", "utf8");
    const v2Bytes = Buffer.from("#!/bin/sh\necho broken-v2\n", "utf8");
    const manifest = makeManifest({
      version: "2.0.0-beta.1",
      seq: 10,
      bytes: v2Bytes,
      privPem: rig.privPem,
    });

    let activePath = prevPath;
    const rollbacks: RollbackEvent[] = [];
    const makeUpdater = () =>
      new SignedUpdater({
        encryptedStore: rig.enc(),
        currentVersion: "1.0.0-beta.2",
        currentArtifactPath: prevPath,
        trustedPublicKeysPem: [rig.pubPem],
        stagingDir: rig.stagingDir,
        platform: "linux",
        arch: "x64",
        env: {},
        exists: () => false,
        maxBootFailures: 2,
        applyArtifactHook: (staged) => {
          activePath = staged.artifactPath;
        },
        applyRollbackHook: (ev) => {
          rollbacks.push(ev);
          if (ev.rolledBackToArtifactPath) activePath = ev.rolledBackToArtifactPath;
        },
      });

    const u = makeUpdater();
    await u.setChannel("beta");
    const staged = await u.stageManifestUpdate({ rawManifest: manifest, artifactBytes: v2Bytes });
    expect(staged.ok).toBe(true);
    const activated = await u.activateStagedUpdate();
    expect(activated.ok).toBe(true);
    expect(activePath).not.toBe(prevPath);

    // Boot 1 crashes before markBootHealthy()
    const b1 = await makeUpdater().recordBootStartup();
    expect(b1.rolledBack).toBe(false);
    expect(b1.pendingBootAttempts).toBe(1);

    // Boot 2 crashes before markBootHealthy()
    const b2 = await makeUpdater().recordBootStartup();
    expect(b2.rolledBack).toBe(false);
    expect(b2.pendingBootAttempts).toBe(2);
    expect(b2.failedBootCount).toBe(1);

    // Boot 3 triggers automatic rollback + quarantine
    const b3 = await makeUpdater().recordBootStartup();
    expect(b3.action).toBe("rolled-back");
    expect(b3.rolledBack).toBe(true);
    expect(b3.currentVersion).toBe("1.0.0-beta.2");
    expect(b3.quarantinedVersion).toBe("2.0.0-beta.1");
    expect(activePath).toBe(prevPath);
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0]?.failedVersion).toBe("2.0.0-beta.1");
    expect(rollbacks[0]?.rolledBackToVersion).toBe("1.0.0-beta.2");

    const statusAfter = await makeUpdater().getStatus();
    expect(statusAfter.blockedVersions).toContain("2.0.0-beta.1");
    expect(statusAfter.rollbackCount).toBe(1);

    // Quarantined version cannot be re-staged in a boot loop!
    const retry = await makeUpdater().stageManifestUpdate({
      rawManifest: manifest,
      artifactBytes: v2Bytes,
    });
    expect(retry.ok).toBe(false);
    if (!retry.ok) expect(retry.code).toBe("VERSION_QUARANTINED");

    // Second manual rollback must NOT self-rollback or quarantine the healthy restored version!
    const doubleRollback = await makeUpdater().rollbackNow("Accidental second rollback");
    expect(doubleRollback.ok).toBe(false);
    const afterDouble = await makeUpdater().getStatus();
    expect(afterDouble.blockedVersions).toEqual(["2.0.0-beta.1"]);
    expect(afterDouble.currentVersion).toBe("1.0.0-beta.2");

    // TUF floor was NOT prematurely poisoned by rolled-back 2.0.0-beta.1, so legitimate
    // hotfix 1.0.1 (higher sequenceNumber) stages and activates cleanly!
    const hotfixBytes = Buffer.from("#!/bin/sh\necho hotfix-1.0.1\n", "utf8");
    const hotfixManifest = makeManifest({
      version: "1.0.1",
      seq: 11,
      bytes: hotfixBytes,
      privPem: rig.privPem,
    });
    const hotfixStage = await makeUpdater().stageManifestUpdate({
      rawManifest: hotfixManifest,
      artifactBytes: hotfixBytes,
    });
    expect(hotfixStage.ok).toBe(true);
    const hotfixAct = await makeUpdater().activateStagedUpdate();
    expect(hotfixAct.ok).toBe(true);
    const healthyHotfix = await makeUpdater().markBootHealthy();
    expect(healthyHotfix.currentVersion).toBe("1.0.1");
    expect(healthyHotfix.bootHealthy).toBe(true);
  });

  it("commits an activated update cleanly when markBootHealthy() succeeds", async () => {
    const rig = await makeRig();
    const v2Bytes = Buffer.from("#!/bin/sh\necho healthy-v2\n", "utf8");
    const manifest = makeManifest({
      version: "2.1.0",
      seq: 20,
      bytes: v2Bytes,
      privPem: rig.privPem,
    });

    const u = new SignedUpdater({
      encryptedStore: rig.enc(),
      currentVersion: "1.0.0-beta.2",
      trustedPublicKeysPem: [rig.pubPem],
      stagingDir: rig.stagingDir,
      platform: "linux",
      arch: "x64",
      env: {},
      exists: () => false,
    });
    expect((await u.stageManifestUpdate({ rawManifest: manifest, artifactBytes: v2Bytes })).ok).toBe(true);
    expect((await u.activateStagedUpdate()).ok).toBe(true);

    const boot = await u.recordBootStartup();
    expect(boot.action).toBe("boot-attempt-recorded");
    const healthyStatus = await u.markBootHealthy();
    expect(healthyStatus.bootHealthy).toBe(true);
    expect(healthyStatus.currentVersion).toBe("2.1.0");
    expect(healthyStatus.pendingActivationVersion).toBeNull();
    expect(healthyStatus.rollbackCount).toBe(0);
  });

  it("enforces distribution checks on activateStagedUpdate, rejects oversized manifest streams, and blocks prereleases on stable checkForUpdate", async () => {
    const rig = await makeRig();
    const v2Bytes = Buffer.from("#!/bin/sh\necho v2\n", "utf8");
    const stableManifest = makeManifest({
      version: "2.2.0",
      seq: 22,
      bytes: v2Bytes,
      privPem: rig.privPem,
    });
    const betaManifest = makeManifest({
      version: "2.3.0-beta.1",
      seq: 23,
      bytes: v2Bytes,
      privPem: rig.privPem,
    });

    // Stage on standalone, then verify activate fails closed when running under flatpak.
    const standalone = new SignedUpdater({
      encryptedStore: rig.enc(),
      currentVersion: "1.0.0-beta.2",
      trustedPublicKeysPem: [rig.pubPem],
      stagingDir: rig.stagingDir,
      platform: "linux",
      arch: "x64",
      env: {},
      exists: () => false,
    });
    expect((await standalone.stageManifestUpdate({ rawManifest: stableManifest, artifactBytes: v2Bytes })).ok).toBe(true);

    const flatpakOnActivate = new SignedUpdater({
      encryptedStore: rig.enc(),
      currentVersion: "1.0.0-beta.2",
      trustedPublicKeysPem: [rig.pubPem],
      stagingDir: rig.stagingDir,
      platform: "linux",
      arch: "x64",
      env: { FLATPAK_ID: "io.astranavi.Desktop" },
      exists: () => false,
    });
    const actBlocked = await flatpakOnActivate.activateStagedUpdate();
    expect(actBlocked.ok).toBe(false);
    if (!actBlocked.ok) expect(actBlocked.code).toBe("CHANNEL_DISABLED");

    // Stable checkForUpdate rejects prerelease manifest.
    const stableChecker = new SignedUpdater({
      encryptedStore: rig.enc(),
      currentVersion: "1.0.0-beta.2",
      trustedPublicKeysPem: [rig.pubPem],
      stagingDir: rig.stagingDir,
      platform: "linux",
      arch: "x64",
      env: {},
      exists: () => false,
      fetchImpl: async () => new Response(JSON.stringify(betaManifest), { status: 200 }),
    });
    const preCheck = await stableChecker.checkForUpdate();
    expect(preCheck.ok).toBe(false);
    if (!preCheck.ok) expect(preCheck.code).toBe("PRERELEASE_BLOCKED_ON_STABLE");

    // Streaming manifest cap rejects >256 KiB payload without unbounded buffering.
    const oversizedChecker = new SignedUpdater({
      encryptedStore: rig.enc(),
      currentVersion: "1.0.0-beta.2",
      trustedPublicKeysPem: [rig.pubPem],
      stagingDir: rig.stagingDir,
      platform: "linux",
      arch: "x64",
      env: {},
      exists: () => false,
      fetchImpl: async () =>
        new Response(new Uint8Array(300 * 1024), {
          status: 200,
          headers: { "content-length": String(300 * 1024) },
        }),
    });
    const oversizedRes = await oversizedChecker.checkForUpdate();
    expect(oversizedRes.ok).toBe(false);
    if (!oversizedRes.ok) expect(oversizedRes.code).toBe("MANIFEST_TOO_LARGE");
  });
});
