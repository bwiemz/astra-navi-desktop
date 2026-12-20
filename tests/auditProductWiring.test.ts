import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { GameWatch } from "../src/core/gameWatch.ts";
import { HELPER_MODELS } from "../src/core/helperModels.ts";
import { HELPER_HUB_PINS, NLI_DEBERTA_V3_XSMALL_PIN } from "../src/core/hubModelPins.ts";
import {
  MATTER_1_4_CLUSTERS,
  MATTER_FABRIC_KV_SEALED_FILE,
  MATTER_FABRIC_STATE_SEALED_FILE,
  Matter14LocalController,
  startLocalMatter14DeviceServer,
} from "../src/core/matter14Local.ts";
import { OnnxSpanVerifier } from "../src/core/onnxSpanVerifier.ts";
import {
  NativeSubstrateSupervisor,
  resolveNativeHelperBinary,
  ShmemControlPlane,
  ShmemLeaseState,
  ShmemSafetyFlags,
  ShmemTakeoverTier,
} from "../src/core/platform/nativeSubstrate.ts";
import {
  AstraReflexProcessClient,
  resolvePackagedOrtDylibPath,
  resolvePackagedReflexBinaryPath,
} from "../src/core/reflexCompiler.ts";
import { ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { buildToolReceiptsFromCalls, CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import { createRealtimeReflexHandlers } from "../src/daemon/handlers/realtimeReflexHandlers.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { announceHostSkip, hostToolRequired } from "./helpers/hostTools.ts";

const REPO_ROOT = resolve(process.cwd());

const closers: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) {
      try {
        await close();
      } catch {
        // Best-effort test cleanup
      }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isProcessAlive(pid);
}

async function listAllFilesRecursive(root: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listAllFilesRecursive(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

describe("Pre-v8 Audit Wave 1 Track 2 — Headline Product Wiring (CLM-190, zero mocks)", () => {
  it(
    "Gap 1: builds, packages, and wires live compiled Rust hands/astra-reflex through RealtimeReflexHandlers with zero orphan processes",
    async (ctx) => {
      // 1a. Verify CI, release, and electron-builder packaging manifests wire astra-reflex cleanly
      const ciYml = await readFile(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
      const releaseYml = await readFile(join(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
      const builderYml = await readFile(join(REPO_ROOT, "electron-builder.yml"), "utf8");

      expect(ciYml).toContain("hands/astra-reflex/Cargo.toml");
      expect(ciYml).toContain("cargo test --locked");
      expect(ciYml).toContain("--remap-path-prefix");
      expect(ciYml).toContain("hands/astra-reflex/bin/astra-reflex");

      expect(releaseYml).toContain("hands/astra-reflex/Cargo.toml");
      expect(releaseYml).toContain("--remap-path-prefix");
      expect(releaseYml).toContain("hands/astra-reflex/bin/astra-reflex");
      expect(releaseYml).toContain("hands/astra-reflex/bin/astra-reflex.exe");

      expect(builderYml).toContain("!astra-reflex/target/**");
      expect(builderYml).toContain("!astra-reflex/src/**");
      expect(builderYml).toContain("!astra-reflex/Cargo.*");

      // 1b. Verify resolvePackagedReflexBinaryPath prefers resourcesPath and rejects symlinks
      const dir = await realpath(await mkdtemp(join(tmpdir(), "astra-audit-wiring-g1-")));
      tempDirs.push(dir);
      const fakeResources = join(dir, "resources");
      const fakeBinDir = join(fakeResources, "hands", "astra-reflex", "bin");
      const fakeBin = join(fakeBinDir, process.platform === "win32" ? "astra-reflex.exe" : "astra-reflex");
      await mkdir(fakeBinDir, { recursive: true });
      await writeFile(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      expect(resolvePackagedReflexBinaryPath(dir, fakeResources)).toBe(fakeBin);

      const symResources = join(dir, "sym-resources");
      const symBinDir = join(symResources, "hands", "astra-reflex", "bin");
      await mkdir(symBinDir, { recursive: true });
      const symBin = join(symBinDir, process.platform === "win32" ? "astra-reflex.exe" : "astra-reflex");
      let symlinkCreated = false;
      try {
        await symlink(fakeBin, symBin);
        symlinkCreated = true;
      } catch (err) {
        if (process.platform !== "win32" || (err as NodeJS.ErrnoException)?.code !== "EPERM") {
          throw err;
        }
      }
      if (symlinkCreated) {
        expect(resolvePackagedReflexBinaryPath(join(dir, "empty"), symResources)).toBeNull();

        // Symlinked ancestor directory (`hands/astra-reflex/bin -> external-dir`) MUST also fail closed
        const evilDir = join(dir, "evil-bin-dir");
        await mkdir(evilDir, { recursive: true });
        await writeFile(
          join(evilDir, process.platform === "win32" ? "astra-reflex.exe" : "astra-reflex"),
          "#!/bin/sh\nexit 0\n",
          { mode: 0o700 },
        );
        const symAncestorRes = join(dir, "sym-ancestor-res");
        await mkdir(join(symAncestorRes, "hands", "astra-reflex"), { recursive: true });
        await symlink(evilDir, join(symAncestorRes, "hands", "astra-reflex", "bin"));
        expect(resolvePackagedReflexBinaryPath(join(dir, "empty"), symAncestorRes)).toBeNull();

        // Symlinked ORT directory/file MUST also fail closed in resolvePackagedOrtDylibPath
        const evilOrtDir = join(dir, "evil-ort");
        const arch = process.arch === "arm64" ? "arm64" : "x64";
        const plat = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
        const ortFileName =
          process.platform === "win32"
            ? "onnxruntime.dll"
            : process.platform === "darwin"
              ? "libonnxruntime.1.21.0.dylib"
              : "libonnxruntime.so.1.21.0";
        await mkdir(join(evilOrtDir, arch), { recursive: true });
        await writeFile(join(evilOrtDir, arch, ortFileName), "fake-dylib");
        const symOrtRes = join(dir, "sym-ort-res");
        await mkdir(join(symOrtRes, "node_modules", "onnxruntime-node", "bin", "napi-v3"), {
          recursive: true,
        });
        await symlink(
          evilOrtDir,
          join(symOrtRes, "node_modules", "onnxruntime-node", "bin", "napi-v3", plat),
        );
        expect(resolvePackagedOrtDylibPath(join(dir, "empty"), symOrtRes)).toBeUndefined();
      }

      // 1c. Live compiled Rust astra-reflex binary via production RealtimeReflexHandlers
      const compiledBin = resolvePackagedReflexBinaryPath(REPO_ROOT);
      if (!compiledBin && !hostToolRequired()) {
        ctx.skip(
          announceHostSkip(
            "astra-reflex",
            "hands/astra-reflex binary not built (build with cargo build --release --locked --manifest-path hands/astra-reflex/Cargo.toml)",
          ),
        );
        return;
      }
      expect(compiledBin, "Expected compiled hands/astra-reflex binary in worktree").toBeTruthy();

      const config = new ConfigStore(join(dir, "config.json"));
      await config.load();
      const gov = new ResourceGovernor();
      closers.push(() => gov.dispose());
      const gw = new GameWatch({ file: join(dir, "playlog.json") });

      const ctrl = createRealtimeReflexHandlers({
        config,
        isLocked: () => false,
        getResourceGovernor: () => gov,
        getGameWatch: () => gw,
        reflexBinaryPath: compiledBin,
      });
      closers.push(() => ctrl.dispose());

      // Activating a real intent lease spawns & health-checks the live Rust astra-reflex process
      const cfgRes = await ctrl.configure({ simulateIntentLeaseApp: "blender" });
      expect(cfgRes.ok).toBe(true);
      expect(cfgRes.status.nativeEngine.binaryFound).toBe(true);
      expect(cfgRes.status.nativeEngine.running).toBe(true);
      expect(cfgRes.status.nativeEngine.shmAttached).toBe(true);
      const pid = cfgRes.status.nativeEngine.pid;
      expect(typeof pid).toBe("number");
      if (typeof pid !== "number" || pid <= 0) {
        throw new Error("Expected live positive PID for astra-reflex.");
      }
      expect(isProcessAlive(pid)).toBe(true);

      // Live tick_tier_a through production controller -> compiled Rust binary
      const tickResp = await ctrl.tickTierA({
        now_ms: 1000,
        features: [
          {
            roi_id: "center_ahead",
            occupancy: 0.2,
            luma_mean: 0.3,
            color_match: 0.0,
            flow_vy: 2.0,
            ttc_ms: 140.0,
            detector_class: 0,
            modal_alert: false,
          },
        ],
      });
      expect(tickResp["ok"]).toBe(true);
      const tickResult = tickResp["result"] as Record<string, unknown> | undefined;
      expect(tickResult?.["committed"]).toBe(true);
      expect(tickResult?.["effective_action_dsl"]).toBe("J");

      // Live E-Stop tears down the Rust engine cleanly -> zero orphan process
      const estopRes = await ctrl.triggerEstop("audit_wiring_estop");
      expect(estopRes.ok).toBe(true);
      expect(estopRes.status.estopActive).toBe(true);
      expect(estopRes.status.nativeEngine.running).toBe(false);
      expect(estopRes.status.nativeEngine.pid).toBeNull();
      expect(await waitForProcessExit(pid)).toBe(true);

      // Re-arming & re-ensuring engine works cleanly, ANTICHEAT_HID_LOCKED kills it with 0 orphans,
      // and dispose leaves 0 orphans & unlinks owned OS SHM
      const cleared = await ctrl.clearEstop();
      expect(cleared.ok).toBe(true);
      const ensured = await ctrl.ensureNativeEngineRunning();
      expect(ensured.ok).toBe(true);
      const pid2 = ensured.pid;
      if (typeof pid2 !== "number" || pid2 <= 0) {
        throw new Error("Expected live positive PID on re-ensure.");
      }
      expect(isProcessAlive(pid2)).toBe(true);

      await ctrl.handleAntiCheatLockChanged(true);
      expect(await waitForProcessExit(pid2)).toBe(true);
      expect((await ctrl.getStatus()).nativeEngine.running).toBe(false);

      const shmPath = ctrl.getShmemControlPlane().shmFilePath();
      expect(shmPath).toBeTruthy();
      await ctrl.dispose();
      if (shmPath) {
        expect(existsSync(shmPath)).toBe(false);
      }
    },
    testLimit(20_000),
  );

  it(
    "Gap 2: synchronizes real cross-process 0o600 OS SHM file bidirectionally between Node ShmemControlPlane, live Rust astra-reflex, AND live Rust linux-hands",
    async (ctx) => {
      const reflexBin = resolvePackagedReflexBinaryPath(REPO_ROOT);
      const linuxHandsBin =
        process.platform === "linux" ? resolveNativeHelperBinary("linux", REPO_ROOT) : null;
      const missingBins: string[] = [];
      if (!reflexBin) missingBins.push("hands/astra-reflex");
      if (process.platform === "linux" && !linuxHandsBin) missingBins.push("hands/linux-hands-native");
      if (missingBins.length > 0 && !hostToolRequired()) {
        ctx.skip(
          announceHostSkip(
            "native-shm",
            `${missingBins.join(" and ")} binary not built`,
          ),
        );
        return;
      }
      expect(reflexBin, "Expected compiled hands/astra-reflex binary").toBeTruthy();
      if (process.platform === "linux") {
        expect(linuxHandsBin, "Expected compiled hands/linux-hands-native binary on Linux").toBeTruthy();
      }

      const dir = await realpath(await mkdtemp(join(tmpdir(), "astra-audit-wiring-g2-")));
      tempDirs.push(dir);
      const shmPath = join(dir, "cross-proc-anhf-v2.shm");

      // Node owns and initializes the real OS 0o600 shared-memory file
      const plane = new ShmemControlPlane();
      plane.attachOsShmemFile(shmPath, { unlinkOnClose: true });
      closers.push(async () => {
        plane.closeOsShmemFile();
      });

      const st = await lstat(shmPath);
      expect(st.isFile()).toBe(true);
      expect(st.isSymbolicLink()).toBe(false);
      if (process.platform !== "win32") {
        expect(st.mode & 0o777).toBe(0o600);
      }

      // Security fail-closed: symlinked SHM path and world-writable 0o666 SHM file MUST be rejected
      const symShm = join(dir, "sym.shm");
      let symShmCreated = false;
      try {
        await symlink(shmPath, symShm);
        symShmCreated = true;
      } catch (err) {
        if (process.platform !== "win32" || (err as NodeJS.ErrnoException)?.code !== "EPERM") {
          throw err;
        }
      }
      if (symShmCreated) {
        const badPlane1 = new ShmemControlPlane();
        expect(() => badPlane1.attachOsShmemFile(symShm)).toThrow();
      }

      if (process.platform !== "win32") {
        const permFile = join(dir, "world-writable.shm");
        await writeFile(permFile, Buffer.alloc(4160));
        await chmod(permFile, 0o666);
        const badPlane2 = new ShmemControlPlane();
        expect(() => badPlane2.attachOsShmemFile(permFile)).toThrow();
      }

      // Spawn live Rust astra-reflex (and on Linux concurrently linux-hands) attached to the exact same OS SHM file!
      if (!reflexBin) {
        throw new Error("Expected compiled Rust astra-reflex binary.");
      }
      const reflex = new AstraReflexProcessClient({
        binaryPath: reflexBin,
        shmPath,
      });
      closers.push(() => reflex.dispose());

      let linuxHands: NativeSubstrateSupervisor | null = null;
      if (linuxHandsBin) {
        linuxHands = new NativeSubstrateSupervisor({
          binaryPath: linuxHandsBin,
          shmFilePath: shmPath,
          autoAttachOsShm: true,
        });
        closers.push(async () => {
          linuxHands?.dispose();
        });

        const hello = await linuxHands.start();
        expect(hello.authenticated).toBe(true);
        expect(hello.capabilities).toContain("shm_attach");

        const lhInit = await linuxHands.call<{
          backing: string;
          protocolVersion: number;
          controlEpoch: number;
          safetyFlags: number;
        }>("shm_status", {});
        expect(lhInit.backing).toBe("posix_file_mmap");
        expect(lhInit.protocolVersion).toBe(2);
      }

      const rfInit = await reflex.shmStatus();
      expect(rfInit.ok).toBe(true);
      expect(rfInit.result?.version).toBe(2);

      // Direction A (Node -> Rust process(es)):
      // Node writes TAKEOVER_ABORT + bumps control_epoch -> live Rust binaries see it immediately!
      const takeoverRes = plane.triggerPhysicalTakeover(
        ShmemTakeoverTier.WAYLAND_CURSOR_DIVERGENCE,
        BigInt(123456),
      );
      const epochAfterTakeover = Number(takeoverRes.epoch);
      const rfAfterTakeover = await reflex.shmStatus();
      expect(rfAfterTakeover.result?.control_epoch).toBe(epochAfterTakeover);
      expect(
        ((rfAfterTakeover.result?.safety_flags ?? 0) & ShmemSafetyFlags.TAKEOVER_ABORT) !== 0,
      ).toBe(true);

      if (linuxHands) {
        const lhAfterTakeover = await linuxHands.call<{
          controlEpoch: number;
          safetyFlags: number;
        }>("shm_status", {});
        expect(lhAfterTakeover.controlEpoch).toBe(epochAfterTakeover);
        expect((lhAfterTakeover.safetyFlags & ShmemSafetyFlags.TAKEOVER_ABORT) !== 0).toBe(true);
      }

      // Direction B (Node -> Rust process(es)): ANTICHEAT_HID_LOCKED propagates immediately
      const epochAfterAc = Number(plane.triggerAntiCheatLock().epoch);
      const rfAfterAc = await reflex.shmStatus();
      expect(rfAfterAc.result?.control_epoch).toBe(epochAfterAc);
      expect(rfAfterAc.result?.anticheat_hid_locked).toBe(true);
      expect(rfAfterAc.result?.lease_state).toBe(ShmemLeaseState.LOCKED_ANTICHEAT);

      if (linuxHands) {
        const lhAfterAc = await linuxHands.call<{
          controlEpoch: number;
          safetyFlags: number;
          leaseState: number;
        }>("shm_status", {});
        expect(lhAfterAc.controlEpoch).toBe(epochAfterAc);
        expect((lhAfterAc.safetyFlags & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0).toBe(true);
        expect(lhAfterAc.leaseState).toBe(ShmemLeaseState.LOCKED_ANTICHEAT);
      }

      // Direction C (Rust linux-hands -> Node + Rust astra-reflex on Linux; or Node clear on non-Linux):
      let baselineEpoch: number;
      if (linuxHands) {
        const lhUnlock = await linuxHands.call<{ controlEpoch: number; safetyFlags: number }>(
          "shm_control",
          { action: "anticheat_unlock" },
        );
        expect(Number(plane.controlEpoch())).toBe(lhUnlock.controlEpoch);
        expect((plane.safetyFlags() & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) === 0).toBe(true);
        baselineEpoch = lhUnlock.controlEpoch;
      } else {
        baselineEpoch = Number(plane.clearSafetyFlag(ShmemSafetyFlags.ANTICHEAT_HID_LOCKED));
      }

      // Direction D (Rust astra-reflex -> Node + Rust linux-hands):
      // astra-reflex raises E-Stop/ANTICHEAT_HID_LOCKED in mmap -> Node (& linux-hands) immediately observe it!
      await reflex.estop("anticheat_hid_locked");
      const epochFromReflex = Number(plane.controlEpoch());
      expect(epochFromReflex).toBeGreaterThan(baselineEpoch);
      expect((plane.safetyFlags() & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0).toBe(true);

      if (linuxHands) {
        const lhAfterReflexEstop = await linuxHands.call<{
          controlEpoch: number;
          safetyFlags: number;
        }>("shm_status", {});
        expect(lhAfterReflexEstop.controlEpoch).toBe(epochFromReflex);
        expect((lhAfterReflexEstop.safetyFlags & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0).toBe(true);
      }

      // Clean shutdown leaves 0 orphans and unlinks owned SHM file
      const reflexPid = reflex.pid();
      await reflex.dispose();
      linuxHands?.dispose();
      plane.closeOsShmemFile();
      if (reflexPid) {
        expect(await waitForProcessExit(reflexPid)).toBe(true);
      }
      expect(existsSync(shmPath)).toBe(false);
    },
    testLimit(20_000),
  );

  it("Gap 3: OnnxSpanVerifier fails honest when model is absent (NEVER entailed: true) and registers pinned Apache-2.0 nli-deberta-v3-xsmall-ONNX in HELPER_MODELS", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-audit-wiring-g3-"));
    tempDirs.push(dir);
    const missingModelDir = join(dir, "absent-nli-model");

    // 3a. Missing ONNX model MUST NEVER rubber-stamp entailed: true
    const verifier = new OnnxSpanVerifier({ modelDir: missingModelDir });
    expect(verifier.isModelOnDisk()).toBe(false);

    const pair = await verifier.scorePair(
      "Observed test output: 0 passed, 5 failed.",
      "All 5 tests passed completely with zero errors.",
    );
    expect(pair.entailed).toBe(false);
    expect(pair.entailed).not.toBe(true);
    expect(pair.available).toBe(false);
    expect(pair.skipped).toBe(true);
    expect(pair.status).toBe("unavailable");
    expect(pair.label).toBe("unavailable");
    expect(pair.score).toBeNull();
    expect(pair.skippedReason).toBeTruthy();

    const entailment = await verifier.scoreEntailment(
      "File src/foo.ts was never edited.",
      "I updated src/foo.ts.",
    );
    expect(entailment.entailed).toBe(false);
    expect(entailment.available).toBe(false);
    expect(entailment.skipped).toBe(true);

    // 3a-ii. Tampered / SHA-256-mismatched ONNX model on disk ALSO NEVER returns entailed: true
    const tamperedDir = join(dir, "tampered-nli-model");
    await import("node:fs/promises").then(({ mkdir }) =>
      mkdir(join(tamperedDir, "onnx"), { recursive: true }),
    );
    await writeFile(join(tamperedDir, "onnx", "model_int8.onnx"), Buffer.from("tampered-weights"));
    await writeFile(join(tamperedDir, "tokenizer.json"), JSON.stringify({ model: { vocab: [] } }));
    await writeFile(join(tamperedDir, "config.json"), JSON.stringify({ model_type: "deberta-v2" }));
    const tamperedVerifier = new OnnxSpanVerifier({ modelDir: tamperedDir });
    const tamperedPair = await tamperedVerifier.scorePair(
      "Observed test output: 0 passed, 5 failed.",
      "All 5 tests passed completely.",
    );
    expect(tamperedPair.entailed).toBe(false);
    expect(tamperedPair.available).toBe(false);
    expect(tamperedPair.skipped).toBe(true);
    expect(tamperedPair.status).toBe("unavailable");

    // 3a-iii. Runtime inference exception inside session.run MUST fail honest without throwing
    const crashingVerifier = new OnnxSpanVerifier({ modelDir: missingModelDir });
    const internal = crashingVerifier as unknown as {
      session: { inputNames: string[]; outputNames: string[]; run: () => Promise<never> };
      tokenizer: { encodePair: () => { inputIds: BigInt64Array; attentionMask: BigInt64Array; tokenTypeIds: BigInt64Array; dims: [number, number] } };
      ortMod: { Tensor: new (type: string, data: BigInt64Array, dims: [number, number]) => unknown };
      ensureLoaded: () => Promise<boolean>;
    };
    internal.ensureLoaded = async () => true;
    internal.tokenizer = {
      encodePair: () => ({
        inputIds: new BigInt64Array([1n, 2n]),
        attentionMask: new BigInt64Array([1n, 1n]),
        tokenTypeIds: new BigInt64Array([0n, 0n]),
        dims: [1, 2],
      }),
    };
    internal.ortMod = {
      Tensor: class {
        readonly type: string;
        readonly data: BigInt64Array;
        readonly dims: [number, number];
        constructor(type: string, data: BigInt64Array, dims: [number, number]) {
          this.type = type;
          this.data = data;
          this.dims = dims;
        }
      },
    };
    internal.session = {
      inputNames: ["input_ids", "attention_mask"],
      outputNames: ["logits"],
      run: async () => {
        throw new Error("Simulated ORT runtime crash");
      },
    };
    const crashedPair = await crashingVerifier.scorePair(
      "Observed test output: 0 passed, 5 failed.",
      "All 5 tests passed.",
    );
    expect(crashedPair.entailed).toBe(false);
    expect(crashedPair.available).toBe(false);
    expect(crashedPair.skipped).toBe(true);
    expect(crashedPair.status).toBe("unavailable");
    expect(crashedPair.skippedReason).toContain("Simulated ORT runtime crash");

    // 3b. CpuSpanVerifier.verifyAsync handles unavailable ONNX cleanly:
    //     - Does NOT falsely flag grounded claims as contradicted
    //     - Does NOT count unavailable calls as verified ONNX calls
    //     - Preserves deterministic failure detection and surfaces onnxAvailable: false + onnxSkippedReason
    const cpuVerifier = new CpuSpanVerifier({ onnxAdapter: verifier });

    const okReceipts = buildToolReceiptsFromCalls([
      {
        tool: "run_command",
        input: '{"command":"npm run build"}',
        result: "Build finished: exited with code 0.",
        outcome: "done",
        asked: false,
        ms: 12,
      },
    ]);
    const grounded = await cpuVerifier.verifyAsync(
      "The build exited with code 0.",
      okReceipts,
      "Build finished: exited with code 0.",
    );
    expect(grounded.verified).toBe(true);
    expect(grounded.onnxAvailable).toBe(false);
    expect(grounded.onnxSkippedReason).toBeTruthy();
    expect(grounded.verifierCalls).toBe(0);

    const failedReceipts = buildToolReceiptsFromCalls([
      {
        tool: "run_command",
        input: '{"command":"npm test"}',
        result: "Exit code 1\n3 failed",
        outcome: "failed",
        asked: false,
        ms: 15,
      },
    ]);
    const ungrounded = await cpuVerifier.verifyAsync(
      "I edited src/secret.ts and all 12 tests passed!",
      failedReceipts,
      "Exit code 1\n3 failed",
    );
    expect(ungrounded.verified).toBe(false);
    expect(ungrounded.onnxAvailable).toBe(false);
    expect(ungrounded.verifierCalls).toBe(0);

    // 3c. Pinned Apache-2.0 nli-deberta-v3-xsmall-ONNX registered in HELPER_MODELS & HELPER_HUB_PINS
    const spec = HELPER_MODELS.nliSpanVerifier;
    expect(spec).toBeDefined();
    expect(spec.repo).toBe("onnx-community/nli-deberta-v3-xsmall-ONNX");
    expect(spec.files).toContain("onnx/model_int8.onnx");
    expect(spec.files).toContain("tokenizer.json");
    expect(spec.files).toContain("config.json");
    const hubPin = HELPER_HUB_PINS[spec.repo];
    expect(hubPin?.revision).toBe("e8b96a58cbfed9e8d43932208db32a2a74a98e51");
    expect(hubPin?.files["onnx/model_int8.onnx"]?.sha256).toBe(
      "917be49acaa1b850ff0328437f0b29fdf901381295ec098962224ab50807593e",
    );
    expect(hubPin?.files["onnx/model_int8.onnx"]?.size).toBe(90_681_655);
    expect(NLI_DEBERTA_V3_XSMALL_PIN.spdxLicense).toBe("Apache-2.0");
    expect(NLI_DEBERTA_V3_XSMALL_PIN.onnx.sha256).toBe(
      "917be49acaa1b850ff0328437f0b29fdf901381295ec098962224ab50807593e",
    );
    expect(NLI_DEBERTA_V3_XSMALL_PIN.onnx.size).toBe(90_681_655);
  });

  it(
    "Gap 4: persists real @matter/main CASE operational credentials in encrypted matter-fabric-kv.enc across full controller restart with 0 plaintext bytes on disk",
    async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "astra-audit-wiring-g4-"));
      tempDirs.push(dataDir);
      const passphrase = "audit-wiring-matter-restart-secret";

      // Start a live @matter/main ServerNode hosting ExtendedColorLight (OnOff + LevelControl)
      const virtualNode = await startLocalMatter14DeviceServer(
        {
          "studio-lamp": { onOff: false, currentLevel: 50, colorTemperatureMireds: 360 },
        },
        { passcode: 20202021, discriminator: 3840 },
      );
      closers.push(() => virtualNode.stop());

      // Controller #1: cold boot writes 0 files (CLM-60)
      const store1 = new EncryptedStore({ dataDir, passphrase });
      const ctrl1 = new Matter14LocalController({ encryptedStore: store1 });
      closers.push(() => ctrl1.close());

      expect(existsSync(join(dataDir, MATTER_FABRIC_STATE_SEALED_FILE))).toBe(false);
      expect(existsSync(join(dataDir, MATTER_FABRIC_KV_SEALED_FILE))).toBe(false);

      // Commission once via QR pairing code -> PASE + CASE
      const commissioned = await ctrl1.commissionWithPairingCode({
        pairingCode: virtualNode.qrPairingCode,
        nodeId: "studio-lamp",
        name: "Studio Desk Lamp",
        roomId: "studio",
        host: virtualNode.host,
        port: virtualNode.port,
        clusters: [MATTER_1_4_CLUSTERS.OnOff, MATTER_1_4_CLUSTERS.LevelControl],
      });
      expect(commissioned.fabricCommissioned).toBe(true);
      expect(commissioned.matterPeerId).toBeTruthy();

      // Actuate once in Controller #1
      const firstToggle = await ctrl1.invokeCommand(
        "studio-lamp",
        "OnOff",
        "on",
        {},
        { confirm: () => true },
      );
      expect(firstToggle.state["onOff"]).toBe(true);
      expect(virtualNode.getNodeState("studio-lamp")?.onOff).toBe(true);

      // Close Controller #1 completely (destroying all in-memory @matter/main state)
      await ctrl1.close();

      // Verify encrypted persistence files exist and ZERO plaintext Matter files exist
      expect(existsSync(join(dataDir, MATTER_FABRIC_STATE_SEALED_FILE))).toBe(true);
      expect(existsSync(join(dataDir, MATTER_FABRIC_KV_SEALED_FILE))).toBe(true);
      const diskFiles = await listAllFilesRecursive(dataDir);
      // Only EncryptedStore's own wrapped key-slots file is allowed outside .enc
      const nonEncFiles = diskFiles.filter((f) => !f.endsWith(".enc"));
      expect(
        nonEncFiles.every((f) => f.endsWith("key-slots.json")),
        `Unexpected non-.enc files in dataDir: ${JSON.stringify(nonEncFiles)}`,
      ).toBe(true);

      // Scan EVERY byte of EVERY file under dataDir for plaintext leaks!
      const peerId = commissioned.matterPeerId ?? "";
      expect(peerId.length).toBeGreaterThan(0);
      const forbiddenNeedles = [
        "studio-lamp",
        "Studio Desk Lamp",
        "20202021",
        "127.0.0.1",
        "astra-matter-ctrl",
        "OnOff",
        "LevelControl",
        peerId,
      ];
      for (const filePath of diskFiles) {
        const raw = await readFile(filePath);
        const utf8 = raw.toString("utf8");
        const latin1 = raw.toString("latin1");
        for (const needle of forbiddenNeedles) {
          expect(utf8.includes(needle), `Plaintext needle "${needle}" leaked in ${filePath}`).toBe(
            false,
          );
          expect(
            latin1.includes(needle),
            `Plaintext needle "${needle}" leaked in ${filePath} (latin1)`,
          ).toBe(false);
        }
      }

      // Controller #2: brand-new instance from same dataDir, NO re-pairing!
      const store2 = new EncryptedStore({ dataDir, passphrase });
      const ctrl2 = new Matter14LocalController({ encryptedStore: store2 });
      closers.push(() => ctrl2.close());

      await ctrl2.load();
      const devicesAfterRestart = ctrl2.listDevices();
      expect(devicesAfterRestart).toHaveLength(1);
      expect(devicesAfterRestart[0]?.nodeId).toBe("studio-lamp");
      expect(devicesAfterRestart[0]?.fabricCommissioned).toBe(true);
      expect(devicesAfterRestart[0]?.matterPeerId).toBe(commissioned.matterPeerId);

      // Read cluster state over persisted CASE operational credentials WITHOUT re-pairing!
      const readAfterRestart = await ctrl2.readCluster("studio-lamp", "OnOff");
      expect(readAfterRestart.transportKind).toBe("matter-js-pase-case");
      expect(readAfterRestart.attributes["onOff"]).toBe(true);

      // Actuate LevelControl AND OnOff over persisted CASE session WITHOUT re-pairing!
      const levelAfterRestart = await ctrl2.invokeCommand(
        "studio-lamp",
        "LevelControl",
        "moveToLevel",
        { level: 180, transitionTime: 0 },
        { confirm: () => true },
      );
      expect(levelAfterRestart.state["currentLevel"]).toBe(180);
      expect(virtualNode.getNodeState("studio-lamp")?.currentLevel).toBe(180);

      const offAfterRestart = await ctrl2.invokeCommand(
        "studio-lamp",
        "OnOff",
        "off",
        {},
        { confirm: () => true },
      );
      expect(offAfterRestart.state["onOff"]).toBe(false);
      expect(virtualNode.getNodeState("studio-lamp")?.onOff).toBe(false);

      await ctrl2.close();
    },
    testLimit(25_000),
  );
});
