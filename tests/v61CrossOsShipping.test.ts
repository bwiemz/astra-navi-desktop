import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildEffectiveElectronBuilderConfig,
  buildMacDeepSignCommands,
  generateMacDeltaFeedFromFiles,
} from "../scripts/package-release.ts";
import {
  parseSha256Sums,
  updateWingetManifests,
} from "../scripts/update-winget-manifest.mjs";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  applyBinaryDeltaPatch,
  createBinaryDeltaPatch,
  generateMacDeltaFeed,
  signMacDeltaPackage,
  SignedUpdater,
  verifyMacDeltaFeed,
  type DeltaFallbackAuditEvent,
} from "../src/core/signedUpdater.ts";
import {
  detectManagedDistributionChannel,
  IN_APP_UPDATE_DISABLED_CHANNELS,
} from "../src/core/updateCheck.ts";
import { testLimit } from "./helpers/testLimit.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "..");

const tempDirs: string[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((done) => srv.close(() => done()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = "astra-v61-ship-"): Promise<string> {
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

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function startLocalAssetServer(
  routes: Readonly<Record<string, { status?: number; body: Buffer }>>,
): Promise<{ baseUrl: string; hits: string[] }> {
  const hits: string[] = [];
  const srv = createServer((req, res) => {
    const path = req.url ?? "/";
    hits.push(path);
    const entry = routes[path];
    if (!entry) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(entry.status ?? 200, { "Content-Type": "application/octet-stream" });
    res.end(entry.body);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    srv.once("error", rejectListen);
    srv.listen(0, "127.0.0.1", () => resolveListen());
  });
  openServers.push(srv);
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind local test server");
  return { baseUrl: `http://127.0.0.1:${addr.port}`, hits };
}

describe("Phase v6.1 Track 2: Cross-OS Signed Shipping Closure", () => {
  const NOW = Date.parse("2026-12-10T12:00:00.000Z");

  it("generates Squirrel.Mac BinaryDelta feed, applies verified delta cleanly, and auto-falls back to verified full .zip on corrupt/forged delta", async () => {
    const tmp = await makeTempDir("astra-v61-mac-delta-");
    const dataDir = join(tmp, "data");
    const stagingDir = join(tmp, "staging");
    const recoveryDir = join(tmp, "recovery");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });

    const { publicKeyPem, privateKeyPem } = makeEd25519KeyPair();
    const { privateKeyPem: roguePrivateKeyPem } = makeEd25519KeyPair();

    const baseZip = Buffer.from(`PK\x03\x04ASTRA_MAC_APP_V1_0_0_${"A".repeat(4096)}`, "utf8");
    const targetZip = Buffer.from(`PK\x03\x04ASTRA_MAC_APP_V1_1_0_${"A".repeat(3000)}${"B".repeat(1096)}`, "utf8");
    const baseZipPath = join(tmp, "Astra-1.0.0-arm64-mac.zip");
    const targetZipPath = join(tmp, "Astra-1.1.0-arm64-mac.zip");
    const deltaOutPath = join(tmp, "Astra-1.0.0-to-1.1.0-arm64.delta");
    const feedOutPath = join(tmp, "mac-delta-feed-arm64.json");
    await writeFile(baseZipPath, baseZip);
    await writeFile(targetZipPath, targetZip);

    const deltaUrl =
      "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/Astra-1.0.0-to-1.1.0-arm64.delta";
    const fullZipUrl =
      "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/Astra-1.1.0-arm64-mac.zip";

    const generated = await generateMacDeltaFeedFromFiles({
      version: "1.1.0",
      arch: "arm64",
      sequenceNumber: 25,
      fullZipPath: targetZipPath,
      fullZipUrl,
      previousZipPath: baseZipPath,
      previousVersion: "1.0.0",
      deltaUrl,
      deltaOutPath,
      feedOutPath,
      privateKeyPem,
      releaseNotes: "v1.1.0 signed delta release",
    });
    expect(generated.deltaWrittenPath).toBe(deltaOutPath);
    expect(generated.feedWrittenPath).toBe(feedOutPath);
    expect(existsSync(deltaOutPath)).toBe(true);
    expect(existsSync(feedOutPath)).toBe(true);

    const feedCheck = verifyMacDeltaFeed(generated.feed, {
      trustedPublicKeysPem: [publicKeyPem],
      currentVersion: "1.0.0",
      nowMs: () => Date.now(),
    });
    expect(feedCheck.ok).toBe(true);

    const validDeltaBytes = await readFile(deltaOutPath);
    const patchCheck = applyBinaryDeltaPatch(baseZip, validDeltaBytes);
    expect(patchCheck.ok).toBe(true);
    if (patchCheck.ok) {
      expect(patchCheck.targetBytes.equals(targetZip)).toBe(true);
    }

    // Also route simulated HTTPS GitHub URLs to a real local HTTP server so downloadPinnedArtifact runs real fetch I/O.
    const validDelta = createBinaryDeltaPatch(baseZip, targetZip);
    const validDeltaSig = signMacDeltaPackage(validDelta, privateKeyPem);
    const corruptedDelta = Buffer.from(validDelta);
    corruptedDelta[corruptedDelta.length - 1] = (corruptedDelta[corruptedDelta.length - 1] ?? 0) ^ 0xff;

    const server = await startLocalAssetServer({
      "/valid.delta": { body: validDelta },
      "/corrupt.delta": { body: corruptedDelta },
      "/full.zip": { body: targetZip },
      "/tampered-full.zip": { body: Buffer.from("TAMPERED_FULL_ZIP_PAYLOAD", "utf8") },
    });

    const routeFetch = (deltaRoute: string, zipRoute: string): typeof fetch =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        const localUrl = href.endsWith(".delta")
          ? `${server.baseUrl}${deltaRoute}`
          : `${server.baseUrl}${zipRoute}`;
        const realRes = await fetch(localUrl, init);
        const payload = await realRes.arrayBuffer();
        return new Response(payload, {
          status: realRes.status,
          headers: realRes.headers,
        });
      }) as typeof fetch;

    const enc = new EncryptedStore({
      dataDir,
      passphrase: "v61-mac-delta-test-passphrase",
    });

    const makeFeed = (overrides?: { deltaSignature?: string }) =>
      generateMacDeltaFeed({
        version: "1.1.0",
        arch: "arm64",
        sequenceNumber: 25,
        issuedAt: "2026-12-08T00:00:00.000Z",
        expiresAt: "2026-12-22T00:00:00.000Z",
        fullZipUrl,
        fullZipSha256: sha256Hex(targetZip),
        fullZipSizeBytes: targetZip.byteLength,
        deltas: [
          {
            fromVersion: "1.0.0",
            deltaUrl,
            deltaSha256: sha256Hex(validDelta),
            deltaSizeBytes: validDelta.byteLength,
            deltaSignature: overrides?.deltaSignature ?? validDeltaSig,
          },
        ],
        privateKeyPem,
      });

    // 1. Happy path: verified signed .delta applies directly without needing full .zip download!
    const audits: DeltaFallbackAuditEvent[] = [];
    const updaterOk = new SignedUpdater({
      encryptedStore: enc,
      currentVersion: "1.0.0",
      trustedPublicKeysPem: [publicKeyPem],
      stagingDir,
      externalRecoveryDir: recoveryDir,
      platform: "darwin",
      arch: "arm64",
      nowMs: () => NOW,
      fetchImpl: routeFetch("/valid.delta", "/full.zip"),
      onDeltaFallbackAudit: (ev) => audits.push(ev),
    });
    const okRes = await updaterOk.stageMacBinaryDeltaUpdate({
      rawFeed: makeFeed(),
      baseArchiveBytes: baseZip,
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.usedDelta).toBe(true);
      expect(okRes.fallbackTriggered).toBe(false);
      expect(okRes.fallbackAudit).toBeNull();
      expect((await readFile(okRes.staged.artifactPath)).equals(targetZip)).toBe(true);
    }
    expect(audits).toHaveLength(0);

    // 2. Corrupted .delta SHA-256 -> automatically falls back to verified full .zip + emits audit event!
    const updaterCorruptHash = new SignedUpdater({
      encryptedStore: enc,
      currentVersion: "1.0.0",
      trustedPublicKeysPem: [publicKeyPem],
      stagingDir,
      externalRecoveryDir: recoveryDir,
      platform: "darwin",
      arch: "arm64",
      nowMs: () => NOW,
      fetchImpl: routeFetch("/corrupt.delta", "/full.zip"),
      onDeltaFallbackAudit: (ev) => audits.push(ev),
    });
    const fallbackShaRes = await updaterCorruptHash.stageMacBinaryDeltaUpdate({
      rawFeed: makeFeed(),
      baseArchiveBytes: baseZip,
    });
    expect(fallbackShaRes.ok).toBe(true);
    if (fallbackShaRes.ok) {
      expect(fallbackShaRes.usedDelta).toBe(false);
      expect(fallbackShaRes.fallbackTriggered).toBe(true);
      expect(fallbackShaRes.fallbackAudit?.failureStage).toBe("delta-sha256");
      expect(fallbackShaRes.fallbackAudit?.fallbackSucceeded).toBe(true);
      expect((await readFile(fallbackShaRes.staged.artifactPath)).equals(targetZip)).toBe(true);
    }

    // 3. Forged .delta Ed25519 signature -> automatically falls back to verified full .zip!
    const rogueDeltaSig = signMacDeltaPackage(validDelta, roguePrivateKeyPem);
    const fallbackSigRes = await updaterCorruptHash.stageMacBinaryDeltaUpdate({
      rawFeed: makeFeed({ deltaSignature: rogueDeltaSig }),
      baseArchiveBytes: baseZip,
      deltaBytes: validDelta,
    });
    expect(fallbackSigRes.ok).toBe(true);
    if (fallbackSigRes.ok) {
      expect(fallbackSigRes.usedDelta).toBe(false);
      expect(fallbackSigRes.fallbackTriggered).toBe(true);
      expect(fallbackSigRes.fallbackAudit?.failureStage).toBe("delta-signature");
      expect(fallbackSigRes.fallbackAudit?.fallbackSucceeded).toBe(true);
    }

    // 4. Patch-apply integrity failure (wrong installed base archive) -> auto-falls back to full .zip!
    const fallbackPatchRes = await updaterCorruptHash.stageMacBinaryDeltaUpdate({
      rawFeed: makeFeed(),
      baseArchiveBytes: Buffer.from("MISMATCHED_INSTALLED_BASE_ARCHIVE", "utf8"),
      deltaBytes: validDelta,
    });
    expect(fallbackPatchRes.ok).toBe(true);
    if (fallbackPatchRes.ok) {
      expect(fallbackPatchRes.usedDelta).toBe(false);
      expect(fallbackPatchRes.fallbackTriggered).toBe(true);
      expect(fallbackPatchRes.fallbackAudit?.failureStage).toBe("delta-patch-apply");
      expect(fallbackPatchRes.fallbackAudit?.fallbackSucceeded).toBe(true);
    }

    // 5. Double-tamper fail-closed: BOTH .delta AND full .zip tampered -> refuses staging!
    const stagingFailClosed = join(tmp, "staging-fail-closed");
    const updaterBothTampered = new SignedUpdater({
      encryptedStore: enc,
      currentVersion: "1.0.0",
      trustedPublicKeysPem: [publicKeyPem],
      stagingDir: stagingFailClosed,
      externalRecoveryDir: recoveryDir,
      platform: "darwin",
      arch: "arm64",
      nowMs: () => NOW,
      fetchImpl: routeFetch("/corrupt.delta", "/tampered-full.zip"),
      onDeltaFallbackAudit: (ev) => audits.push(ev),
    });
    const doubleFailRes = await updaterBothTampered.stageMacBinaryDeltaUpdate({
      rawFeed: makeFeed(),
      baseArchiveBytes: baseZip,
    });
    expect(doubleFailRes.ok).toBe(false);
    if (!doubleFailRes.ok) {
      expect(doubleFailRes.code).toBe("FULL_ZIP_SHA256_MISMATCH");
      expect(doubleFailRes.fallbackTriggered).toBe(true);
      expect(doubleFailRes.fallbackAudit?.fallbackSucceeded).toBe(false);
    }
    expect(existsSync(stagingFailClosed)).toBe(false);
    expect(audits.length).toBeGreaterThanOrEqual(4);

    const status = await updaterBothTampered.getStatus();
    expect(status.deltaFallbackCount).toBeGreaterThanOrEqual(4);
    expect(status.lastDeltaFallback?.fallbackSucceeded).toBe(false);
  }, testLimit(30_000));

  it("generates valid WinGet 1.6.0 manifests matching package.json version & exact SHA-256 hashes and passes verify-packaging-manifests", async () => {
    const tmpRepo = await makeTempDir("astra-v61-winget-");
    // Stage minimal repo view needed by verify-packaging-manifests.mjs
    await cp(join(ROOT, "package.json"), join(tmpRepo, "package.json"));
    await cp(join(ROOT, "electron-builder.yml"), join(tmpRepo, "electron-builder.yml"));
    await mkdir(join(tmpRepo, ".github", "workflows"), { recursive: true });
    await cp(
      join(ROOT, ".github", "workflows", "release.yml"),
      join(tmpRepo, ".github", "workflows", "release.yml"),
    );
    await cp(join(ROOT, "packaging"), join(tmpRepo, "packaging"), { recursive: true });

    const pkg = JSON.parse(await readFile(join(tmpRepo, "package.json"), "utf8")) as {
      version: string;
    };
    const x64NsisHash = "a".repeat(64);
    const arm64NsisHash = "b".repeat(64);
    const x64MsixHash = "c".repeat(64);
    const arm64MsixHash = "d".repeat(64);
    const checksumsPath = join(tmpRepo, "SHA256SUMS-windows.txt");
    const checksumsText = [
      `${x64NsisHash}  Astra Navi Desktop Setup ${pkg.version}.exe`,
      `${arm64NsisHash}  Astra Navi Desktop Setup ${pkg.version}-arm64.exe`,
      `${x64MsixHash}  AstraNaviDesktop_1.0.0.0_x64.msix`,
      `${arm64MsixHash}  AstraNaviDesktop_1.0.0.0_arm64.msix`,
      "",
    ].join("\n");
    await writeFile(checksumsPath, checksumsText, "utf8");

    const parsed = parseSha256Sums(checksumsText);
    expect(parsed.size).toBe(4);

    // Run real CLI script end-to-end
    const { stdout } = await execFileAsync(process.execPath, [
      join(ROOT, "scripts", "update-winget-manifest.mjs"),
      "--root",
      tmpRepo,
      "--checksums",
      checksumsPath,
      "--require-all-hashes",
      "--json",
    ]);
    const cliResult = JSON.parse(stdout) as {
      ok: boolean;
      version: string;
      writtenFiles: string[];
    };
    expect(cliResult.ok).toBe(true);
    expect(cliResult.version).toBe(pkg.version);
    expect(cliResult.writtenFiles).toHaveLength(3);

    const installerYml = await readFile(
      join(tmpRepo, "packaging", "winget", "AstraNavi.Desktop.installer.yaml"),
      "utf8",
    );
    expect(installerYml).toContain(`PackageVersion: ${pkg.version}`);
    expect(installerYml).toContain(`InstallerSha256: ${x64NsisHash.toUpperCase()}`);
    expect(installerYml).toContain(`InstallerSha256: ${arm64NsisHash.toUpperCase()}`);
    expect(installerYml).toContain(`InstallerSha256: ${x64MsixHash.toUpperCase()}`);
    expect(installerYml).toContain(`InstallerSha256: ${arm64MsixHash.toUpperCase()}`);

    const { stdout: manifestStdout } = await execFileAsync("node", [
      join(ROOT, "scripts", "verify-packaging-manifests.mjs"),
      "--root",
      tmpRepo,
      "--json",
    ]);
    const manifestReport = JSON.parse(manifestStdout) as {
      ok: boolean;
      passed: number;
      total: number;
    };
    expect(manifestReport.ok).toBe(true);
    expect(manifestReport.passed).toBe(manifestReport.total);

    // Malformed SHA-256 must fail closed
    await expect(
      updateWingetManifests({
        rootDir: tmpRepo,
        x64NsisSha256: "not-a-valid-sha256",
        dryRun: true,
      }),
    ).rejects.toThrow(/Invalid SHA-256/i);
  }, testLimit(30_000));

  it("enforces Windows Azure HSM/MSIX hooks, macOS deterministic deep signing commands, and Linux distro gating parity", async () => {
    const builderRaw = await readFile(join(ROOT, "electron-builder.yml"), "utf8");
    expect(builderRaw).toContain("appx:");
    expect(builderRaw).toContain("identityName: app.astranavi.Desktop");
    expect(builderRaw).toContain("signingHashAlgorithms:");

    const stripped = buildEffectiveElectronBuilderConfig(builderRaw, {
      stripAzureSignOptions: true,
      disableMacNotarize: true,
    });
    expect(stripped).not.toContain("AZURE_CODE_SIGNING_PUBLISHER");
    expect(stripped).not.toContain("azureSignOptions");
    expect(stripped).toContain("identityName: app.astranavi.Desktop");

    const signPs1 = await readFile(join(ROOT, "scripts", "sign-windows.ps1"), "utf8");
    expect(signPs1).toContain("fips140Level3Hsm");
    expect(signPs1).toContain("ExcludeCredentials");
    expect(signPs1).toContain("dist\\*.msix");
    expect(signPs1).toContain("dist\\*.msixbundle");

    const macCmds = buildMacDeepSignCommands({
      signIdentity: "Developer ID Application: Astra Navi (TEAM123456)",
      darwinHandsPath: "hands/darwin-hands-native/bin/darwin-hands",
      appBundlePath: "dist/mac-arm64/Astra Navi Desktop.app",
      dmgPath: "dist/Astra Navi Desktop-1.0.0-beta.3-arm64.dmg",
    });
    expect(macCmds.signDarwinHands).toContain("--options");
    expect(macCmds.signDarwinHands).toContain("runtime");
    expect(macCmds.signDarwinHands).toContain("--timestamp");
    expect(macCmds.verifyAppBundle).toContain("--deep");
    expect(macCmds.verifyAppBundle).toContain("--strict");
    expect(macCmds.assessGatekeeper[0]).toBe("spctl");
    expect(macCmds.validateStapler).toContain("stapler");

    const releaseYml = await readFile(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
    expect(releaseYml).toContain("update-winget-manifests:");
    expect(releaseYml).toContain("scripts/update-winget-manifest.mjs");
    expect(releaseYml).toContain("spctl --assess --type execute");

    // Verify Linux/Storefront managed channels auto-disable in-app updates cleanly
    expect(
      detectManagedDistributionChannel({ FLATPAK_ID: "app.astranavi.Desktop" }, () => false, {
        platform: "linux",
      }),
    ).toBe("flatpak");
    expect(
      detectManagedDistributionChannel(
        { PACKAGE_FAMILY_NAME: "app.astranavi.Desktop_abc123" },
        () => false,
        { platform: "win32" },
      ),
    ).toBe("msix");
    for (const ch of ["flatpak", "msix", "steam", "itch", "homebrew", "deb", "rpm", "aur"] as const) {
      expect(IN_APP_UPDATE_DISABLED_CHANNELS.has(ch)).toBe(true);
    }
  });

  it("aborts ANDELTA1 gzip-bomb payloads via bounded gunzipSync maxOutputLength and falls back to verified full .zip", async () => {
    const tmp = await makeTempDir("astra-v61-gzip-bomb-");
    const dataDir = join(tmp, "data");
    const stagingDir = join(tmp, "staging");
    const recoveryDir = join(tmp, "recovery");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });

    const { publicKeyPem, privateKeyPem } = makeEd25519KeyPair();
    const baseZip = Buffer.from("ASTRA_BASE_ARCHIVE_V1_0_0", "utf8");
    const targetZip = Buffer.from("ASTRA_TARGET_ZIP_V1_1_0", "utf8");

    // Craft a ~64 MiB zero-filled gzip bomb inside an ANDELTA1 header claiming targetLen = 16
    const bombGzip = gzipSync(Buffer.alloc(64 * 1024 * 1024));
    const header = Buffer.alloc(8 + 32 + 32 + 4);
    Buffer.from("ANDELTA1", "ascii").copy(header, 0);
    createHash("sha256").update(baseZip).digest().copy(header, 8);
    createHash("sha256").update(targetZip).digest().copy(header, 40);
    header.writeUInt32LE(16, 72);
    const bombDelta = Buffer.concat([header, bombGzip]);

    const rssBefore = process.memoryUsage().rss;
    const directRes = applyBinaryDeltaPatch(baseZip, bombDelta);
    const rssDeltaMiB = (process.memoryUsage().rss - rssBefore) / (1024 * 1024);

    expect(directRes.ok).toBe(false);
    if (!directRes.ok) {
      expect(directRes.code).toBe("DELTA_DECOMPRESS_LIMIT");
    }
    expect(rssDeltaMiB).toBeLessThan(16);

    // Even if signed by a trusted key, SignedUpdater aborts decompression and falls back to full .zip!
    const enc = new EncryptedStore({
      dataDir,
      passphrase: "v61-gzip-bomb-fallback-pass",
    });
    const feed = generateMacDeltaFeed({
      version: "1.1.0",
      arch: "arm64",
      sequenceNumber: 26,
      issuedAt: "2026-12-08T00:00:00.000Z",
      expiresAt: "2026-12-22T00:00:00.000Z",
      fullZipUrl:
        "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/Astra-1.1.0-arm64-mac.zip",
      fullZipSha256: sha256Hex(targetZip),
      fullZipSizeBytes: targetZip.byteLength,
      deltas: [
        {
          fromVersion: "1.0.0",
          deltaUrl:
            "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/Astra-1.0.0-to-1.1.0-arm64.delta",
          deltaSha256: sha256Hex(bombDelta),
          deltaSizeBytes: bombDelta.byteLength,
          deltaSignature: signMacDeltaPackage(bombDelta, privateKeyPem),
        },
      ],
      privateKeyPem,
    });

    const updater = new SignedUpdater({
      encryptedStore: enc,
      currentVersion: "1.0.0",
      trustedPublicKeysPem: [publicKeyPem],
      stagingDir,
      externalRecoveryDir: recoveryDir,
      platform: "darwin",
      arch: "arm64",
      nowMs: () => NOW,
    });
    const res = await updater.stageMacBinaryDeltaUpdate({
      rawFeed: feed,
      baseArchiveBytes: baseZip,
      deltaBytes: bombDelta,
      fullZipBytes: targetZip,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.usedDelta).toBe(false);
      expect(res.fallbackTriggered).toBe(true);
      expect(res.fallbackAudit?.failureStage).toBe("delta-patch-apply");
      expect(res.fallbackAudit?.failureCode).toBe("DELTA_DECOMPRESS_LIMIT");
      expect((await readFile(res.staged.artifactPath)).equals(targetZip)).toBe(true);
    }
  });
});
