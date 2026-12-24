import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BuildFixCowRegistry } from "../src/core/buildFixCowSandbox.ts";
import { CompanionStateStore } from "../src/core/companionState.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { IsolatedWorkspaceManager } from "../src/core/isolatedWorkspace.ts";
import { MissionControl } from "../src/core/missions.ts";
import {
  computeRuntimeManifestSha256,
  computeTimestampKeyId,
  MAX_ROOT_MANIFEST_AGE_MS,
  ROOT_MANIFEST_RENEWAL_WARNING_DAYS,
  signManifestTimestampAttestation,
  signRuntimeManifest,
  UpdateFloorStore,
  verifySignedRuntimeManifest,
  type UnsignedSignedRuntimeManifest,
} from "../src/core/signedRuntimeManifest.ts";
import { checkSignedRuntimeUpdate } from "../src/core/updateCheck.ts";
import { createOrchestrationRpcHandlers } from "../src/daemon/handlers/orchestrationRpcHandlers.ts";
import { createSubWorkerCowHandlers } from "../src/daemon/handlers/subWorkerCowHandlers.ts";
import { buildWingetManifestFiles, parseSha256Sums } from "../scripts/update-winget-manifest.mjs";
import {
  publicKeyFingerprint,
  signChecksums,
  signRuntimeManifestFromChecksums,
} from "../scripts/sign-release.ts";
import { testLimit } from "./helpers/testLimit.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function initGitRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(["init", "-b", "main"], dir);
  await git(["config", "user.name", "Astra Test"], dir);
  await git(["config", "user.email", "astra-test@local"], dir);
  await git(["config", "commit.gpgsign", "false"], dir);
  await git(["config", "core.autocrlf", "false"], dir);
}

