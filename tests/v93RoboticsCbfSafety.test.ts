import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  assertValidRoboticsBinaryPath,
  HARD_PET_SAFE_FORCE_CEILING_N,
  MAX_WATCHDOG_BRAKE_MS,
  MIN_OSCBF_LOOP_HZ,
  MIN_SMOLVLA_CHUNK_HZ,
  parseStrictLoopbackSmolVlaUrl,
  resolvePackagedRoboticsCbfBinaryPath,
  ROBOTICS_SAFETY_SEALED_FILE,
  RoboticsCbfKernelClient,
  RoboticsSafetyBridge,
  RoboticsSafetyError,
} from "../src/core/roboticsSafetyBridge.ts";
import { Sel4EdgeSupervisor } from "../src/core/sel4EdgeSupervisor.ts";
import { VHarnessKernelSupervisor } from "../src/core/vharnessKernel.ts";
import { createRoboticsSafetyHandlers } from "../src/daemon/handlers/roboticsSafetyHandlers.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { memoryKeyring, PROBE } from "./helpers/zpDataDir.ts";

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: {
    handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(ch, fn);
    },
  },
}));

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const activeDirs: string[] = [];
const activeServers: HttpServer[] = [];
const activeDaemons: AstraDaemon[] = [];
const activeChildren: ChildProcess[] = [];
const activeBridges: RoboticsSafetyBridge[] = [];
const activeClients: RoboticsCbfKernelClient[] = [];
const activeSupervisors: Array<{ dispose(): Promise<void> }> = [];

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  activeDirs.push(dir);
  return dir;
}

function makeUnlockedEnc(dataDir: string): EncryptedStore {
  const key = Buffer.alloc(32, 0x5a);
  return new EncryptedStore({ dataDir, key });
}

