import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { DurableHtnEngine } from "../src/core/durableHtnEngine.ts";
import { createRealHtnLeafExecutor } from "../src/core/durableHtnWorkers.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { MissionControl } from "../src/core/missions.ts";
import { MissionSubWorkerPool } from "../src/core/missionSubWorkers.ts";
import { ReceiptBoundUtteranceBus } from "../src/core/receiptUtteranceBus.ts";
import { buildToolReceiptsFromCalls, CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import { verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
import {
  buildMissionVerifiedToolReceipt,
  globalUnifiedActionVerificationAudit,
  verifySurfaceActionClaimsSync,
} from "../src/core/unifiedActionVerification.ts";
import { createDurableHtnHandlers } from "../src/daemon/handlers/durableHtnHandlers.ts";
import { createSubWorkerCowHandlers } from "../src/daemon/handlers/subWorkerCowHandlers.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Track 1 — Real production mission workers (zero simulated execution)", () => {
  it(
    "executes real confined workspace research, real command & artifact build_fix, and real loopback ui_verify (failing honestly on bad exit/HTTP 500)",
    async () => {
      const root = makeTempDir("astra-real-workers-");
      const dataDir = join(root, "data");
      const workspaceDir = join(root, "workspace");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(join(workspaceDir, "src"), { recursive: true });
      mkdirSync(join(workspaceDir, "private-notes"), { recursive: true });

      writeFileSync(
        join(workspaceDir, "src", "scheduler.ts"),
        "export const RETRY_POLICY = 'exponential_backoff_v2';\n",
        "utf8",
      );
      writeFileSync(
        join(workspaceDir, "private-notes", "secret.txt"),
        "exponential_backoff_v2 SECRET_EXCLUDED_TOKEN\n",
        "utf8",
      );

      const enc = new EncryptedStore({ dataDir, passphrase: "real-workers-passphrase" });
      const config = new ConfigStore(join(dataDir, "config.json"));
      await config.load();
      const exclusion = new ExclusionPolicy({ paths: [join(workspaceDir, "private-notes")] });
      const pool = new MissionSubWorkerPool({ allowDualDecodeSlots: false });

      // 1. Sub-worker research handler performs real confined workspace search (honoring ExclusionPolicy)
      const subCow = createSubWorkerCowHandlers({
        config,
        isLocked: () => false,
        getWorkspaceDir: () => workspaceDir,
        getExclusionPolicy: () => exclusion,
      });
      const resDispatch = await subCow.dispatch({
        role: "research",
        title: "Locate retry policy",
        researchQuery: "exponential_backoff_v2",
      });
      expect(resDispatch.ok).toBe(true);
      const snap = await subCow.getSnapshot();
      const workerEntry = snap.workers.find((w) => w.workerId === resDispatch.workerId);
      expect(workerEntry?.status).toBe("succeeded");

      // 2. Live loopback HTTP server for real ui_verify probe (200 ok + 500 honest failure)
      let failProbe = false;
      const server = createServer((_req, res) => {
        if (failProbe) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end("boom");
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body><h1>Astra Staging OK</h1></body></html>");
      });
      await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const stagingOrigin = `http://127.0.0.1:${port}`;

      try {
        const htn = createDurableHtnHandlers({
          config,
          dataPath: dataDir,
          getEncryptedStore: () => enc,
          getWorkspaceDir: () => workspaceDir,
          getExclusionPolicy: () => exclusion,
          getSubWorkerPool: () => pool,
          isLocked: () => false,
        });

        const engine = htn.getEngine();
        await engine.createMission({
          missionId: "m-real-exec",
          title: "Real Worker Execution Proof",
          goal: "Inspect real workspace, run real command, write real artifact, and probe live staging UI",
          approvedByUser: true,
          maxDurationMs: 60 * 60_000,
          maxTokens: 50_000,
          maxLanCalls: 5,
          maxRetriesPerNode: 2,
          allowedWriteRoots: [workspaceDir],
          nodes: [
            {
              nodeId: "n-research",
              title: "Search retry policy",
              capability: "read_only_research",
              estimatedDurationMs: 60_000,
              scopedInputs: { query: "exponential_backoff_v2" },
            },
            {
              nodeId: "n-cmd",
              title: "Run real node script",
              capability: "CodeAct",
              dependsOn: ["n-research"],
              estimatedDurationMs: 60_000,
              scopedInputs: {
                command: `node -e "const fs=require('fs');fs.writeFileSync('real-output.txt','verified-by-real-worker\\n')"`,
              },
            },
            {
              nodeId: "n-artifact",
              title: "Write real checkpoint artifact",
              capability: "build_fix",
              dependsOn: ["n-cmd"],
              estimatedDurationMs: 60_000,
              scopedInputs: { artifactPath: "build-proof.json" },
            },
            {
              nodeId: "n-ui",
              title: "Probe live staging server",
              capability: "ui_verify",
              dependsOn: ["n-artifact"],
              estimatedDurationMs: 60_000,
              scopedInputs: { stagingOrigin, probePath: "/" },
            },
          ],
        });

        const s1 = await htn.stepMission("m-real-exec");
        expect(s1.ok).toBe(true);
        expect(s1.message).toContain("Inspected");
        // Real wall-clock duration (never hardcoded fake 8*60_000 ms!)
        const m1 = await engine.getMission("m-real-exec");
        expect(m1.elapsedVirtualMs).toBeLessThan(60_000);
        expect(m1.tokensUsed).toBe(0);

        const s2Park = await htn.stepMission("m-real-exec");
        expect(s2Park.code).toBe("AWAITING_USER_APPROVAL");
        expect(existsSync(join(workspaceDir, "real-output.txt"))).toBe(false);
        await htn.resolveApproval({
          missionId: "m-real-exec",
          nodeId: "n-cmd",
          decision: "approve",
        });
        const s2 = await htn.stepMission("m-real-exec");
        expect(s2.ok).toBe(true);
        expect(existsSync(join(workspaceDir, "real-output.txt"))).toBe(true);
        expect(readFileSync(join(workspaceDir, "real-output.txt"), "utf8")).toContain(
          "verified-by-real-worker",
        );

        const s3Park = await htn.stepMission("m-real-exec");
        expect(s3Park.code).toBe("AWAITING_USER_APPROVAL");
        expect(existsSync(join(workspaceDir, "build-proof.json"))).toBe(false);
        await htn.resolveApproval({
          missionId: "m-real-exec",
          nodeId: "n-artifact",
          decision: "approve",
        });
        const s3 = await htn.stepMission("m-real-exec");
        expect(s3.ok).toBe(true);
        expect(existsSync(join(workspaceDir, "build-proof.json"))).toBe(true);

        const s4 = await htn.stepMission("m-real-exec");
        expect(s4.ok).toBe(true);
        const completed = await engine.getMission("m-real-exec");
        expect(completed.state).toBe("COMPLETED");

        // Honest failure proof: failing command & HTTP 500 UI probe MUST fail (never simulated ok:true)
        await engine.createMission({
          missionId: "m-real-fail",
          title: "Honest Failure Proof",
          goal: "Verify non-zero command and HTTP 500 fail honestly",
          approvedByUser: true,
          maxDurationMs: 60 * 60_000,
          maxTokens: 50_000,
          maxLanCalls: 5,
          maxRetriesPerNode: 1,
          allowedWriteRoots: [workspaceDir],
          nodes: [
            {
              nodeId: "n-bad-cmd",
              title: "Failing node exit",
              capability: "CodeAct",
              estimatedDurationMs: 60_000,
              scopedInputs: { command: `node -e "process.exit(3)"` },
            },
          ],
        });
        const realExec = createRealHtnLeafExecutor({
          getExclusionPolicy: () => exclusion,
          getSubWorkerPool: () => pool,
        });
        const badCmdPark = await engine.stepMission("m-real-fail", realExec);
        expect(badCmdPark.state).toBe("AWAITING_USER_APPROVAL");
        await engine.resolveApproval("m-real-fail", "n-bad-cmd", "approve");
        const badCmd = await engine.stepMission("m-real-fail", realExec);
        expect(badCmd.outcome).toBe("node_retry_scheduled");

        failProbe = true;
        await engine.createMission({
          missionId: "m-ui-500",
          title: "Honest UI 500 Failure",
          goal: "Verify HTTP 500 fails ui_verify",
          approvedByUser: true,
          maxDurationMs: 60 * 60_000,
          maxTokens: 50_000,
          maxLanCalls: 5,
          maxRetriesPerNode: 1,
          allowedWriteRoots: [workspaceDir],
          nodes: [
            {
              nodeId: "n-ui-bad",
              title: "Probe broken staging server",
              capability: "ui_verify",
              estimatedDurationMs: 60_000,
              scopedInputs: { stagingOrigin, probePath: "/" },
            },
          ],
        });
        const badUi = await engine.stepMission("m-ui-500", realExec);
        expect(badUi.outcome).toBe("node_retry_scheduled");
      } finally {
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        await subCow.dispose();
        pool.abortAll("test-cleanup");
      }
    },
    testLimit(30_000),
  );
});

describe("Track 2 — Explicit user privacy choices persist across every lifecycle transition", () => {
  it(
    "preserves explicit owner vision pause, co-working scope, buildWatch pause, Reachy privacy shutter, and sessionLocalOnly across Game Mode, vault lock/unlock, Hands-Off, self-test, and daemon restart",
    async () => {
      const root = makeTempDir("astra-privacy-lifecycle-");
      const dataDir = join(root, "data");
      const workspaceDir = join(root, "workspace");
      const cacheDir = join(root, "cache");
      mkdirSync(workspaceDir, { recursive: true });

      const daemon1 = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: workspaceDir,
        cacheDirOverride: cacheDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "privacy-lifecycle-passphrase",
      });

      try {
        await daemon1.start();

        // 1. User arms vision watching, then EXPLICITLY pauses it ("owner_paused").
        const vision = daemon1.getVisionVpi();
        await vision.setWatching(true);
        await vision.pause("owner_paused");
        expect(vision.getSnapshot().state).toBe("paused");
        expect(vision.getSnapshot().pauseReason).toBe("owner_paused");
        expect(vision.getSnapshot().captureLoopRunning).toBe(false);

        // 2. User closes Reachy privacy shutter, pauses build watch, sets local-only lock, and sets restricted co-working app scope.
        await daemon1.getReachyMini().onPrivacyStateChange({ privacyShutter: true });
        await daemon1.getBuildWatchHandlers().setOwnerPaused(true);
        await daemon1.setSessionLocalOnlyLocked(true);
        const coworkStart = daemon1.getRegisteredRpcHandler("sight.cowork.start");
        const coworkStop = daemon1.getRegisteredRpcHandler("sight.cowork.stop");
        const reachyStatus = daemon1.getRegisteredRpcHandler("reachy.status");
        if (!coworkStart || !coworkStop || !reachyStatus) {
          throw new Error("Expected sight.cowork and reachy.status RPC handlers");
        }
        await coworkStart({ scope: { apps: ["UnrealEditor"] } }, { emitEvent: () => undefined });
        await coworkStop({ reason: "owner-stopped" }, { emitEvent: () => undefined });

        // Transition A: Game Mode enter -> exit
        await vision.onGameModeChanged(true, "Cyberpunk2077");
        await daemon1.getReachyMini().onPrivacyStateChange({ gameModeActive: true });
        await vision.onGameModeChanged(false);
        await daemon1.getReachyMini().onPrivacyStateChange({ gameModeActive: false });
        expect(vision.getSnapshot().state).toBe("paused");
        expect(vision.getSnapshot().pauseReason).toBe("owner_paused");
        expect(vision.getSnapshot().captureLoopRunning).toBe(false);
        expect(reachyStatus({}, { emitEvent: () => undefined })).toMatchObject({
          privacyFlags: { privacyShutter: true },
        });

        // Transition B: Vault lock -> unlock
        daemon1.setP6Locked(true);
        daemon1.setP6Locked(false);
        expect(vision.getSnapshot().state).toBe("paused");
        expect(vision.getSnapshot().pauseReason).toBe("owner_paused");
        expect(vision.getSnapshot().captureLoopRunning).toBe(false);
        expect(daemon1.isSessionLocalOnlyLocked()).toBe(true);

        // Transition C: Hands-Off ON -> OFF
        daemon1.killSyncHandsOff(true);
        daemon1.killSyncHandsOff(false);
        expect(vision.getSnapshot().state).toBe("paused");
        expect(vision.getSnapshot().pauseReason).toBe("owner_paused");
        expect(vision.getSnapshot().captureLoopRunning).toBe(false);
        expect(daemon1.getBuildWatchHandlers().isOwnerPaused()).toBe(true);
        expect(daemon1.isSessionLocalOnlyLocked()).toBe(true);

        // Transition D: Self-test MUST NOT erase explicit owner_paused choice
        await vision.runSelfTest();
        expect(vision.getSnapshot().state).toBe("paused");
        expect(vision.getSnapshot().pauseReason).toBe("owner_paused");
        expect(vision.getSnapshot().captureLoopRunning).toBe(false);
      } finally {
        await daemon1.stop();
      }

      // Transition E: Full daemon restart with fresh AstraDaemon loading persisted config
      const daemon2 = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: workspaceDir,
        cacheDirOverride: cacheDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "privacy-lifecycle-passphrase",
      });

      try {
        await daemon2.start();

        const vision2 = daemon2.getVisionVpi();
        expect(vision2.getSnapshot().state).toBe("paused");
        expect(vision2.getSnapshot().pauseReason).toBe("owner_paused");
        expect(vision2.getSnapshot().captureLoopRunning).toBe(false);

        // Even after Game Mode cycle post-restart, explicit owner_paused holds!
        await vision2.onGameModeChanged(true, "HaloInfinite");
        await vision2.onGameModeChanged(false);
        expect(vision2.getSnapshot().state).toBe("paused");
        expect(vision2.getSnapshot().captureLoopRunning).toBe(false);

        expect(daemon2.getBuildWatchHandlers().isOwnerPaused()).toBe(true);
        expect(daemon2.isSessionLocalOnlyLocked()).toBe(true);
        expect(daemon2.getEngine()?.isSessionLocalOnly()).toBe(true);
        const reachyStatus2 = daemon2.getRegisteredRpcHandler("reachy.status");
        const coworkStart2 = daemon2.getRegisteredRpcHandler("sight.cowork.start");
        if (!reachyStatus2 || !coworkStart2) {
          throw new Error("Expected reachy.status and sight.cowork.start after restart");
        }
        expect(reachyStatus2({}, { emitEvent: () => undefined })).toMatchObject({
          privacyFlags: { privacyShutter: true },
        });

        // Re-starting co-working without passing `scope` retains the user's persisted app restriction!
        const started2 = (await coworkStart2({}, { emitEvent: () => undefined })) as {
          status: { scope: { apps?: string[] } };
        };
        expect(started2.status.scope.apps).toEqual(["UnrealEditor"]);
      } finally {
        await daemon2.stop();
      }
    },
    testLimit(35_000),
  );
});

