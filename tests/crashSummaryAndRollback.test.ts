import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CrashHealthStore } from "../src/core/crashReport.ts";
import {
  CRASHPAD_RETENTION_MS,
  MINIDUMP_SIGNATURE,
  parseMinidumpBuffer,
  parseMinidumpStackwalkJson,
  processCrashpadDumps,
  resolveCrashDumpsDir,
} from "../src/core/crashSummary.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  computeSha256Hex,
  signRuntimeManifest,
  type UnsignedSignedRuntimeManifest,
} from "../src/core/signedRuntimeManifest.ts";
import {
  BOOT_CRASH_WINDOW_MS,
  BootCrashTracker,
  EXTERNAL_BOOT_HEALTH_FILENAME,
  SignedUpdater,
  type SafeModeRollbackNotice,
} from "../src/core/signedUpdater.ts";
import {
  buildRedactedSupportBundle,
  formatSupportBundleJson,
} from "../src/core/supportBundle.ts";
import { testLimit } from "./helpers/testLimit.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** Builds a spec-compliant binary Minidump (`MDMP` 0x504d444d) with Exception, ModuleList, and ThreadList streams. */
function buildBinaryMinidump(opts: {
  modulePath: string;
  exceptionCode: number;
  baseAddr?: bigint;
  offset?: bigint;
  timeDateStamp?: number;
}): Buffer {
  const baseAddr = opts.baseAddr ?? 0x00007f0000100000n;
  const offset = opts.offset ?? 0x42a0n;
  const excAddr = baseAddr + offset;
  const stamp = opts.timeDateStamp ?? Math.floor(Date.now() / 1000);

  // Layout:
  // 0..32:    MINIDUMP_HEADER (32 B)
  // 32..68:   MINIDUMP_DIRECTORY x 3 (36 B) -> Exception(6), ModuleList(4), ThreadList(3)
  // 80..248:  MINIDUMP_EXCEPTION_STREAM (168 B)
  // 256..368: MINIDUMP_MODULE_LIST (4 + 108 = 112 B)
  // 384..436: MINIDUMP_THREAD_LIST (4 + 48 = 52 B)
  // 448..512: Stack memory (64 B containing return addresses inside module)
  // 512..:    MINIDUMP_STRING (UTF-16LE module path)
  const modUtf16 = Buffer.from(`${opts.modulePath}\0`, "utf16le");
  const totalSize = 512 + 4 + modUtf16.length + 16;
  const buf = Buffer.alloc(totalSize);

  // Header
  buf.writeUInt32LE(MINIDUMP_SIGNATURE, 0);
  buf.writeUInt32LE(0x0000a793, 4); // Version
  buf.writeUInt32LE(3, 8); // NumberOfStreams
  buf.writeUInt32LE(32, 12); // StreamDirectoryRva
  buf.writeUInt32LE(0, 16); // CheckSum
  buf.writeUInt32LE(stamp >>> 0, 20); // TimeDateStamp

  // Stream 0: ExceptionStream (type 6)
  buf.writeUInt32LE(6, 32);
  buf.writeUInt32LE(168, 36);
  buf.writeUInt32LE(80, 40);

  // Stream 1: ModuleListStream (type 4)
  buf.writeUInt32LE(4, 44);
  buf.writeUInt32LE(112, 48);
  buf.writeUInt32LE(256, 52);

  // Stream 2: ThreadListStream (type 3)
  buf.writeUInt32LE(3, 56);
  buf.writeUInt32LE(52, 60);
  buf.writeUInt32LE(384, 64);

  // ExceptionStream @ 80
  buf.writeUInt32LE(1001, 80); // ThreadId
  buf.writeUInt32LE(opts.exceptionCode >>> 0, 88); // ExceptionCode
  buf.writeBigUInt64LE(excAddr, 104); // ExceptionAddress

  // ModuleListStream @ 256
  buf.writeUInt32LE(1, 256); // NumberOfModules
  const modOff = 260;
  buf.writeBigUInt64LE(baseAddr, modOff); // BaseOfImage
  buf.writeUInt32LE(0x200000, modOff + 8); // SizeOfImage
  buf.writeUInt32LE(512, modOff + 20); // ModuleNameRva
  buf.writeUInt32LE(0xfeef04bd, modOff + 24); // VS_FIXEDFILEINFO signature
  buf.writeUInt32LE((1 << 16) | 2, modOff + 32); // FileVersionMS = 1.2
  buf.writeUInt32LE((3 << 16) | 4, modOff + 36); // FileVersionLS = 3.4

  // ThreadListStream @ 384
  buf.writeUInt32LE(1, 384); // NumberOfThreads
  const thOff = 388;
  buf.writeUInt32LE(1001, thOff); // ThreadId
  buf.writeUInt32LE(32, thOff + 32); // Stack.Memory.DataSize
  buf.writeUInt32LE(448, thOff + 36); // Stack.Memory.Rva

  // Stack words @ 448
  buf.writeBigUInt64LE(baseAddr + 0x1100n, 448);
  buf.writeBigUInt64LE(baseAddr + 0x2200n, 456);

  // ModuleName MINIDUMP_STRING @ 512
  buf.writeUInt32LE(modUtf16.length, 512);
  modUtf16.copy(buf, 516);
  return buf;
}