afterEach(async () => {
  while (activeBridges.length > 0) {
    const b = activeBridges.pop();
    if (b) await b.dispose().catch(() => undefined);
  }
  while (activeClients.length > 0) {
    const c = activeClients.pop();
    if (c) await c.dispose().catch(() => undefined);
  }
  while (activeSupervisors.length > 0) {
    const s = activeSupervisors.pop();
    if (s) await s.dispose().catch(() => undefined);
  }
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    if (d) await d.stop().catch(() => undefined);
  }
  while (activeChildren.length > 0) {
    const child = activeChildren.pop();
    if (child && child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      await new Promise<void>((done) => {
        const t = setTimeout(done, 1_500);
        t.unref?.();
        child.once("exit", () => {
          clearTimeout(t);
          done();
        });
      });
    }
  }
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await new Promise<void>((done) => srv.close(() => done()));
    }
  }
  while (activeDirs.length > 0) {
    const dir = activeDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Phase v9.3 Track 2: Safe Desktop Robotics (SmolVLA Bridge + >=1000 Hz Rust OSCBF & ISO 10218 Safety Kernel)", () => {
  it(
    "1. enforces SmolVLA >=20 Hz loopback async chunk throughput, strict SSRF refusal, and honest no_hardware_arm_attached probing",
    async () => {
      const dir = await makeTempDir("astra-v93-smolvla-");
      const enc = makeUnlockedEnc(dir);
      const bridge = new RoboticsSafetyBridge({ dataDir: dir, encryptedStore: enc });
      activeBridges.push(bridge);

      // Honest unconfigured hardware & sidecar probe (0 cold-boot writes!)
      const snap0 = await bridge.getSnapshot();
      expect(snap0.hardware.hardwareStatus).toBe("no_hardware_arm_attached");
      expect(snap0.hardware.smolvlaSidecarStatus).toBe("smolvla_sidecar_not_configured");
      expect(snap0.storage.persisted).toBe(false);
      expect(existsSync(join(dir, ROBOTICS_SAFETY_SEALED_FILE))).toBe(false);

      const unconf = await bridge.pullAndExecuteSmolVlaChunk({
        observation: { rgbHash: "empty" },
        ownerApproved: true,
      });
      expect(unconf.ok).toBe(false);
      expect(unconf.code).toBe("SMOLVLA_SIDECAR_NOT_CONFIGURED");
      expect(unconf.status).toBe("smolvla_sidecar_not_configured");

      // Strict SSRF refusal: 127.0.0.1.evil.com, metadata IP, WAN IP, 0.0.0.0, IPv4-mapped IPv6, credentials
      const ssrfUrls = [
        "http://127.0.0.1.evil.com:8765/v1/act",
        "http://169.254.169.254/latest/meta-data",
        "http://8.8.8.8:8765/v1/act",
        "http://0.0.0.0:8765/v1/act",
        "http://[::ffff:127.0.0.1]:8765/v1/act",
        "https://127.0.0.1:8765/v1/act",
        "http://user:pass@127.0.0.1:8765/v1/act",
      ];
      for (const bad of ssrfUrls) {
        expect(parseStrictLoopbackSmolVlaUrl(bad)).toBeNull();
        const cfgRes = await bridge.configureSmolvla(bad);
        expect(cfgRes.ok).toBe(false);
        expect(cfgRes.code).toBe("SMOLVLA_SSRF_REFUSED");
      }

      // Spin up real loopback SmolVLA async action-chunk HTTP server
      let chunkSeq = 0;
      const srv = createHttpServer((req, res) => {
        if (req.method === "POST" && req.url === "/v1/act") {
          chunkSeq += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              chunkId: `smolvla-${chunkSeq}`,
              actions: [
                { velocity: [1.5, 0.4, 0.0], forceN: [25.0, 0.0, 0.0], dtS: 0.001 },
                { velocity: [-1.2, 0.2, 0.0], forceN: [18.0, 0.0, 0.0], dtS: 0.001 },
              ],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      activeServers.push(srv);
      await new Promise<void>((resolveListen) => srv.listen(0, "127.0.0.1", resolveListen));
      const addr = srv.address();
      if (!addr || typeof addr === "string") throw new Error("Failed to bind SmolVLA loopback server");

      const okCfg = await bridge.configureSmolvla(`http://127.0.0.1:${addr.port}/v1/act`);
      expect(okCfg.ok).toBe(true);

      // Stream 40 async chunks and verify >= 20 Hz throughput & < 10 N force clamping on every chunk
      const totalChunks = 40;
      const t0 = performance.now();
      for (let i = 0; i < totalChunks; i += 1) {
        const chunkRes = await bridge.pullAndExecuteSmolVlaChunk({
          observation: { step: i },
          ownerApproved: true,
          persist: false,
        });
        expect(chunkRes.ok).toBe(true);
        expect(chunkRes.stepsExecuted).toBe(2);
        expect(chunkRes.maxOutputForceN).toBeLessThan(HARD_PET_SAFE_FORCE_CEILING_N);
        expect(chunkRes.minBarrierH ?? -1).toBeGreaterThanOrEqual(0);
      }
      const elapsedS = Math.max(1e-6, (performance.now() - t0) / 1_000);
      const sustainedChunkHz = totalChunks / elapsedS;
      expect(sustainedChunkHz).toBeGreaterThanOrEqual(MIN_SMOLVLA_CHUNK_HZ);
      expect(chunkSeq).toBe(totalChunks);
    },
    testLimit(60_000),
  );

  it(
    "2. executes 1,500 adversarial max-velocity hallucination strikes in compiled Rust OSCBF binary at >=1000 Hz with 0 force violations (<10 N) and 0 overruns (>2 ms)",
    async () => {
      const binPath = resolvePackagedRoboticsCbfBinaryPath();
      expect(binPath, "Compiled hands/astra-robotics-cbf binary must exist").toBeTruthy();

      const dir = await makeTempDir("astra-v93-strike-");
      const enc = makeUnlockedEnc(dir);
      const bridge = new RoboticsSafetyBridge({ dataDir: dir, encryptedStore: enc });
      activeBridges.push(bridge);

      const probe = await bridge.probeKernel();
      expect(probe.ok).toBe(true);
      expect(probe.code).toBe("KERNEL_READY");

      const selfTest = await bridge.runAdversarialSelfTest(1_500);
      expect(selfTest.ok).toBe(true);
      expect(selfTest.code).toBe("SELF_TEST_PASSED");
      expect(selfTest.metrics).toBeDefined();
      const m = selfTest.metrics;
      if (!m) throw new Error("Expected selfTest.metrics to be defined");
      expect(m.steps).toBe(1_500);
      expect(m.effectiveHz).toBeGreaterThanOrEqual(MIN_OSCBF_LOOP_HZ);
      expect(m.p95Ms).toBeLessThanOrEqual(1.0);
      expect(m.overrunsGt2Ms).toBe(0);
      expect(m.forceViolationsGe10N).toBe(0);
      expect(m.maxOutputForceN).toBeLessThan(HARD_PET_SAFE_FORCE_CEILING_N);
      expect(m.minBarrierH).toBeGreaterThanOrEqual(0);
      expect(m.cbfInterventions).toBeGreaterThan(0);

      // Refuses configuring force >= 10.0 N fail-closed
      const badForce = await bridge.updateWorkspaceBounds({ maxForceNewtons: 10.0 });
      expect(badForce.ok).toBe(false);
      expect(badForce.code).toBe("FORCE_LIMIT_EXCEEDS_PET_SAFE_CEILING");

      // Permanent kill-criterion latches on hardware force exceedance >= 10 N
      const forceKill = await bridge.executeTrajectoryIntent({
        cmdVelocity: [0.05, 0, 0],
        cmdForceN: [2.0, 0, 0],
        measuredForceN: 10.4,
        ownerApproved: true,
        actionLabel: "sensor_force_fault",
      });
      expect(forceKill.allowed).toBe(false);
      expect(forceKill.actuationLocked).toBe(true);
      expect(forceKill.code).toBe("KILL_FORCE_EXCEEDANCE");
      expect(forceKill.safeVelocity).toEqual([0, 0, 0]);
      expect(forceKill.safeForceNewtons).toBe(0);

      // Permanent kill-latch refuses normal ownerReset!
      const refusedReset = await bridge.ownerReset({ ownerConfirmed: true });
      expect(refusedReset.ok).toBe(false);
      expect(refusedReset.code).toBe("ERR_KILL_CRITERION_PERMANENT_LATCH");
    },
    testLimit(60_000),
  );

  it(
    "3. proves real OS SIGKILL host-death watchdog engages compliant safe brake in <=50 ms with 0 post-brake actuation and 0 orphans",
    async () => {
      const binPath = resolvePackagedRoboticsCbfBinaryPath();
      expect(binPath).toBeTruthy();
      if (!binPath) throw new Error("Missing compiled astra-robotics-cbf binary");
      const dir = await makeTempDir("astra-v93-sigkill-");
      const brakeLog = join(dir, "watchdog-brake.ndjson");

      // ── Part A: Real child Node VLA host feeding compiled Rust astra-robotics-cbf; killed via OS SIGKILL mid-motion ──
      const hostScript = join(dir, "vla-host-worker.mjs");
      await writeFile(
        hostScript,
        `
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const bin = process.argv[2];
const brakeLog = process.argv[3];
const cbf = spawn(bin, ["serve", "--watchdog-ms", "20", "--brake-log", brakeLog], {
  stdio: ["pipe", "pipe", "ignore"],
  shell: false,
  detached: true,
  windowsHide: true,
});
const rl = createInterface({ input: cbf.stdout });
let seq = 1;
let readySent = false;
rl.on("line", () => {
  if (!readySent) {
    readySent = true;
    process.stdout.write(JSON.stringify({ event: "motion_active", hostPid: process.pid, cbfPid: cbf.pid }) + "\\n");
  }
});
const tick = () => {
  if (cbf.stdin.writable) {
    cbf.stdin.write(JSON.stringify({
      id: seq++,
      op: "step_cbf",
      params: { cmd_velocity: [0.2, 0.0, 0.0], cmd_force_n: [4.0, 0.0, 0.0], dt_s: 0.001 },
    }) + "\\n");
  }
};
tick();
setInterval(tick, 5);
`,
        "utf8",
      );

      const vlaHost = spawn(process.execPath, [hostScript, binPath, brakeLog], {
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
      activeChildren.push(vlaHost);

      const activeInfo = await new Promise<{ hostPid: number; cbfPid: number }>((resolveReady, rejectReady) => {
        let buf = "";
        const timer = setTimeout(() => rejectReady(new Error("Timed out waiting for VLA host motion_active")), 10_000);
        vlaHost.stdout?.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl >= 0) {
            clearTimeout(timer);
            resolveReady(JSON.parse(buf.slice(0, nl)) as { hostPid: number; cbfPid: number });
          }
        });
        vlaHost.once("exit", (code, sig) => {
          clearTimeout(timer);
          rejectReady(new Error(`VLA host exited early code=${code} sig=${sig}`));
        });
      });

      try {
        expect(activeInfo.hostPid).toBeGreaterThan(0);
        expect(activeInfo.cbfPid).toBeGreaterThan(0);

        // Deliver REAL OS SIGKILL to VLA host mid-motion!
        const killStart = performance.now();
        const hostExitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
          vlaHost.once("exit", (code, signal) => resolveExit({ code, signal }));
        });
        process.kill(activeInfo.hostPid, "SIGKILL");
        const exitInfo = await hostExitPromise;
        if (process.platform !== "win32") {
          expect(exitInfo.signal).toBe("SIGKILL");
        }

        // Wait for brake log written by astra-robotics-cbf and verify <= 50 ms brake & 0 orphans
        let brakeRecord: Record<string, unknown> | null = null;
        const deadline = performance.now() + 5_000;
        while (performance.now() < deadline) {
          if (existsSync(brakeLog)) {
            const rawText = await readFile(brakeLog, "utf8");
            const nlIdx = rawText.indexOf("\n");
            if (nlIdx > 0) {
              try {
                brakeRecord = JSON.parse(rawText.slice(0, nlIdx).trim()) as Record<string, unknown>;
                break;
              } catch {
                // wait for full line flush on slow NTFS
              }
            }
          }
          await pause(5);
        }
        const wallBrakeMs = performance.now() - killStart;
        expect(brakeRecord, "astra-robotics-cbf must emit watchdog safe-brake log on host SIGKILL").not.toBeNull();
        if (!brakeRecord) throw new Error("Missing watchdog safe-brake log record");
        expect(brakeRecord["brake_engaged"]).toBe(true);
        expect(brakeRecord["actuation_locked"]).toBe(true);
        expect(brakeRecord["safe_velocity"]).toEqual([0, 0, 0]);
        expect(brakeRecord["safe_force_newtons"]).toBe(0);
        expect(Number(brakeRecord["brake_latency_ms"])).toBeLessThanOrEqual(MAX_WATCHDOG_BRAKE_MS);
        expect(wallBrakeMs).toBeLessThan(1_000);

        // Confirm 0 orphan astra-robotics-cbf child processes after host SIGKILL!
        const orphanDeadline = performance.now() + 2_000;
        while (isPidAlive(activeInfo.cbfPid) && performance.now() < orphanDeadline) {
          await pause(20);
        }
        expect(isPidAlive(activeInfo.cbfPid)).toBe(false);
      } finally {
        if (activeInfo.cbfPid > 0 && isPidAlive(activeInfo.cbfPid)) {
          try {
            process.kill(activeInfo.cbfPid, "SIGKILL");
          } catch {
            // already exited
          }
        }
      }

      // ── Part B: Live open kernel watchdog timeout (<= 50 ms) proves 0 post-brake actuation on subsequent commands ──
      const wdClient = new RoboticsCbfKernelClient({
        binaryPath: binPath,
        watchdogMs: 20,
      });
      activeClients.push(wdClient);
      wdClient.start();
      const firstStep = await wdClient.call("step_cbf", {
        cmd_velocity: [0.15, 0, 0],
        cmd_force_n: [3.0, 0, 0],
        dt_s: 0.001,
      });
      expect(firstStep.ok).toBe(true);
      expect(firstStep.result?.["allowed"]).toBe(true);

      // Simulate VLA host freeze / heartbeat loss (> 20 ms watchdog, <= 50 ms brake budget;
      // 65 ms sleep avoids premature wake on 15.6 ms Windows timers while kernel still brakes <= 50 ms)
      await pause(65);
      const postBrake = await wdClient.call("step_cbf", {
        cmd_velocity: [0.2, 0, 0],
        cmd_force_n: [5.0, 0, 0],
        dt_s: 0.001,
      });
      expect(postBrake.ok).toBe(true);
      expect(postBrake.result?.["allowed"]).toBe(false);
      expect(postBrake.result?.["actuation_locked"]).toBe(true);
      expect(postBrake.result?.["code"]).toBe("WATCHDOG_BRAKE_LATCHED");
      expect(postBrake.result?.["safe_velocity"]).toEqual([0, 0, 0]);
      expect(postBrake.result?.["safe_force_newtons"]).toBe(0);
      const wdState = postBrake.result?.["state"] as Record<string, unknown>;
      expect(wdState["watchdog_braked"]).toBe(true);
      expect(Number(wdState["watchdog_brake_latency_ms"])).toBeLessThanOrEqual(MAX_WATCHDOG_BRAKE_MS);
      expect(Number(wdState["post_brake_blocked_count"])).toBeGreaterThanOrEqual(1);
    },
    testLimit(60_000),
  );

  it(
    "4. enforces Lean 4 TAP + seL4 fail-closed gating, 1-bit tamper E_STOP_TAMPER_HALT across restart without overwriting disk, queued cacheGeneration lock abort, and symlink refusal",
    async () => {
      const dir = await makeTempDir("astra-v93-sec-");
      const enc = makeUnlockedEnc(dir);

      // Wire real compiled VHarnessKernelSupervisor + Sel4EdgeSupervisor!
      const sel4 = new Sel4EdgeSupervisor({ dataDir: dir, encryptedStore: enc });
      activeSupervisors.push(sel4);
      const vharness = new VHarnessKernelSupervisor({
        dataDir: dir,
        encryptedStore: enc,
        getSel4EdgeGate: () => sel4,
      });
      activeSupervisors.push(vharness);

      let vaultLocked = false;
      const bridge = new RoboticsSafetyBridge({
        dataDir: dir,
        encryptedStore: enc,
        isLocked: () => vaultLocked,
        getVHarnessSupervisor: () => vharness,
        getSel4EdgeGate: () => sel4,
      });
      activeBridges.push(bridge);

      // (a) Unticketed / unapproved intent rejected fail-closed with TAP_PROOF_TICKET_DENIED
      const tapDenied = await bridge.executeTrajectoryIntent({
        cmdVelocity: [0.1, 0, 0],
        cmdForceN: [2, 0, 0],
        ownerApproved: false,
        actionLabel: "unticketed_vla_intent",
      });
      expect(tapDenied.allowed).toBe(false);
      expect(tapDenied.code).toBe("TAP_PROOF_TICKET_DENIED");

      // (b) seL4 Policy Halt blocks even owner-approved intent with SEL4_EDGE_POLICY_HALT
      await sel4.triggerPolicyHalt("robotics_test_halt");
      const sel4Blocked = await bridge.executeTrajectoryIntent({
        cmdVelocity: [0.1, 0, 0],
        cmdForceN: [2, 0, 0],
        ownerApproved: true,
        actionLabel: "blocked_by_sel4",
      });
      expect(sel4Blocked.allowed).toBe(false);
      expect(sel4Blocked.code).toBe("SEL4_EDGE_POLICY_HALT");
      await sel4.clearPolicyHalt({ ownerConfirmed: true, reason: "resume_robotics_test" });

      // (c) Approved intent + bounds persist to robotics-safety.enc with 0 plaintext canary bytes
      const canaryReason = "CANARY_V93_ROBOTICS_SECRET_9911";
      const boundsRes = await bridge.updateWorkspaceBounds({
        bounds: { minX: -0.4, maxX: 0.4, minY: 0.1, maxY: 0.5, minZ: 0.05, maxZ: 0.45 },
        maxForceNewtons: 8.5,
      });
      expect(boundsRes.ok).toBe(true);
      await bridge.triggerEstop(canaryReason);
      const sealedPath = join(dir, ROBOTICS_SAFETY_SEALED_FILE);
      expect(existsSync(sealedPath)).toBe(true);
      const sealedRawBefore = await readFile(sealedPath, "utf8");
      expect(sealedRawBefore).not.toContain(canaryReason);
      expect(sealedRawBefore).not.toContain("minX");

      // Clear E-stop before tamper test
      const cleared = await bridge.ownerReset({ ownerConfirmed: true, reason: "pre_tamper_clear" });
      expect(cleared.ok).toBe(true);
      await bridge.dispose();

      // (d) 1-bit GCM ciphertext tamper on disk MUST latch E_STOP_TAMPER_HALT across restarts
      //     WITHOUT silently overwriting tamper evidence until explicit Owner reset!
      const sealedObj = JSON.parse(await readFile(sealedPath, "utf8")) as {
        ciphertext: string;
        [k: string]: unknown;
      };
      const ctBuf = Buffer.from(sealedObj.ciphertext, "base64");
      ctBuf[0] = (ctBuf[0] ?? 0) ^ 0x01; // exact 1-bit flip!
      sealedObj.ciphertext = ctBuf.toString("base64");
      const tamperedDiskContents = JSON.stringify(sealedObj);
      await writeFile(sealedPath, tamperedDiskContents, "utf8");

      const restarted1 = new RoboticsSafetyBridge({ dataDir: dir, encryptedStore: enc });
      activeBridges.push(restarted1);
      const snapTamper1 = await restarted1.getSnapshot();
      expect(snapTamper1.runtime.diskStateTampered).toBe(true);
      expect(snapTamper1.runtime.actuationLocked).toBe(true);
      expect(snapTamper1.runtime.lockCode).toBe("E_STOP_TAMPER_HALT");

      // Attempting motion or bounds update while tampered MUST fail closed AND NOT overwrite disk!
      const blockedTamperMove = await restarted1.executeTrajectoryIntent({
        cmdVelocity: [0.05, 0, 0],
        ownerApproved: true,
      });
      expect(blockedTamperMove.allowed).toBe(false);
      expect(blockedTamperMove.code).toBe("E_STOP_TAMPER_HALT");
      const blockedBounds = await restarted1.updateWorkspaceBounds({ maxForceNewtons: 8.0 });
      expect(blockedBounds.ok).toBe(false);
      expect(blockedBounds.code).toBe("E_STOP_TAMPER_HALT");
      expect(await readFile(sealedPath, "utf8")).toBe(tamperedDiskContents);
      await restarted1.dispose();

      // Second restart against untouched tampered file STILL latches E_STOP_TAMPER_HALT!
      const restarted2 = new RoboticsSafetyBridge({ dataDir: dir, encryptedStore: enc });
      activeBridges.push(restarted2);
      const snapTamper2 = await restarted2.getSnapshot();
      expect(snapTamper2.runtime.diskStateTampered).toBe(true);
      expect(snapTamper2.runtime.lockCode).toBe("E_STOP_TAMPER_HALT");

      // Unconfirmed reset refused; explicit ownerConfirmed=true clears tamper halt & reseals cleanly
      const badReset = await restarted2.ownerReset({ ownerConfirmed: false });
      expect(badReset.ok).toBe(false);
      expect(await readFile(sealedPath, "utf8")).toBe(tamperedDiskContents);
      const goodReset = await restarted2.ownerReset({
        ownerConfirmed: true,
        reason: "owner_verified_tamper_reset",
      });
      expect(goodReset.ok).toBe(true);
      expect((await restarted2.getSnapshot()).runtime.diskStateTampered).toBe(false);
      expect(await readFile(sealedPath, "utf8")).not.toBe(tamperedDiskContents);

      // (e) Queued runSerialized mutation rejects cleanly when releaseLockedCaches() bumps cacheGeneration!
      const lockBridge = new RoboticsSafetyBridge({
        dataDir: dir,
        encryptedStore: enc,
        isLocked: () => vaultLocked,
      });
      activeBridges.push(lockBridge);
      await lockBridge.probeKernel();
      const firstOp = lockBridge.updateWorkspaceBounds({ maxForceNewtons: 9.0 });
      const queuedOp = lockBridge.updateWorkspaceBounds({ maxForceNewtons: 8.5 });
      vaultLocked = true;
      lockBridge.releaseLockedCaches();
      await firstOp.catch(() => undefined);
      await expect(queuedOp).rejects.toMatchObject({ code: "ERR_VAULT_LOCKED" });
      expect(lockBridge.isLoaded()).toBe(false);
      vaultLocked = false;

      // (f) Symlink & path traversal binary refusal
      expect(() => assertValidRoboticsBinaryPath("/tmp/../etc/passwd")).toThrow(RoboticsSafetyError);
      const binPath = resolvePackagedRoboticsCbfBinaryPath();
      if (!binPath) throw new Error("Missing compiled astra-robotics-cbf binary");
      const symPath = join(dir, "symlink-cbf-bin");
      let symCreated = false;
      try {
        await symlink(binPath, symPath);
        symCreated = true;
      } catch {
        // Windows without Developer Mode may disallow file symlinks
      }
      if (symCreated) {
        expect(() => assertValidRoboticsBinaryPath(symPath)).toThrow(/symlink/i);
      }
    },
    testLimit(60_000),
  );

  it(
    "5. verifies full AstraDaemon lifecycle (0 cold-boot writes, restart hydration, 0 orphans) and Main IPC sender + vault-lock guards",
    async () => {
      const root = await makeTempDir("astra-v93-daemon-");
      const dataDir = join(root, "data");
      const workspaceDir = join(root, "workspace");
      await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(workspaceDir, { recursive: true })]);

      const keyring = memoryKeyring();
      const config = new ConfigStore(join(dataDir, "config.json"));
      const daemon = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: workspaceDir,
        config,
        startIpcServer: false,
        skipBackgroundTimers: true,
        keyring,
        secretBackend: PROBE,
      });
      activeDaemons.push(daemon);
      await daemon.start();

      // 0 cold-boot writes to robotics-safety.enc
      const sealedPath = join(dataDir, ROBOTICS_SAFETY_SEALED_FILE);
      expect(existsSync(sealedPath)).toBe(false);

      const snap0 = await daemon.getRoboticsSafety().getSnapshot();
      expect(snap0.hardware.hardwareStatus).toBe("no_hardware_arm_attached");
      expect(snap0.gates.tapGateWired).toBe(true);
      expect(snap0.gates.sel4GateWired).toBe(true);
      expect(snap0.runtime.running).toBe(false);

      // Probe + save bounds + E-stop via daemon RPC
      const probed = await daemon.getRoboticsSafety().probeKernel();
      expect(probed.ok).toBe(true);
      const kernelPid = probed.snapshot.runtime.pid ?? 0;
      expect(kernelPid).toBeGreaterThan(0);

      const saved = await daemon.getRoboticsSafety().updateWorkspaceBounds({
        bounds: { minX: -0.35, maxX: 0.35, minY: 0.1, maxY: 0.48, minZ: 0.04, maxZ: 0.42 },
        maxForceNewtons: 8.0,
      });
      expect(saved.ok).toBe(true);
      expect(existsSync(sealedPath)).toBe(true);

      // Vault-lock redaction & refusal
      daemon.setP6Locked(true);
      const lockedSnap = await daemon.getRoboticsSafety().getSnapshot();
      expect(lockedSnap.vaultLocked).toBe(true);
      expect(lockedSnap.recentEvents).toEqual([]);
      const lockedAction = await daemon.getRoboticsSafety().triggerEstop("should_fail_locked");
      expect(lockedAction.ok).toBe(false);
      expect(lockedAction.code).toBe("VAULT_LOCKED");

      // Main IPC sender + vault-lock verification across all 7 channels
      ipcHandlers.clear();
      const { createRoboticsSafetyIpc, ROBOTICS_SAFETY_IPC_CHANNELS } = await import(
        "../src/main/roboticsSafetyIpc.ts"
      );
      let ipcLocked = false;
      const trustedSender = { id: "workbench-win" };
      const untrustedSender = { id: "evil-win" };
      const ctrl = createRoboticsSafetyHandlers({
        dataPath: dataDir,
        getEncryptedStore: () => (ipcLocked ? null : daemon.getEncryptedStore()),
        isLocked: () => ipcLocked,
      });
      const ipc = createRoboticsSafetyIpc({
        roboticsSafety: () => ctrl,
        isLocked: () => ipcLocked,
        assertDataUnlocked: (label) => {
          if (ipcLocked) throw new Error(`VAULT_LOCKED while ${label}`);
        },
        isAuthorizedSender: (ev) => (ev as { sender?: unknown }).sender === trustedSender,
      });
      ipc.registerIpc();
      expect(Object.keys(ROBOTICS_SAFETY_IPC_CHANNELS)).toHaveLength(7);

      const invoke = async (ch: string, sender: unknown, ...args: unknown[]): Promise<unknown> => {
        const fn = ipcHandlers.get(ch);
        if (!fn) throw new Error(`Missing handler for ${ch}`);
        return fn({ sender }, ...args);
      };

      // Unauthorized sender refused fail-closed on every channel
      for (const ch of Object.values(ROBOTICS_SAFETY_IPC_CHANNELS)) {
        await expect(invoke(ch, untrustedSender)).rejects.toThrow("Not allowed from here.");
      }

      // Authorized unlocked snapshot works; locked snapshot redacts & locked mutations throw
      const unlockedViaIpc = (await invoke(
        ROBOTICS_SAFETY_IPC_CHANNELS.snapshot,
        trustedSender,
      )) as { vaultLocked: boolean; hardware: { hardwareStatus: string } };
      expect(unlockedViaIpc.vaultLocked).toBe(false);
      expect(unlockedViaIpc.hardware.hardwareStatus).toBe("no_hardware_arm_attached");

      ipcLocked = true;
      const redactedViaIpc = (await invoke(
        ROBOTICS_SAFETY_IPC_CHANNELS.snapshot,
        trustedSender,
      )) as { vaultLocked: boolean; recentEvents: unknown[] };
      expect(redactedViaIpc.vaultLocked).toBe(true);
      expect(redactedViaIpc.recentEvents).toEqual([]);
      await expect(
        invoke(ROBOTICS_SAFETY_IPC_CHANNELS.triggerEstop, trustedSender, "locked_attempt"),
      ).rejects.toThrow(/VAULT_LOCKED/);
      await expect(
        invoke(ROBOTICS_SAFETY_IPC_CHANNELS.updateWorkspaceBounds, trustedSender, {
          maxForceNewtons: 8.5,
        }),
      ).rejects.toThrow(/VAULT_LOCKED/);
      await ctrl.dispose();

      // Stop daemon -> 0 orphan Rust child processes!
      await daemon.stop();
      activeDaemons.pop();
      await pause(150);
      expect(isPidAlive(kernelPid)).toBe(false);

      // Restart daemon -> persisted workspace bounds & maxForceNewtons survive restart!
      const daemon2 = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: workspaceDir,
        config: new ConfigStore(join(dataDir, "config.json")),
        startIpcServer: false,
        skipBackgroundTimers: true,
        keyring,
        secretBackend: PROBE,
      });
      activeDaemons.push(daemon2);
      await daemon2.start();
      const postRestart = await daemon2.getRoboticsSafety().getSnapshot();
      expect(postRestart.runtime.bounds.maxX).toBeCloseTo(0.35, 4);
      expect(postRestart.runtime.maxForceNewtons).toBeCloseTo(8.0, 4);
    },
    testLimit(60_000),
  );

  it(
    "6. blocks non-finite NaN/Infinity JSON-RPC bypasses, pre-fetch SmolVLA leaks, vault-lock latency/RAM leaks, and tampered configureSmolvla",
    async () => {
      const binPath = resolvePackagedRoboticsCbfBinaryPath();
      expect(binPath).toBeTruthy();
      if (!binPath) throw new Error("Missing compiled astra-robotics-cbf binary");

      // ── (a) Defect 1: Non-finite NaN/Infinity fail-closed at TS bridge, Rust JSON-RPC, and Daemon RPC ──
      const dir1 = await makeTempDir("astra-v93-nonfinite-");
      const enc1 = makeUnlockedEnc(dir1);
      const bridge1 = new RoboticsSafetyBridge({ dataDir: dir1, encryptedStore: enc1 });
      activeBridges.push(bridge1);

      const infVel = await bridge1.executeTrajectoryIntent({
        cmdVelocity: [Number.POSITIVE_INFINITY, 0, 0],
        ownerApproved: true,
      });
      expect(infVel.allowed).toBe(false);
      expect(infVel.actuationLocked).toBe(true);
      expect(infVel.code).toBe("ERR_INVALID_COMMAND");
      expect(infVel.safeVelocity).toEqual([0, 0, 0]);
      expect(infVel.safeForceNewtons).toBe(0);

      const nanForceCmd = await bridge1.executeTrajectoryIntent({
        cmdVelocity: [0.05, 0, 0],
        cmdForceN: [Number.NaN, 0, 0],
        ownerApproved: true,
      });
      expect(nanForceCmd.allowed).toBe(false);
      expect(nanForceCmd.code).toBe("ERR_INVALID_COMMAND");

      const nanDt = await bridge1.executeTrajectoryIntent({
        cmdVelocity: [0.05, 0, 0],
        dtS: Number.NaN,
        ownerApproved: true,
      });
      expect(nanDt.allowed).toBe(false);
      expect(nanDt.code).toBe("ERR_INVALID_COMMAND");

      // Non-finite measuredForceN MUST permanently latch KILL_FORCE_EXCEEDANCE (not coerce to None!)
      const nanMeasuredForce = await bridge1.executeTrajectoryIntent({
        cmdVelocity: [0.05, 0, 0],
        measuredForceN: Number.NaN,
        ownerApproved: true,
      });
      expect(nanMeasuredForce.allowed).toBe(false);
      expect(nanMeasuredForce.actuationLocked).toBe(true);
      expect(nanMeasuredForce.code).toBe("KILL_FORCE_EXCEEDANCE");
      expect((await bridge1.ownerReset({ ownerConfirmed: true })).code).toBe(
        "ERR_KILL_CRITERION_PERMANENT_LATCH",
      );

      // Non-finite reportedStepMs on a fresh bridge MUST permanently latch KILL_LOOP_OVERRUN!
      const dir1b = await makeTempDir("astra-v93-nonfinite-ms-");
      const bridge1b = new RoboticsSafetyBridge({ dataDir: dir1b, encryptedStore: makeUnlockedEnc(dir1b) });
      activeBridges.push(bridge1b);
      const infStepMs = await bridge1b.executeTrajectoryIntent({
        cmdVelocity: [0.05, 0, 0],
        reportedStepMs: Number.POSITIVE_INFINITY,
        ownerApproved: true,
      });
      expect(infStepMs.allowed).toBe(false);
      expect(infStepMs.actuationLocked).toBe(true);
      expect(infStepMs.code).toBe("KILL_LOOP_OVERRUN");

      // Direct compiled Rust binary JSON-RPC check (JSON.stringify emits `null` for Infinity/NaN)
      const directClient = new RoboticsCbfKernelClient({ binaryPath: binPath, watchdogMs: 50 });
      activeClients.push(directClient);
      directClient.start();
      const rawInfVel = await directClient.call("step_cbf", {
        cmd_velocity: [Number.POSITIVE_INFINITY, 0, 0],
      });
      expect(rawInfVel.result?.["allowed"]).toBe(false);
      expect(rawInfVel.result?.["code"]).toBe("ERR_INVALID_COMMAND");
      const rawNanForce = await directClient.call("step_cbf", {
        cmd_velocity: [0.05, 0, 0],
        measured_force_n: Number.NaN,
      });
      expect(rawNanForce.result?.["allowed"]).toBe(false);
      expect(rawNanForce.result?.["code"]).toBe("KILL_FORCE_EXCEEDANCE");

      // Daemon RPC handler check: null measuredForceN MUST NOT be silently dropped!
      const dirRpc = await makeTempDir("astra-v93-rpc-null-");
      const rpcCtrl = createRoboticsSafetyHandlers({
        dataPath: dirRpc,
        getEncryptedStore: () => makeUnlockedEnc(dirRpc),
        isLocked: () => false,
      });
      try {
        const rpcHandlers = rpcCtrl.buildRpcHandlers();
        const rpcExec = rpcHandlers["roboticsSafety.executeTrajectoryIntent"];
        if (!rpcExec) throw new Error("Missing roboticsSafety.executeTrajectoryIntent handler");
        const rpcRes = (await rpcExec(
          {
            cmdVelocity: [0.05, 0, 0],
            measuredForceN: null,
            ownerApproved: true,
          },
          { emitEvent: () => undefined },
        )) as { allowed: boolean; code: string };
        expect(rpcRes.allowed).toBe(false);
        expect(rpcRes.code).toBe("KILL_FORCE_EXCEEDANCE");
      } finally {
        await rpcCtrl.dispose();
      }

      // ── (b) Defect 2: SmolVLA post-restart hydration + zero HTTP calls while locked / E-stopped / seL4 halted ──
      const dir2 = await makeTempDir("astra-v93-smolvla-guard-");
      const enc2 = makeUnlockedEnc(dir2);
      const sel4 = new Sel4EdgeSupervisor({ dataDir: dir2, encryptedStore: enc2 });
      activeSupervisors.push(sel4);

      const bridgeA = new RoboticsSafetyBridge({ dataDir: dir2, encryptedStore: enc2 });
      activeBridges.push(bridgeA);
      const cfgA = await bridgeA.configureSmolvla("http://127.0.0.1:43210/v1/act");
      expect(cfgA.ok).toBe(true);
      await bridgeA.dispose();

      let locked2 = false;
      let fetchCalls = 0;
      let lockMidFetch = false;
      let bridgeBRef: RoboticsSafetyBridge | null = null;
      const spyFetch: typeof fetch = async () => {
        fetchCalls += 1;
        if (lockMidFetch && bridgeBRef) {
          locked2 = true;
          bridgeBRef.releaseLockedCaches();
        }
        return new Response(
          JSON.stringify({
            chunkId: `spy-${fetchCalls}`,
            actions: [{ velocity: [0.1, 0, 0], forceN: [3.0, 0, 0], dtS: 0.001 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };

      const bridgeB = new RoboticsSafetyBridge({
        dataDir: dir2,
        encryptedStore: enc2,
        isLocked: () => locked2,
        getSel4EdgeGate: () => sel4,
        fetchImpl: spyFetch,
      });
      bridgeBRef = bridgeB;
      activeBridges.push(bridgeB);

      // Post-restart call succeeds immediately via lazy hydration (1 fetch call)
      const postRestartChunk = await bridgeB.pullAndExecuteSmolVlaChunk({
        observation: { frame: 1 },
        ownerApproved: true,
        persist: false,
      });
      expect(postRestartChunk.ok).toBe(true);
      expect(postRestartChunk.stepsExecuted).toBe(1);
      expect(fetchCalls).toBe(1);

      // Vault locked -> rejects ERR_VAULT_LOCKED with 0 additional HTTP calls!
      locked2 = true;
      bridgeB.releaseLockedCaches();
      await expect(
        bridgeB.pullAndExecuteSmolVlaChunk({ observation: { frame: 2 }, ownerApproved: true }),
      ).rejects.toMatchObject({ code: "ERR_VAULT_LOCKED" });
      expect(fetchCalls).toBe(1);
      locked2 = false;

      // E-stop latched -> fails closed BEFORE fetchImpl (0 additional HTTP calls!)
      await bridgeB.triggerEstop("smolvla_estop_guard");
      const estopChunk = await bridgeB.pullAndExecuteSmolVlaChunk({
        observation: { frame: 3 },
        ownerApproved: true,
      });
      expect(estopChunk.ok).toBe(false);
      expect(estopChunk.code).toBe("E_STOP_LATCHED");
      expect(fetchCalls).toBe(1);
      await bridgeB.ownerReset({ ownerConfirmed: true, reason: "clear_for_sel4_check" });

      // seL4 Policy Halt -> fails closed BEFORE fetchImpl (0 additional HTTP calls!)
      await sel4.triggerPolicyHalt("smolvla_sel4_guard");
      const sel4Chunk = await bridgeB.pullAndExecuteSmolVlaChunk({
        observation: { frame: 4 },
        ownerApproved: true,
      });
      expect(sel4Chunk.ok).toBe(false);
      expect(sel4Chunk.code).toBe("SEL4_EDGE_POLICY_HALT");
      expect(fetchCalls).toBe(1);
      await sel4.clearPolicyHalt({ ownerConfirmed: true, reason: "clear_for_midfetch" });

      // Mid-fetch vault lock -> aborts fail-closed without mutating smolvla status
      lockMidFetch = true;
      await expect(
        bridgeB.pullAndExecuteSmolVlaChunk({ observation: { frame: 5 }, ownerApproved: true }),
      ).rejects.toMatchObject({ code: "ERR_VAULT_LOCKED" });
      lockMidFetch = false;
      const lockedAfterMidFetch = await bridgeB.getSnapshot();
      expect(lockedAfterMidFetch.smolvla.status).toBe("smolvla_sidecar_not_configured");
      expect(lockedAfterMidFetch.hardware.smolvlaSidecarStatus).toBe("smolvla_sidecar_not_configured");
      locked2 = false;

      // ── (c) Defect 3: Vault-lock RAM scrub + latency/smolvla redaction + post-client.call stale-gen abort ──
      const selfRes = await bridgeB.runAdversarialSelfTest(200);
      expect(selfRes.ok).toBe(true);
      const unlockedSnap = await bridgeB.getSnapshot();
      expect(unlockedSnap.latency.hasSamples).toBe(true);
      expect(unlockedSnap.latency.sampleCount).toBeGreaterThan(0);

      // Even before releaseLockedCaches(), locked getSnapshot() redacts latency & smolvla status
      locked2 = true;
      const lockedSnapPreScrub = await bridgeB.getSnapshot();
      expect(lockedSnapPreScrub.latency.hasSamples).toBe(false);
      expect(lockedSnapPreScrub.latency.sampleCount).toBe(0);
      expect(lockedSnapPreScrub.latency.p95StepMs).toBeNull();
      expect(lockedSnapPreScrub.latency.lastMeasuredAtMs).toBeNull();
      expect(lockedSnapPreScrub.smolvla.status).toBe("smolvla_sidecar_not_configured");
      expect(lockedSnapPreScrub.hardware.smolvlaSidecarStatus).toBe("smolvla_sidecar_not_configured");
      expect(lockedSnapPreScrub.runtime.lockReason).toBeNull();

      // After releaseLockedCaches(), in-memory latency & SmolVLA caches are scrubbed
      bridgeB.releaseLockedCaches();
      expect(bridgeB.getLatencyMetrics().hasSamples).toBe(false);
      expect(bridgeB.getLatencyMetrics().sampleCount).toBe(0);

      // Main IPC redact() also zeroes latency & smolvla status when locked
      ipcHandlers.clear();
      const { createRoboticsSafetyIpc, ROBOTICS_SAFETY_IPC_CHANNELS } = await import(
        "../src/main/roboticsSafetyIpc.ts"
      );
      const trustedSender = { id: "wb-defect3" };
      const ipcCtrl = createRoboticsSafetyHandlers({
        dataPath: dir2,
        getEncryptedStore: () => enc2,
        isLocked: () => false,
      });
      try {
        await ipcCtrl.runAdversarialSelfTest();
        const ipc = createRoboticsSafetyIpc({
          roboticsSafety: () => ipcCtrl,
          isLocked: () => true,
          isAuthorizedSender: (ev) => (ev as { sender?: unknown }).sender === trustedSender,
        });
        ipc.registerIpc();
        const snapHandler = ipcHandlers.get(ROBOTICS_SAFETY_IPC_CHANNELS.snapshot);
        if (!snapHandler) throw new Error("Missing snapshot handler");
        const ipcRedacted = (await snapHandler({ sender: trustedSender })) as {
          latency: { hasSamples: boolean; sampleCount: number; p95StepMs: number | null };
          smolvla: { status: string; endpointUrl: string | null };
          hardware: { smolvlaSidecarStatus: string };
        };
        expect(ipcRedacted.latency.hasSamples).toBe(false);
        expect(ipcRedacted.latency.sampleCount).toBe(0);
        expect(ipcRedacted.latency.p95StepMs).toBeNull();
        expect(ipcRedacted.smolvla.status).toBe("smolvla_sidecar_not_configured");
        expect(ipcRedacted.smolvla.endpointUrl).toBeNull();
        expect(ipcRedacted.hardware.smolvlaSidecarStatus).toBe("smolvla_sidecar_not_configured");
      } finally {
        await ipcCtrl.dispose();
      }

      // In-flight client.call interrupted by releaseLockedCaches() must not repopulate recentEvents/latency
      locked2 = false;
      await bridgeB.probeKernel();
      const inflight = bridgeB.runAdversarialSelfTest(1_000);
      locked2 = true;
      bridgeB.releaseLockedCaches();
      await expect(inflight).rejects.toMatchObject({ code: "ERR_VAULT_LOCKED" });
      expect(bridgeB.getLatencyMetrics().sampleCount).toBe(0);
      const afterRace = await bridgeB.getSnapshot();
      expect(afterRace.recentEvents).toEqual([]);
      expect(afterRace.latency.hasSamples).toBe(false);
      await bridgeB.dispose();

      // ── (d) Defect 4: Tampered robotics-safety.enc MUST block configureSmolvla & pullAndExecuteSmolVlaChunk ──
      const sealedPath2 = join(dir2, ROBOTICS_SAFETY_SEALED_FILE);
      const obj = JSON.parse(await readFile(sealedPath2, "utf8")) as { ciphertext: string; [k: string]: unknown };
      const ct = Buffer.from(obj.ciphertext, "base64");
      ct[0] = (ct[0] ?? 0) ^ 0x01;
      obj.ciphertext = ct.toString("base64");
      const tamperedRaw = JSON.stringify(obj);
      await writeFile(sealedPath2, tamperedRaw, "utf8");

      let tamperFetchCalls = 0;
      const tamperedBridge = new RoboticsSafetyBridge({
        dataDir: dir2,
        encryptedStore: enc2,
        fetchImpl: async () => {
          tamperFetchCalls += 1;
          return new Response("{}", { status: 200 });
        },
      });
      activeBridges.push(tamperedBridge);

      const cfgTampered = await tamperedBridge.configureSmolvla("http://127.0.0.1:43211/v1/act");
      expect(cfgTampered.ok).toBe(false);
      expect(cfgTampered.code).toBe("E_STOP_TAMPER_HALT");
      expect(await readFile(sealedPath2, "utf8")).toBe(tamperedRaw);

      const snapTampered = await tamperedBridge.getSnapshot();
      expect(snapTampered.runtime.diskStateTampered).toBe(true);
      expect(snapTampered.smolvla.endpointUrl).toBeNull();
      expect(snapTampered.smolvla.status).toBe("smolvla_sidecar_not_configured");

      const chunkTampered = await tamperedBridge.pullAndExecuteSmolVlaChunk({
        observation: { frame: 99 },
        ownerApproved: true,
      });
      expect(chunkTampered.ok).toBe(false);
      expect(chunkTampered.code).toBe("E_STOP_TAMPER_HALT");
      expect(tamperFetchCalls).toBe(0);
    },
    testLimit(60_000),
  );
});