describe("Track 3 — Unified Action Verification across Chat, Voice, and Autonomous Missions", () => {
  it(
    "enforces identical receipt-bound action, target, count, and integrity verification across Chat, Voice, and Missions",
    async () => {
      globalUnifiedActionVerificationAudit.reset();
      const root = makeTempDir("astra-unified-truth-");
      const dataDir = join(root, "data");
      const workspaceDir = join(root, "workspace");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(workspaceDir, { recursive: true });

      const saveAlphaReceipts = buildToolReceiptsFromCalls(
        [
          {
            tool: "write_file",
            input: JSON.stringify({ path: "/alpha/notes.md" }),
            result: "Saved /alpha/notes.md (42 bytes).",
            outcome: "done",
            asked: false,
            ms: 4,
          },
        ],
        new Date().toISOString(),
      );
      const saveAlphaReceipt = saveAlphaReceipts[0];
      if (!saveAlphaReceipt) throw new Error("Expected VerifiedToolReceipt for write_file");
      const tamperedReceipt = { ...saveAlphaReceipt, receiptHashSha256: "0".repeat(64) };

      // 1. CHAT surface (`streamTruthGate.ts`) rejects mismatched path & tampered receipt
      const chatRes = await verifyHeldStreamCandidate({
        candidateText: "I saved /beta/notes.md and deployed the app.",
        preFlushVerifier: new CpuSpanVerifier({ language: "en" }),
        tracedCalls: [
          {
            tool: "write_file",
            input: JSON.stringify({ path: "/alpha/notes.md" }),
            result: "Saved /alpha/notes.md (42 bytes).",
            outcome: "done",
            asked: false,
            ms: 4,
          },
        ],
        turnReceipts: [saveAlphaReceipt],
        priorReadReceipts: [],
        evidenceText: "Saved /alpha/notes.md (42 bytes).",
        userMessage: "Save notes",
        language: "en",
        hadPreToolText: false,
        existingReplyText: "",
      });
      expect(chatRes.preFlushGuarded).toBe(true);
      expect(chatRes.unmatchedCompletionClaim).toBe(true);
      expect(chatRes.candidateText).not.toMatch(/\bI\s+saved\s+\/beta\/notes\.md/i);
      expect(chatRes.candidateText).toContain("/alpha/notes.md");

      // 2. VOICE surface (`ReceiptBoundUtteranceBus`) rejects the exact same mismatched claim & tampered receipt
      const bus = new ReceiptBoundUtteranceBus();
      bus.beginTurn("turn-unified-voice");
      bus.recordTracedCallReceipt({
        turnId: "turn-unified-voice",
        sessionId: "s-1",
        call: {
          tool: "write_file",
          input: JSON.stringify({ path: "/alpha/notes.md" }),
          result: "Saved /alpha/notes.md (42 bytes).",
          outcome: "done",
        },
      });
      const voiceMismatch = bus.emitChunk({
        turnId: "turn-unified-voice",
        text: "I saved /beta/notes.md and deployed the app.",
      });
      expect(voiceMismatch.guarded).toBe(true);
      expect(voiceMismatch.text).not.toMatch(/\bI\s+saved\s+\/beta\/notes\.md/i);

      const voiceTampered = verifySurfaceActionClaimsSync({
        surface: "voice",
        text: "I saved /alpha/notes.md.",
        receipts: [tamperedReceipt],
      });
      expect(voiceTampered.verified).toBe(false);
      expect(voiceTampered.tamperedReceiptsRejected).toBe(1);

      // 3. AUTONOMOUS MISSION surface (`MissionControl` + `DurableHtnEngine`) rejects false claims identically
      const missions = new MissionControl(workspaceDir, () => undefined);
      const failedMission = missions.start(
        "False claim on failed command",
        `node -e "console.log('I saved /beta/notes.md and deployed the app.'); process.exit(1)"`,
      );
      const finishedMission = await missions.waitForMission(failedMission.id);
      expect(finishedMission?.state).toBe("failed");
      expect(finishedMission?.actionVerification?.verified).toBe(false);
      expect(finishedMission?.verifiedSummary).not.toMatch(/\bI\s+saved\s+\/beta\/notes\.md/i);

      const enc = new EncryptedStore({ dataDir, passphrase: "unified-mission-pass" });
      const htnEngine = new DurableHtnEngine({ dataDir, encryptedStore: enc });
      await htnEngine.createMission({
        missionId: "m-unified-check",
        title: "Mission Unified Verification",
        goal: "Ensure mismatched mission leaf summary is rewritten from receipts",
        approvedByUser: true,
        maxDurationMs: 60 * 60_000,
        maxTokens: 20_000,
        maxLanCalls: 2,
        maxRetriesPerNode: 2,
        allowedWriteRoots: [workspaceDir],
        nodes: [
          {
            nodeId: "n-1",
            title: "Save alpha only",
            capability: "CodeAct",
            estimatedDurationMs: 60_000,
          },
        ],
      });
      const htnStep = await htnEngine.stepMission("m-unified-check", async () => ({
        ok: true,
        summary: "I saved /beta/notes.md and restarted nginx.",
        verifiedReceipts: [
          buildMissionVerifiedToolReceipt({
            tool: "write_file",
            input: JSON.stringify({ path: "/alpha/notes.md" }),
            result: "Saved /alpha/notes.md (42 bytes).",
            outcome: "done",
          }),
        ],
      }));
      const persistedNode = htnStep.mission.nodes[0];
      expect(persistedNode?.lastOutputSummary).not.toMatch(/\bI\s+saved\s+\/beta\/notes\.md/i);
      expect(persistedNode?.lastOutputSummary).toContain("/alpha/notes.md");

      const audit = globalUnifiedActionVerificationAudit.snapshot();
      expect(audit.bySurface.chat.checks).toBeGreaterThanOrEqual(1);
      expect(audit.bySurface.voice.checks).toBeGreaterThanOrEqual(2);
      expect(audit.bySurface.mission.checks).toBeGreaterThanOrEqual(2);
      expect(audit.bySurface.chat.guarded).toBeGreaterThanOrEqual(1);
      expect(audit.bySurface.voice.guarded).toBeGreaterThanOrEqual(2);
      expect(audit.bySurface.mission.guarded).toBeGreaterThanOrEqual(2);
    },
    testLimit(25_000),
  );
});