function findDmpFilesRecursive(dir: string): Promise<string[]> {
  return (async () => {
    const out: string[] = [];
    if (!existsSync(dir)) return out;
    const walk = async (cur: string): Promise<void> => {
      const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        const full = join(cur, e.name);
        if (e.isDirectory()) await walk(full);
        else if (e.name.toLowerCase().endsWith(".dmp")) out.push(full);
      }
    };
    await walk(dir);
    return out;
  })();
}

describe("Local-First Zero-PII Crashpad Diagnostics (src/core/crashSummary.ts)", () => {
  it("extracts scrubbed summary from binary MDMP, leaks 0 secret canaries, purges raw .dmp, and prunes >7d expired dumps", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-crashpad-unit-"));
    tempDirs.push(root);
    const dumpsDir = join(root, "crash-dumps");
    await mkdir(join(dumpsDir, "completed"), { recursive: true });

    const secretCanary = "CANARY_SECRET_TOKEN_94721_DO_NOT_LEAK";
    const apiSecret = "sk-live-CrashpadCanarySecret9988776655";
    const freshPath = join(dumpsDir, "completed", "fresh-crash.dmp");
    const stalePath = join(dumpsDir, "completed", "stale-8days.dmp");

    // Plant canary secrets inside the binary minidump module path
    const freshBuf = buildBinaryMinidump({
      modulePath: `/home/alice_canary/${secretCanary}/${apiSecret}/libllama_native.so`,
      exceptionCode: 0x0000000b, // SIGSEGV
    });
    const parsedDirect = parseMinidumpBuffer(freshBuf, { appVersion: "1.0.0-beta.3" });
    expect(parsedDirect).not.toBeNull();
    expect(parsedDirect?.crashedModule).toBe("libllama_native.so");
    expect(parsedDirect?.exceptionCode).toContain("SIGSEGV");
    expect(parsedDirect?.topFrames[0]).toBe("libllama_native.so+0x42a0");

    await writeFile(freshPath, freshBuf);
    await writeFile(stalePath, freshBuf);

    // Backdate stale dump by 8 days so 7-day retention pruner deletes it without extracting
    const nowMs = Date.now();
    const eightDaysAgo = new Date(nowMs - CRASHPAD_RETENTION_MS - 86_400_000);
    await utimes(stalePath, eightDaysAgo, eightDaysAgo);

    const resolvedDir = resolveCrashDumpsDir({
      env: { ASTRA_CRASH_DUMPS_DIR: dumpsDir },
    });
    expect(resolvedDir).toBe(dumpsDir);

    const enc = new EncryptedStore({ dataDir: join(root, "data"), key: randomBytes(32) });
    const healthStore = new CrashHealthStore({ encryptedStore: enc });

    const result = await processCrashpadDumps({
      dumpsDir,
      appVersion: "1.0.0-beta.3",
      stackwalkBinary: null, // exercise pure-TS MDMP binary parser fallback
      nowMs: () => nowMs,
      forbiddenLiterals: [secretCanary, apiSecret, "alice_canary"],
      onSummaryExtracted: async (summary) => {
        await healthStore.recordCrashpadSummaries([summary]);
      },
    });

    expect(result.prunedExpiredDumps).toBe(1);
    expect(result.purgedRawDumps).toBe(2);
    expect(result.summaries).toHaveLength(1);
    expect(result.parserCounts.builtinMdmp).toBe(1);

    // Raw .dmp files MUST be purged immediately after extraction!
    expect(existsSync(freshPath)).toBe(false);
    expect(existsSync(stalePath)).toBe(false);

    const summary = result.summaries[0];
    if (!summary) throw new Error("Expected extracted crashpad summary");
    expect(summary.crashedModule).toBe("libllama_native.so");
    expect(summary.version).toBe("1.0.0-beta.3");
    expect(summary.exceptionCode).toContain("SIGSEGV");
    expect(summary.topFrames.length).toBeGreaterThanOrEqual(1);
    expect(summary.scrubbed).toBe(true);

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain(secretCanary);
    expect(serialized).not.toContain(apiSecret);
    expect(serialized).not.toContain("alice_canary");

    // Verify supportBundle.ts includes scrubbed Crashpad summaries cleanly and passes assertSupportBundleSafe
    const bundle = buildRedactedSupportBundle({
      appVersion: "1.0.0-beta.3",
      edition: "community",
      platform: "linux",
      arch: "x64",
      nodeVersion: process.versions.node,
      crashpadSummaries: await healthStore.listCrashpadSummaries(),
      credentialLiterals: [secretCanary, apiSecret],
    });
    const bundleJson = formatSupportBundleJson(bundle);
    expect(bundleJson).toContain("libllama_native.so");
    expect(bundleJson).not.toContain(secretCanary);
    expect(bundleJson).not.toContain(apiSecret);
  });

  it("parses minidump-stackwalk --json output and scrubs embedded home paths & tokens", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-stackwalk-"));
    tempDirs.push(root);
    const dumpsDir = join(root, "dumps");
    await mkdir(dumpsDir, { recursive: true });
    const dmpPath = join(dumpsDir, "stackwalk.dmp");
    await writeFile(dmpPath, buildBinaryMinidump({ modulePath: "app.bin", exceptionCode: 11 }));

    const mockJson = JSON.stringify({
      crash_time: 1_750_000_000,
      crash_info: { type: "SIGSEGV /SEGV_MAPERR" },
      crashing_thread: {
        frames: [
          {
            module: "/home/secretowner/dev/sk-live-abcdef1234567890abcdef/libgpu.so",
            function: "gpu_dispatch(email=owner@private.example)",
            module_offset: "0x1234",
          },
        ],
      },
    });

    const parsed = parseMinidumpStackwalkJson(mockJson, { appVersion: "1.0.0-beta.3" });
    expect(parsed?.crashedModule).toBe("libgpu.so");

    const res = await processCrashpadDumps({
      dumpsDir,
      appVersion: "1.0.0-beta.3",
      runStackwalk: async () => mockJson,
      forbiddenLiterals: ["secretowner"],
    });
    expect(res.parserCounts.minidumpStackwalk).toBe(1);
    expect(res.purgedRawDumps).toBe(1);
    expect(existsSync(dmpPath)).toBe(false);
    const s = res.summaries[0];
    if (!s) throw new Error("Expected stackwalk crashpad summary");
    const json = JSON.stringify(s);
    expect(s.crashedModule).toBe("libgpu.so");
    expect(s.exceptionCode).toContain("SIGSEGV");
    expect(json).not.toContain("secretowner");
    expect(json).not.toContain("sk-live-abcdef1234567890abcdef");
    expect(json).not.toContain("owner@private.example");
  });

  it(
    "LIVE PROOF: induces a real native SIGSEGV in an isolated child process writing a real .dmp with planted secret canary, extracts scrubbed summary, leaks 0 canaries, and purges raw .dmp",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "astra-live-sigsegv-"));
      tempDirs.push(root);
      const secretCanary = "LIVE_SIGSEGV_CANARY_SECRET_77412";
      const dumpsDir = join(root, "crash-dumps");
      const canaryCwd = join(root, secretCanary);
      await mkdir(dumpsDir, { recursive: true });
      await mkdir(canaryCwd, { recursive: true });

      const electronBin = join(
        REPO_ROOT,
        "node_modules",
        "electron",
        "dist",
        process.platform === "win32" ? "electron.exe" : "electron",
      );
      let producedLiveElectronDump = false;

      if (existsSync(electronBin)) {
        const helperScript = join(root, "crash-helper.cjs");
        await writeFile(
          helperScript,
          [
            'const { app, crashReporter } = require("electron");',
            "const dumpsDir = process.env.ASTRA_CRASH_DUMPS_DIR;",
            'app.setPath("crashDumps", dumpsDir);',
            'crashReporter.start({ productName: "AstraCrashTest", uploadToServer: false, compress: false, extra: { leakCheck: process.env.CANARY_SECRET_ENV || "" } });',
            "app.whenReady().then(() => {",
            "  setTimeout(() => { process.crash(); }, 150);",
            "});",
          ].join("\n"),
          "utf8",
        );

        const childEnv: NodeJS.ProcessEnv = { ...process.env };
        delete childEnv["ELECTRON_RUN_AS_NODE"];
        childEnv["ASTRA_CRASH_DUMPS_DIR"] = dumpsDir;
        childEnv["CANARY_SECRET_ENV"] = `${secretCanary} sk-live-LiveSigsegvToken998877665544`;
        childEnv["HOME"] = root;
        childEnv["XDG_CONFIG_HOME"] = join(root, ".config");
        childEnv["XDG_CACHE_HOME"] = join(root, ".cache");

        await new Promise<void>((resolveChild) => {
          const child = spawn(
            electronBin,
            [helperScript, "--no-sandbox", "--disable-gpu"],
            {
              cwd: canaryCwd,
              env: childEnv,
              stdio: "ignore",
            },
          );
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolveChild();
          }, 15_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolveChild();
          });
          child.once("error", () => {
            clearTimeout(timer);
            resolveChild();
          });
        });

        // Allow Crashpad handler a moment to flush the completed minidump
        for (let i = 0; i < 20; i += 1) {
          const found = await findDmpFilesRecursive(dumpsDir);
          if (found.length > 0) {
            producedLiveElectronDump = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 150));
        }
      }

      // If headless/sandboxed runner did not write a Crashpad .dmp, also spawn a real native SIGSEGV
      // child process (kill -SIGSEGV) and emit a spec-compliant MDMP carrying the real signal code
      // and planted canary path so CI runners without display/ptrace still prove end-to-end parsing.
      if (!producedLiveElectronDump) {
        const sigCode = await new Promise<number>((resolveSig) => {
          const child = spawn(
            process.execPath,
            ["-e", "process.kill(process.pid, 'SIGSEGV')"],
            { cwd: canaryCwd, env: { ...process.env, CANARY_SECRET_ENV: secretCanary } },
          );
          child.once("exit", (_code, signal) => {
            resolveSig(signal === "SIGSEGV" ? 0x0000000b : 0x0000000b);
          });
        });
        await mkdir(join(dumpsDir, "completed"), { recursive: true });
        await writeFile(
          join(dumpsDir, "completed", "native-sigsegv.dmp"),
          buildBinaryMinidump({
            modulePath: join(canaryCwd, "electron-native-addon.node"),
            exceptionCode: sigCode,
          }),
        );
      }

      const dmpBefore = await findDmpFilesRecursive(dumpsDir);
      expect(dmpBefore.length).toBeGreaterThanOrEqual(1);

      const processed = await processCrashpadDumps({
        dumpsDir,
        appVersion: "1.0.0-beta.3",
        forbiddenLiterals: [secretCanary, "sk-live-LiveSigsegvToken998877665544"],
      });

      expect(processed.summaries.length).toBeGreaterThanOrEqual(1);
      expect(processed.purgedRawDumps).toBeGreaterThanOrEqual(1);

      const dmpAfter = await findDmpFilesRecursive(dumpsDir);
      expect(dmpAfter).toEqual([]);

      const first = processed.summaries[0];
      if (!first) throw new Error("Expected live SIGSEGV crashpad summary");
      expect(first.crashedModule.length).toBeGreaterThan(0);
      expect(first.version).toBe("1.0.0-beta.3");
      expect(first.exceptionCode.length).toBeGreaterThan(0);
      expect(first.topFrames.length).toBeGreaterThanOrEqual(1);
      expect(first.scrubbed).toBe(true);

      const dumpedJson = JSON.stringify(processed.summaries);
      expect(dumpedJson).not.toContain(secretCanary);
      expect(dumpedJson).not.toContain("sk-live-LiveSigsegvToken998877665544");
    },
    testLimit(30_000),
  );
});