function makeEd25519Pair(): { privatePem: string; publicPem: string } {
  const pair = generateKeyPairSync("ed25519");
  return {
    privatePem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function makeUnsignedManifest(opts: {
  appVersion: string;
  tag: string;
  sequenceNumber: number;
  issuedAt: string;
  expiresAt: string;
}): UnsignedSignedRuntimeManifest {
  return {
    schemaVersion: 1,
    sequenceNumber: opts.sequenceNumber,
    issuedAt: opts.issuedAt,
    expiresAt: opts.expiresAt,
    appVersion: opts.appVersion,
    tag: opts.tag,
    releaseUrl: `https://github.com/bwiemz/astra-navi-desktop/releases/tag/${opts.tag}`,
    minCompanionProtocolVersion: 1,
    minimumSafeVersion: opts.appVersion,
    rollbackFloor: opts.sequenceNumber,
    artifacts: [
      {
        kind: "app",
        id: `astra-navi-${opts.appVersion}-linux-x64`,
        version: opts.appVersion,
        platform: "linux",
        arch: "x64",
        format: "AppImage",
        url: `https://github.com/bwiemz/astra-navi-desktop/releases/download/${opts.tag}/Astra.Navi.Desktop-${opts.appVersion}.AppImage`,
        sha256: "a".repeat(64),
        sizeBytes: 1024,
        osSignaturePolicy: "ed25519-only",
      },
    ],
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await chmod(dir, 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("Wave 3: signed updates, normalized release checksums, worker worktree merge/recovery, companion-state lock tolerance & CoW edge cases", () => {
  it("2.5 + 3.1 + 3.2: reads newer prerelease manifests after stable ships, warns at day 150, advances rootSequenceNumber, and aligns timestamp keyId", async () => {
    const dir = await makeTempDir("astra-fl5-w3-updates-");
    const rootKeys = makeEd25519Pair();
    const tsKeys = makeEd25519Pair();

    // 3.2: computeTimestampKeyId in signedRuntimeManifest matches scripts/sign-release.ts DER fingerprint verbatim.
    const expectedTsKeyId = `timestamp-${publicKeyFingerprint(tsKeys.publicPem).slice(0, 16)}`;
    expect(computeTimestampKeyId(tsKeys.publicPem)).toBe(expectedTsKeyId);

    const t0 = Date.parse("2026-06-01T00:00:00.000Z");
    const stableUnsigned = makeUnsignedManifest({
      appVersion: "1.0.0",
      tag: "v1.0.0",
      sequenceNumber: 10,
      issuedAt: new Date(t0).toISOString(),
      expiresAt: new Date(t0 + 25 * 86_400_000).toISOString(),
    });
    const stableSigned = signRuntimeManifest(stableUnsigned, rootKeys.privatePem);

    const beta2Unsigned = makeUnsignedManifest({
      appVersion: "1.1.0-beta.2",
      tag: "v1.1.0-beta.2",
      sequenceNumber: 20,
      issuedAt: new Date(t0).toISOString(),
      expiresAt: new Date(t0 + 25 * 86_400_000).toISOString(),
    });
    const beta2Base = signRuntimeManifest(beta2Unsigned, rootKeys.privatePem);

    // 3.2 security property: a tampered timestampAttestation claiming the pinned keyId must FAIL CLOSED
    // even while the base manifest is still unexpired (never misclassified as an unknown rotated key).
    const bogusAttestation = {
      schemaVersion: 1 as const,
      manifestSha256: computeRuntimeManifestSha256(beta2Unsigned),
      sequenceNumber: 25,
      issuedAt: new Date(t0 + 1000).toISOString(),
      expiresAt: new Date(t0 + 20 * 86_400_000).toISOString(),
      keyId: expectedTsKeyId,
      signature: Buffer.alloc(64, 0x42).toString("base64"),
    };
    const tamperedCheck = verifySignedRuntimeManifest(
      { ...beta2Base, timestampAttestation: bogusAttestation },
      {
        trustedPublicKeysPem: [rootKeys.publicPem],
        trustedTimestampPublicKeysPem: [tsKeys.publicPem],
        nowMs: () => t0 + 2000,
      },
    );
    expect(tamperedCheck.ok).toBe(false);
    if (!tamperedCheck.ok) {
      expect(tamperedCheck.code).toBe("SIGNATURE_FAILED");
    }

    // 2.5a + 3.1: User on 1.1.0-beta.1 when releases/latest is 200 (1.0.0 stable) and v1.1.0-beta.2 exists.
    const enc = new EncryptedStore({ dataDir: dir, key: Buffer.alloc(32, 0x11) });
    const floorStore = new UpdateFloorStore({ encryptedStore: enc, nowMs: () => t0 + 1000 });
    await floorStore.advanceFloor({
      sequenceNumber: 10,
      rootSequenceNumber: 10,
      minInstalledVersion: "1.0.0",
      lastManifestIssuedAt: new Date(t0).toISOString(),
    });

    const beta2WithTs = {
      ...beta2Base,
      timestampAttestation: signManifestTimestampAttestation(
        {
          schemaVersion: 1,
          manifestSha256: computeRuntimeManifestSha256(beta2Unsigned),
          sequenceNumber: 25,
          issuedAt: new Date(t0 + 2000).toISOString(),
          expiresAt: new Date(t0 + 25 * 86_400_000).toISOString(),
          keyId: expectedTsKeyId,
        },
        tsKeys.privatePem,
      ),
    };

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/releases/latest/download/runtime-manifest.json")) {
        return new Response(JSON.stringify(stableSigned), { status: 200 });
      }
      if (url.includes("/releases?per_page=")) {
        return new Response(
          JSON.stringify([
            { tag_name: "v1.1.0-beta.2", draft: false, prerelease: true },
            { tag_name: "v1.0.0", draft: false, prerelease: false },
          ]),
          { status: 200 },
        );
      }
      if (url.endsWith("/releases/download/v1.1.0-beta.2/runtime-manifest.json")) {
        return new Response(JSON.stringify(beta2WithTs), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const check = await checkSignedRuntimeUpdate({
      currentVersion: "1.1.0-beta.1",
      trustedPublicKeysPem: [rootKeys.publicPem],
      trustedTimestampPublicKeysPem: [tsKeys.publicPem],
      floorStore,
      fetchImpl,
      env: {},
      exists: () => false,
      nowMs: () => t0 + 5000,
    });
    expect(check.status).toBe("update-available");
    expect(check.latestVersion).toBe("1.1.0-beta.2");

    // 3.1: floorStore advanced BOTH sequenceNumber (25 from timestamp) and rootSequenceNumber (20 from base)!
    const floorAfter = await floorStore.load();
    expect(floorAfter?.sequenceNumber).toBe(25);
    expect(floorAfter?.rootSequenceNumber).toBe(20);

    // 2.5b: Root manifest age warning triggers at day 150 (silent at day 149) and stays under 180-day cap.
    const day149Ms = t0 + (ROOT_MANIFEST_RENEWAL_WARNING_DAYS - 1) * 86_400_000;
    const day150Ms = t0 + ROOT_MANIFEST_RENEWAL_WARNING_DAYS * 86_400_000;
    const day149Manifest = {
      ...beta2Base,
      timestampAttestation: signManifestTimestampAttestation(
        {
          schemaVersion: 1,
          manifestSha256: computeRuntimeManifestSha256(beta2Unsigned),
          sequenceNumber: 149,
          issuedAt: new Date(day149Ms).toISOString(),
          expiresAt: new Date(day149Ms + 20 * 86_400_000).toISOString(),
          keyId: expectedTsKeyId,
        },
        tsKeys.privatePem,
      ),
    };
    const res149 = verifySignedRuntimeManifest(day149Manifest, {
      trustedPublicKeysPem: [rootKeys.publicPem],
      trustedTimestampPublicKeysPem: [tsKeys.publicPem],
      nowMs: () => day149Ms + 1000,
    });
    expect(res149.ok).toBe(true);
    if (res149.ok) {
      expect(res149.rootRenewalWarning).toBeUndefined();
    }

    const day150Manifest = {
      ...beta2Base,
      timestampAttestation: signManifestTimestampAttestation(
        {
          schemaVersion: 1,
          manifestSha256: computeRuntimeManifestSha256(beta2Unsigned),
          sequenceNumber: 150,
          issuedAt: new Date(day150Ms).toISOString(),
          expiresAt: new Date(Math.min(day150Ms + 20 * 86_400_000, t0 + MAX_ROOT_MANIFEST_AGE_MS)).toISOString(),
          keyId: expectedTsKeyId,
        },
        tsKeys.privatePem,
      ),
    };
    const res150 = verifySignedRuntimeManifest(day150Manifest, {
      trustedPublicKeysPem: [rootKeys.publicPem],
      trustedTimestampPublicKeysPem: [tsKeys.publicPem],
      nowMs: () => day150Ms + 1000,
    });
    expect(res150.ok).toBe(true);
    if (res150.ok) {
      expect(res150.rootRenewalWarning).toMatch(/150 days old.*180-day cap/i);
      expect(res150.daysUntilRootCap).toBe(30);
    }

    const releasingDoc = await readFile(join(REPO_ROOT, "docs", "RELEASING.md"), "utf8");
    expect(releasingDoc).toContain("180-day root-manifest renewal cap");
    expect(releasingDoc).toContain("day 150");
  }, testLimit(20_000));

  it("2.6 + 3.7: normalizes release artifact spaces to dots before checksum/manifest signing and aligns Homebrew + WinGet manifests", async () => {
    const releaseYml = await readFile(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
    const normIdx = releaseYml.indexOf('base="${base// /.}"');
    const sumsIdx = releaseYml.indexOf("(cd upload && sha256sum * > SHA256SUMS.txt)");
    expect(normIdx).toBeGreaterThan(-1);
    expect(sumsIdx).toBeGreaterThan(normIdx);

    // Dotted filenames match GitHub Releases verbatim and produce valid signed manifests.
    const dir = await makeTempDir("astra-fl5-w3-sums-");
    const keys = makeEd25519Pair();
    const winFile = "Astra.Navi.Desktop.Setup.1.0.0-beta.8.exe";
    const macIntelFile = "Astra.Navi.Desktop-1.0.0-beta.8.dmg";
    const macArmFile = "Astra.Navi.Desktop-1.0.0-beta.8-arm64.dmg";
    await writeFile(join(dir, winFile), "fake-win-nsis-installer", "utf8");
    await writeFile(join(dir, macIntelFile), "fake-mac-x64-dmg", "utf8");
    await writeFile(join(dir, macArmFile), "fake-mac-arm64-dmg", "utf8");
    const { createHash } = await import("node:crypto");
    const shaOf = async (name: string): Promise<string> =>
      createHash("sha256").update(await readFile(join(dir, name))).digest("hex");
    const sumsText = [
      `${await shaOf(winFile)}  ${winFile}`,
      `${await shaOf(macIntelFile)}  ${macIntelFile}`,
      `${await shaOf(macArmFile)}  ${macArmFile}`,
      "",
    ].join("\n");
    const sumsPath = join(dir, "SHA256SUMS.txt");
    await writeFile(sumsPath, sumsText, "utf8");
    await writeFile(`${sumsPath}.sig`, `${signChecksums(Buffer.from(sumsText, "utf8"), keys.privatePem)}\n`, "utf8");
    const manifest = await signRuntimeManifestFromChecksums({
      checksumsPath: sumsPath,
      version: "1.0.0-beta.8",
      tag: "v1.0.0-beta.8",
      repo: "bwiemz/astra-navi-desktop",
      privateKeyPem: keys.privatePem,
      expectedPublicKeyPem: keys.publicPem,
    });
    expect(manifest.artifacts.map((a) => a.url)).toEqual(
      expect.arrayContaining([
        "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0-beta.8/Astra.Navi.Desktop.Setup.1.0.0-beta.8.exe",
        "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0-beta.8/Astra.Navi.Desktop-1.0.0-beta.8.dmg",
        "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0-beta.8/Astra.Navi.Desktop-1.0.0-beta.8-arm64.dmg",
      ]),
    );
    for (const a of manifest.artifacts) {
      expect(a.url).not.toContain("%20");
    }

    // 3.7: Homebrew Intel DMG drops bogus `-x64`, and WinGet publishes only x64 NSIS unless optional targets exist.
    const brewRb = await readFile(join(REPO_ROOT, "packaging", "homebrew", "astra-navi.rb"), "utf8");
    expect(brewRb).toContain("Astra.Navi.Desktop-#{version}.dmg");
    expect(brewRb).not.toContain("-x64.dmg");

    const wingetInst = await readFile(
      join(REPO_ROOT, "packaging", "winget", "AstraNavi.Desktop.installer.yaml"),
      "utf8",
    );
    expect(wingetInst).toContain("InstallerType: nullsoft");
    expect(wingetInst).not.toContain("-arm64.exe");
    expect(wingetInst).not.toContain("InstallerType: msix");

    const x64OnlyChecksums = parseSha256Sums(`${"f".repeat(64)}  Astra.Navi.Desktop.Setup.1.0.0-beta.8.exe\n`);
    const generated = buildWingetManifestFiles({
      version: "1.0.0-beta.8",
      checksums: x64OnlyChecksums,
      requireAllHashes: true,
    });
    expect(generated.files["AstraNavi.Desktop.installer.yaml"]).toContain("Astra.Navi.Desktop.Setup.1.0.0-beta.8.exe");
    expect(generated.files["AstraNavi.Desktop.installer.yaml"]).not.toContain("InstallerType: msix");
    expect(generated.files["AstraNavi.Desktop.installer.yaml"]).not.toContain("-arm64.exe");
  }, testLimit(20_000));

  it("2.7: discovers crash-orphaned worker worktrees and merges/cleans them through daemon RPC & Workbench controller", async () => {
    const baseDir = await makeTempDir("astra-fl5-w3-workers-");
    const repoDir = join(baseDir, "repo");
    const runtimeDir = join(baseDir, "runtime");
    const worktreesDir = join(baseDir, "worktrees");
    await mkdir(runtimeDir, { recursive: true });
    await mkdir(worktreesDir, { recursive: true });
    await initGitRepo(repoDir);
    await writeFile(join(repoDir, "hello.txt"), "before\n", "utf8");
    await git(["add", "hello.txt"], repoDir);
    await git(["commit", "-m", "initial"], repoDir);

    // 1. Simulate a crash right after creating two worker worktrees (NO durable-execution.enc entry written!).
    const wsBeforeCrash = new IsolatedWorkspaceManager({
      runtimeDir,
      worktreesDir,
      workspaceDir: repoDir,
      preservePendingWorktreesOnDispose: true,
    });
    const orphanMerge = await wsBeforeCrash.createWorktree({
      missionId: "crash-merge-1",
      repoPath: repoDir,
    });
    await writeFile(join(orphanMerge.worktreePath, "hello.txt"), "after-merge\n", "utf8");
    const orphanDiscard = await wsBeforeCrash.createWorktree({
      missionId: "crash-discard-2",
      repoPath: repoDir,
    });
    await writeFile(join(orphanDiscard.worktreePath, "scratch.txt"), "discard-me\n", "utf8");
    // Drop references without calling dispose/recordVerifiedOutcome (crash!).

    // 2. Fresh restart: new IsolatedWorkspaceManager + MissionControl with ZERO durable store records.
    const wsAfterRestart = new IsolatedWorkspaceManager({
      runtimeDir,
      worktreesDir,
      workspaceDir: repoDir,
      preservePendingWorktreesOnDispose: true,
    });
    const missions = new MissionControl(repoDir, () => undefined, {
      isolatedWorkspace: wsAfterRestart,
      preserveUnmergedWorktreesOnStop: true,
      getSafetyState: () => ({ handsOff: false, locked: false, away: false, remote: false }),
    });
    const config = new ConfigStore(join(baseDir, "config.json"));
    await config.load();

    const rpc = createOrchestrationRpcHandlers(
      {
        config,
        getWorkspaceDir: () => repoDir,
        getMissions: () => missions,
      } as never,
      () => undefined,
    );
    const listHandler = rpc["mission.isolatedWorker.list"];
    const mergeHandler = rpc["mission.isolatedWorker.merge"];
    const cleanupHandler = rpc["mission.isolatedWorker.cleanup"];
    if (!listHandler || !mergeHandler || !cleanupHandler) {
      throw new Error("Missing isolatedWorker RPC handlers");
    }
    const listRes = (await listHandler({}, {} as never)) as {
      ok: boolean;
      worktrees: Array<{ missionId: string; branch: string }>;
    };
    expect(listRes.ok).toBe(true);
    expect(listRes.worktrees.map((w) => w.missionId).sort()).toEqual([
      "crash-discard-2",
      "crash-merge-1",
    ]);

    // 3. Workbench SubWorkerCow controller surfaces recovered worktrees & merges via PC-only approval!
    const subWorkerCow = createSubWorkerCowHandlers({
      config,
      isLocked: () => false,
      getWorkspaceDir: () => repoDir,
      getMissions: () => missions,
    });
    const snap = await subWorkerCow.getSnapshot();
    const mergeView = snap.isolatedWorktrees?.find((w) => w.missionId === "crash-merge-1");
    expect(mergeView).toBeDefined();
    if (!mergeView || !mergeHandler || !cleanupHandler) throw new Error("Missing merge view/handlers");
    expect(mergeView.changedFiles).toContain("hello.txt");
    expect(mergeView.diffDigest).toMatch(/^[0-9a-f]{64}$/);

    // Remote or unconfirmed RPC merge must fail closed.
    await expect(
      mergeHandler(
        {
          missionId: "crash-merge-1",
          expectedDiffDigest: mergeView.diffDigest,
          ownerConfirmed: false,
        },
        {} as never,
      ),
    ).rejects.toThrow(/owner confirmation/i);
    await expect(
      mergeHandler(
        {
          missionId: "crash-merge-1",
          expectedDiffDigest: mergeView.diffDigest,
          ownerConfirmed: true,
          remote: true,
        },
        {} as never,
      ),
    ).rejects.toThrow(/pcOnly/i);

    // Local PC-only Workbench merge succeeds, updates repo, and removes worktree + branch.
    const mergeRes = await subWorkerCow.mergeIsolatedWorktree({
      missionId: "crash-merge-1",
      expectedDiffDigest: mergeView.diffDigest,
      ownerConfirmed: true,
    });
    expect(mergeRes.ok).toBe(true);
    expect(mergeRes.code).toBe("MERGED");
    expect((await readFile(join(repoDir, "hello.txt"), "utf8")).replace(/\r\n/g, "\n")).toBe(
      "after-merge\n",
    );
    expect(existsSync(orphanMerge.worktreePath)).toBe(false);
    expect(await git(["branch", "--list", "astra/mission-crash-merge-1"], repoDir)).toBe("");

    // Discard the second crash-orphaned worktree via RPC: removes copy, git worktree entry, and branch.
    const cleanupRes = (await cleanupHandler(
      { missionId: "crash-discard-2", reason: "orphan-cleanup" },
      {} as never,
    )) as { ok: boolean; deletedBranch: boolean };
    expect(cleanupRes.ok).toBe(true);
    expect(cleanupRes.deletedBranch).toBe(true);
    expect(existsSync(orphanDiscard.worktreePath)).toBe(false);
    expect(await git(["branch", "--list", "astra/mission-crash-discard-2"], repoDir)).toBe("");
    const wtPorcelain = await git(["worktree", "list", "--porcelain"], repoDir);
    expect(wtPorcelain).not.toContain("crash-merge-1");
    expect(wtPorcelain).not.toContain("crash-discard-2");

    await subWorkerCow.dispose();
    await wsAfterRestart.dispose();
  }, testLimit(30_000));

  it("2.8: CompanionStateStore starts cleanly when companion-state.enc is briefly busy and recovers saved state without overwriting", async () => {
    const dir = await makeTempDir("astra-fl5-w3-companion-");
    const enc = new EncryptedStore({ dataDir: dir, key: Buffer.alloc(32, 0x22) });
    const plainFile = join(dir, "companion-state.json");

    // Seed real saved state on disk.
    const writer = new CompanionStateStore(plainFile, { encryptedStore: enc });
    await writer.load();
    await writer.update({
      readOutsideText: false,
      turnOfferedMcp: false,
      visualTaint: false,
      mood: "focused",
      recentTopic: "Unreal shader pipeline",
      incrementCleanTurn: true,
    });
    await writer.flush();
    writer.dispose();

    // Simulate a transient EBUSY lock on companion-state.enc that outlasts SealedDocument's
    // immediate inline retries during initial daemon startup.
    const origRead = enc.readEncrypted.bind(enc);
    let busyLocked = true;
    const readSpy = vi.spyOn(enc, "readEncrypted").mockImplementation(async (name) => {
      if (name === "companion-state.enc" && busyLocked) {
        const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      return origRead(name);
    });

    const reader = new CompanionStateStore(plainFile, {
      encryptedStore: enc,
      loadRetryDelaysMs: [20, 40, 80],
    });
    try {
      // Must NOT throw on startup when companion-state.enc is transiently busy!
      await expect(reader.load()).resolves.toBeDefined();
      expect(reader.isLoadDeferred).toBe(true);

      // Release the lock and verify background retry recovers the original saved topic & count.
      busyLocked = false;
      await vi.waitFor(
        () => {
          expect(reader.isLoadDeferred).toBe(false);
          expect(reader.snapshot().recentTopic).toBe("Unreal shader pipeline");
          expect(reader.snapshot().cleanTurnCount).toBe(1);
        },
        { timeout: testLimit(5_000) },
      );
    } finally {
      reader.dispose();
      readSpy.mockRestore();
    }
  }, testLimit(15_000));

  it("3.5 + 3.8: CoW build-fix deletes café.png cleanly, rolls back partial apply failures, and Android warns on expired step-up notification", async () => {
    const dir = await makeTempDir("astra-fl5-w3-cow-");
    const repoDir = join(dir, "repo");
    await initGitRepo(repoDir);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
    await writeFile(join(repoDir, "café.png"), pngBytes);
    await writeFile(join(repoDir, "a.txt"), "orig-a\n", "utf8");
    await writeFile(join(repoDir, "b.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await git(["add", "café.png", "a.txt", "b.bin"], repoDir);
    await git(["commit", "-m", "seed non-ascii binary and files"], repoDir);

    // 3.5a: Deleting non-ASCII binary café.png inside CoW worktree succeeds cleanly.
    const registry = new BuildFixCowRegistry();
    const deleteProposal = await registry.runBuildFix({
      workerId: "w-cafe",
      title: "Delete café.png",
      repoDir,
      requireLinuxBwrap: false,
      allowUnsandboxedFallback: true,
      command: {
        command: process.execPath,
        args: ["-e", "require('node:fs').unlinkSync('café.png')"],
      },
    });
    expect(deleteProposal.securityViolations).toEqual([]);
    expect(deleteProposal.status).toBe("pending_review");
    expect(deleteProposal.changedFiles).toContain("café.png");
    const applyDel = await registry.approveAndApply(deleteProposal.proposalId, {
      ownerConfirmed: true,
      expectedDiffDigest: deleteProposal.diffDigest,
    });
    expect(applyDel.ok).toBe(true);
    expect(existsSync(join(repoDir, "café.png"))).toBe(false);

    // 3.5b: Mid-apply failure after text patch writes a.txt rolls back a.txt cleanly so host stays unchanged!
    const partialProposal = await registry.runBuildFix({
      workerId: "w-rollback",
      title: "Modify text + binary",
      repoDir,
      requireLinuxBwrap: false,
      allowUnsandboxedFallback: true,
      command: {
        command: process.execPath,
        args: [
          "-e",
          "const fs=require('node:fs'); fs.writeFileSync('a.txt','changed-a\\n'); fs.writeFileSync('b.bin', Buffer.from([0,9,9,9]));",
        ],
      },
    });
    expect(partialProposal.status).toBe("pending_review");
    // Corrupt the worktree binary source file AFTER diff verification? No — pre-apply catches that before writing.
    // To force a mid-apply failure AFTER a.txt has been patched, delete b.bin from worktree right as writeFile runs?
    // Even simpler on POSIX: make a subdirectory read-only so writing a new binary into it fails after a.txt patch!
    if (process.platform !== "win32") {
      await registry.discard(partialProposal.proposalId);
      const lockedDir = join(repoDir, "readonly-sub");
      await mkdir(lockedDir, { recursive: true });
      await writeFile(join(lockedDir, ".keep"), "ok\n", "utf8");
      await git(["add", "readonly-sub/.keep"], repoDir);
      await git(["commit", "-m", "add subdir"], repoDir);

      const p2 = await registry.runBuildFix({
        workerId: "w-rollback-2",
        title: "Text edit + binary into readonly dir",
        repoDir,
        requireLinuxBwrap: false,
        allowUnsandboxedFallback: true,
        command: {
          command: process.execPath,
          args: [
            "-e",
            "const fs=require('node:fs'); fs.writeFileSync('a.txt','changed-a\\n'); fs.writeFileSync('readonly-sub/new.bin', Buffer.from([0,7,8,9]));",
          ],
        },
      });
      expect(p2.status).toBe("pending_review");
      await chmod(lockedDir, 0o500);
      try {
        const res = await registry.approveAndApply(p2.proposalId, {
          ownerConfirmed: true,
          expectedDiffDigest: p2.diffDigest,
        });
        expect(res.ok).toBe(false);
        expect(res.code).toBe("APPLY_FAILED");
        // Host a.txt MUST be rolled back to original content!
        expect(await readFile(join(repoDir, "a.txt"), "utf8")).toBe("orig-a\n");
        expect(existsSync(join(lockedDir, "new.bin"))).toBe(false);
      } finally {
        await chmod(lockedDir, 0o700);
        await registry.discard(p2.proposalId);
      }
    } else {
      await registry.discard(partialProposal.proposalId);
    }

    // 3.8: Android MainActivity distinguishes authentic expired step-up notifications & shows localized notice.
    const mainActivity = await readFile(
      join(REPO_ROOT, "phone-app", "java", "app", "astranavi", "station", "MainActivity.java"),
      "utf8",
    );
    expect(mainActivity).toContain("StepUpNonceResult.EXPIRED");
    expect(mainActivity).toContain("R.string.approval_toast_stepup_expired");
    for (const localeDir of ["values", "values-ja", "values-zh"]) {
      const xml = await readFile(
        join(REPO_ROOT, "phone-app", "res", localeDir, "strings.xml"),
        "utf8",
      );
      expect(xml, `missing approval_toast_stepup_expired in ${localeDir}`).toContain(
        'name="approval_toast_stepup_expired"',
      );
    }
  }, testLimit(30_000));
});