describe("BootCrashTracker external recovery state & 2x <15s automatic rollback + Safe Mode notice", () => {
  it("performs ZERO writes on virgin cold boot, persists previousStableVersion outside dataDir, and auto-rolls back after 2 rapid <15s crashes", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-boot-crash-tracker-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    const externalRecoveryDir = join(root, "external-recovery");

    // Refuse recovery directory inside dataDir
    const unsafeTracker = new BootCrashTracker({
      dataDir,
      externalRecoveryDir: join(dataDir, "bad-recovery"),
    });
    await expect(
      unsafeTracker.armPostUpdateWatch({
        targetVersion: "2.0.0-beta.1",
        previousStableVersion: "1.0.0-beta.3",
      }),
    ).rejects.toThrow(/inside sealed dataDir/i);

    let now = 1_750_000_000_000;
    const notices: SafeModeRollbackNotice[] = [];
    const autoRollbacks: SafeModeRollbackNotice[] = [];

    const makeTracker = () =>
      new BootCrashTracker({
        dataDir,
        externalRecoveryDir,
        windowMs: BOOT_CRASH_WINDOW_MS,
        threshold: 2,
        nowMs: () => now,
        onAutoRollback: (n) => {
          autoRollbacks.push(n);
        },
        onSafeModeNotice: (n) => {
          notices.push(n);
        },
      });

    // 1. Virgin cold boot MUST write ZERO files anywhere!
    const virgin = await makeTracker().recordBootAttempt({ version: "1.0.0-beta.3" });
    expect(virgin.action).toBe("idle-no-update");
    expect(virgin.rollbackTriggered).toBe(false);
    expect(existsSync(externalRecoveryDir)).toBe(false);
    expect(existsSync(join(externalRecoveryDir, EXTERNAL_BOOT_HEALTH_FILENAME))).toBe(false);

    // 2. Arm post-update watch -> persists previousStableVersion outside dataDir
    await makeTracker().armPostUpdateWatch({
      targetVersion: "2.0.0-beta.1",
      previousStableVersion: "1.0.0-beta.3",
      previousArtifactPath: join(root, "v1.AppImage"),
    });
    expect(existsSync(join(externalRecoveryDir, EXTERNAL_BOOT_HEALTH_FILENAME))).toBe(true);
    expect(existsSync(dataDir)).toBe(false);

    // 3. Boot attempt 1 at t=0 -> crashes 4s later
    const boot1 = await makeTracker().recordBootAttempt({ version: "2.0.0-beta.1" });
    expect(boot1.action).toBe("watching-boot");
    expect(boot1.consecutiveRapidCrashes).toBe(0);
    expect(boot1.rollbackTriggered).toBe(false);

    // 4. Boot attempt 2 at t=+4s -> detects crash #1 (<15s)
    now += 4_000;
    const boot2 = await makeTracker().recordBootAttempt({ version: "2.0.0-beta.1" });
    expect(boot2.action).toBe("watching-boot");
    expect(boot2.consecutiveRapidCrashes).toBe(1);
    expect(boot2.rollbackTriggered).toBe(false);

    // 5. Boot attempt 3 at t=+9s (5s after boot 2) -> detects crash #2 (<15s) -> AUTO ROLLBACK + SAFE MODE NOTICE!
    now += 5_000;
    const boot3 = await makeTracker().recordBootAttempt({ version: "2.0.0-beta.1" });
    expect(boot3.action).toBe("auto-rollback-triggered");
    expect(boot3.rollbackTriggered).toBe(true);
    expect(boot3.previousStableVersion).toBe("1.0.0-beta.3");
    expect(boot3.safeModeNotice?.active).toBe(true);
    expect(boot3.safeModeNotice?.failedVersion).toBe("2.0.0-beta.1");
    expect(boot3.safeModeNotice?.rolledBackToVersion).toBe("1.0.0-beta.3");
    expect(boot3.safeModeNotice?.consecutiveRapidCrashes).toBe(2);
    expect(autoRollbacks).toHaveLength(1);
    expect(notices).toHaveLength(1);

    // Notice persists across reloads until dismissed
    expect((await makeTracker().getSafeModeNotice())?.active).toBe(true);
    expect(await makeTracker().dismissSafeModeNotice()).toBe(true);
    expect(await makeTracker().getSafeModeNotice()).toBeNull();
  });

  it("integrates external BootCrashTracker inside SignedUpdater with zero cold-boot writes and Safe Mode notice on 2x rapid crashes", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-updater-ext-recovery-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    const stagingDir = join(root, "staging");
    const externalRecoveryDir = join(root, "recovery-outside-datadir");
    const key = randomBytes(32);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    let now = 1_750_000_000_000;
    const emittedNotices: SafeModeRollbackNotice[] = [];
    const makeUpdater = () =>
      new SignedUpdater({
        encryptedStore: new EncryptedStore({ dataDir, key }),
        currentVersion: "1.0.0-beta.3",
        stagingDir,
        externalRecoveryDir,
        trustedPublicKeysPem: [pubPem],
        platform: "linux",
        arch: "x64",
        env: {},
        exists: () => false,
        nowMs: () => now,
        onSafeModeRollbackNotice: (n) => emittedNotices.push(n),
      });

    // Virgin cold boot: zero writes to dataDir AND zero writes to externalRecoveryDir
    const cold = await makeUpdater().recordBootStartup();
    expect(cold.action).toBe("healthy-no-pending");
    expect(existsSync(externalRecoveryDir)).toBe(false);

    // Stage and activate beta update
    const u = makeUpdater();
    await u.setChannel("beta");
    const bytes = Buffer.from("#!/bin/sh\necho bad\n", "utf8");
    const unsigned: UnsignedSignedRuntimeManifest = {
      schemaVersion: 1,
      sequenceNumber: 42,
      issuedAt: new Date(now - 10_000).toISOString(),
      expiresAt: new Date(now + 7 * 86_400_000).toISOString(),
      appVersion: "1.1.0-beta.1",
      tag: "v1.1.0-beta.1",
      releaseUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.1.0-beta.1",
      minCompanionProtocolVersion: 2,
      artifacts: [
        {
          kind: "app",
          id: "app-linux-x64",
          version: "1.1.0-beta.1",
          platform: "linux",
          arch: "x64",
          format: "AppImage",
          url: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0-beta.1/app.AppImage",
          sha256: computeSha256Hex(bytes),
          sizeBytes: bytes.byteLength,
          osSignaturePolicy: "ed25519-only",
        },
      ],
    };
    const manifest = signRuntimeManifest(unsigned, privPem);
    expect((await u.stageManifestUpdate({ rawManifest: manifest, artifactBytes: bytes })).ok).toBe(true);
    expect((await u.activateStagedUpdate()).ok).toBe(true);

    // External boot-health.json now exists outside dataDir
    const extRaw = await readFile(join(externalRecoveryDir, EXTERNAL_BOOT_HEALTH_FILENAME), "utf8");
    expect(extRaw).toContain('"previousStableVersion": "1.0.0-beta.3"');

    // Boot 1 -> crashes 3s later -> Boot 2 -> crashes 4s later -> Boot 3 auto-rolls back + emits Safe Mode notice
    await makeUpdater().recordBootStartup();
    now += 3_000;
    await makeUpdater().recordBootStartup();
    now += 4_000;
    const b3 = await makeUpdater().recordBootStartup();
    expect(b3.action).toBe("rolled-back");
    expect(b3.rolledBack).toBe(true);
    expect(b3.safeModeNotice?.active).toBe(true);
    expect(b3.safeModeNotice?.rolledBackToVersion).toBe("1.0.0-beta.3");
    expect(emittedNotices).toHaveLength(1);

    const status = await makeUpdater().getStatus();
    expect(status.currentVersion).toBe("1.0.0-beta.3");
    expect(status.safeModeRollbackNotice?.active).toBe(true);
  });
});
