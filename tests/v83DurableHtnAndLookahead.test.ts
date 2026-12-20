import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  runChaosGauntlet20Missions,
  runLookahead40CaseBenchmark,
  runRealSigkillProof,
} from "../scripts/eval-v83-durable-htn.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  DURABLE_HTN_SEALED_FILE,
  DurableHtnEngine,
  type DurableHtnError,
} from "../src/core/durableHtnEngine.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  assertPathWithinMissionEnvelope,
  generateMissionEnvelopeKeyPair,
  MAX_DURABLE_MISSION_DURATION_MS,
  MissionEnvelopeError,
  signMissionEnvelope,
  verifyEnvelopeForLeafDispatch,
  verifyMissionEnvelope,
} from "../src/core/missionEnvelope.ts";
import {
  attachAdvisoryLookaheadToPreview,
  buildActionPreview,
} from "../src/core/riskRules/actionPreview.ts";
import {
  BRIER_AUTO_DISABLE_THRESHOLD,
  LOOKAHEAD_DEADLINE_MS,
  WebDreamerLookaheadEngine,
} from "../src/core/webDreamerLookahead.ts";
import { createDurableHtnHandlers } from "../src/daemon/handlers/durableHtnHandlers.ts";
import { testLimit } from "./helpers/testLimit.ts";

const PASSPHRASE = "v83-unit-test-passphrase";
const tempDirs: string[] = [];

async function makeTempRig(prefix: string): Promise<{
  root: string;
  dataDir: string;
  cowDir: string;
  outsideDir: string;
  enc: EncryptedStore;
}> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const cowDir = join(root, "cow");
  const outsideDir = join(root, "outside");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(cowDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const enc = new EncryptedStore({ dataDir, passphrase: PASSPHRASE });
  return { root, dataDir, cowDir, outsideDir, enc };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase v8.3 Track 1: Ed25519 Verifiable Mission Envelopes", () => {
  it(
    "signs and verifies envelopes, rejects ANY field tamper, enforces <=8h / <=3 retries / user approval, and blocks symlink escapes",
    async () => {
      const rig = await makeTempRig("astra-v83-env-");
      const kp = generateMissionEnvelopeKeyPair();
      const otherKp = generateMissionEnvelopeKeyPair();

      const signed = signMissionEnvelope(
        {
          missionId: "m-env-1",
          title: "Signed CoW Refactor",
          goal: "Refactor inside CoW worktree safely",
          approvedByUser: true,
          maxDurationMs: 4 * 60 * 60 * 1_000,
          maxTokens: 250_000,
          maxLanCalls: 50,
          maxRetriesPerNode: 3,
          allowedWriteRoots: [rig.cowDir],
        },
        kp,
      );

      expect(verifyMissionEnvelope(signed, kp.publicKeySpkiBase64).ok).toBe(true);
      expect(() =>
        verifyMissionEnvelope(signed, otherKp.publicKeySpkiBase64),
      ).toThrowError(MissionEnvelopeError);

      // Tampering with ANY field fails closed with ENVELOPE_SIGNATURE_INVALID
      const tampered = {
        ...signed,
        payload: { ...signed.payload, maxTokens: 999_999 },
      };
      try {
        verifyMissionEnvelope(tampered, kp.publicKeySpkiBase64);
        expect.unreachable("Tampered envelope must fail closed");
      } catch (err) {
        expect(err).toBeInstanceOf(MissionEnvelopeError);
        expect((err as MissionEnvelopeError).code).toBe("ENVELOPE_SIGNATURE_INVALID");
      }

      // Unapproved or over-cap envelopes fail closed
      expect(() =>
        signMissionEnvelope(
          {
            missionId: "m-unapproved",
            title: "No approval",
            goal: "Fail closed",
            approvedByUser: false,
            maxDurationMs: 60_000,
            maxTokens: 10_000,
            maxLanCalls: 5,
            maxRetriesPerNode: 2,
            allowedWriteRoots: [rig.cowDir],
          },
          kp,
        ),
      ).toThrowError(/approvedByUser/);

      expect(() =>
        signMissionEnvelope(
          {
            missionId: "m-over-8h",
            title: "Too long",
            goal: "Fail closed",
            approvedByUser: true,
            maxDurationMs: MAX_DURABLE_MISSION_DURATION_MS + 1,
            maxTokens: 10_000,
            maxLanCalls: 5,
            maxRetriesPerNode: 2,
            allowedWriteRoots: [rig.cowDir],
          },
          kp,
        ),
      ).toThrowError(/8h/);

      // Capability attenuation check
      const restricted = signMissionEnvelope(
        {
          missionId: "m-ro",
          title: "Read only",
          goal: "Research only",
          approvedByUser: true,
          maxDurationMs: 60_000,
          maxTokens: 10_000,
          maxLanCalls: 5,
          maxRetriesPerNode: 1,
          allowedWriteRoots: [rig.cowDir],
          allowedWorkerCapabilities: ["read_only_research"],
        },
        kp,
      );
      expect(() =>
        verifyEnvelopeForLeafDispatch(restricted, "CodeAct", kp.publicKeySpkiBase64),
      ).toThrowError(/not permitted/);

      // Direct outside write & symlink escape both fail closed with ENVELOPE_WRITE_OUT_OF_BOUNDS
      const safeFile = join(rig.cowDir, "nested", "ok.ts");
      expect(assertPathWithinMissionEnvelope(signed, safeFile)).toContain("ok.ts");

      const outsideFile = join(rig.outsideDir, "secret.txt");
      expect(() => assertPathWithinMissionEnvelope(signed, outsideFile)).toThrowError(
        /outside signed Mission Envelope/,
      );

      const symLink = join(rig.cowDir, "sneaky-link");
      symlinkSync(rig.outsideDir, symLink, process.platform === "win32" ? "junction" : "dir");
      expect(() =>
        assertPathWithinMissionEnvelope(signed, join(symLink, "escaped.txt")),
      ).toThrowError(/outside signed Mission Envelope/);
    },
    testLimit(20_000),
  );
});

describe("Phase v8.3 Track 1: SQLite-WAL Durable HTN Engine, SIGKILL & Anti-Meltdown Watchdogs", () => {
  it(
    "enforces 0 cold-boot writes, 0 plaintext canary bytes in durable-htn-missions.enc, and rejects 1-bit tamper",
    async () => {
      const rig = await makeTempRig("astra-v83-sealed-");
      const engine = new DurableHtnEngine({ dataDir: rig.dataDir, encryptedStore: rig.enc });

      // 0 cold-boot writes before any mission mutation
      expect(existsSync(join(rig.dataDir, DURABLE_HTN_SEALED_FILE))).toBe(false);
      const initialStorage = await engine.getStorageStatus();
      expect(initialStorage.persisted).toBe(false);
      expect(existsSync(join(rig.dataDir, DURABLE_HTN_SEALED_FILE))).toBe(false);

      const canary = "V83_HTN_TOP_SECRET_CANARY_98765";
      await engine.createMission({
        missionId: "m-sealed-1",
        title: `Mission ${canary}`,
        goal: `Verify zero plaintext bytes for ${canary}`,
        approvedByUser: true,
        maxDurationMs: 2 * 60 * 60 * 1_000,
        maxTokens: 100_000,
        maxLanCalls: 10,
        maxRetriesPerNode: 3,
        allowedWriteRoots: [rig.cowDir],
      });

      const sealedPath = join(rig.dataDir, DURABLE_HTN_SEALED_FILE);
      expect(existsSync(sealedPath)).toBe(true);
      const rawBytes = await readFile(sealedPath);
      expect(rawBytes.includes(Buffer.from(canary, "utf8"))).toBe(false);
      expect(rawBytes.includes(Buffer.from("SQLite format 3", "utf8"))).toBe(false);

      // Survives restart cleanly
      const restarted = new DurableHtnEngine({ dataDir: rig.dataDir, encryptedStore: rig.enc });
      const loaded = await restarted.getMission("m-sealed-1");
      expect(loaded.title).toContain(canary);
      expect(loaded.envelope.signatureVerified).toBe(true);

      // 1-bit ciphertext tamper fails closed with DURABLE_HTN_STORE_TAMPERED
      const tampered = Buffer.from(rawBytes);
      const lastIdx = tampered.length - 1;
      tampered[lastIdx] = (tampered[lastIdx] ?? 0) ^ 0x01;
      await writeFile(sealedPath, tampered);
      const tamperedEngine = new DurableHtnEngine({ dataDir: rig.dataDir, encryptedStore: rig.enc });
      await expect(tamperedEngine.listMissions()).rejects.toMatchObject({
        code: "DURABLE_HTN_STORE_TAMPERED",
      } satisfies Partial<DurableHtnError>);
    },
    testLimit(20_000),
  );

  it(
    "survives real child-process OS SIGKILL mid-node with 0 duplicate non-idempotent side effects",
    async () => {
      const proof = await runRealSigkillProof();
      expect(proof.killedSignal).toBe("SIGKILL");
      expect(proof.replayedFromLedger).toBe(true);
      expect(proof.externalReceiptCount).toBe(1);
      expect(proof.duplicateSideEffects).toBe(0);
      expect(proof.finalMissionState).toBe("COMPLETED");
      expect(proof.sealedBytes).toBeGreaterThan(0);
      expect(proof.plaintextCanaryLeaks).toBe(0);
    },
    testLimit(30_000),
  );

  it(
    "triggers >=3 identical hash loop breaker -> bounded replan -> HALTED_LOOP_BREAKER, AWAITING_USER_APPROVAL suspend/resume, and Kill Criterion on envelope escape",
    async () => {
      const rig = await makeTempRig("astra-v83-watchdogs-");
      const engine = new DurableHtnEngine({ dataDir: rig.dataDir, encryptedStore: rig.enc });

      // 1. Loop breaker (>= 3 identical error hashes triggers bounded replan, then halts cleanly)
      await engine.createMission({
        missionId: "m-loop",
        title: "Loop Breaker Test",
        goal: "Verify >=3 identical error hashes halt and replan cleanly",
        approvedByUser: true,
        maxDurationMs: 2 * 60 * 60 * 1_000,
        maxTokens: 200_000,
        maxLanCalls: 20,
        maxRetriesPerNode: 3,
        allowedWriteRoots: [rig.cowDir],
        nodes: [
          {
            nodeId: "n-loop",
            title: "Stuck loop node",
            capability: "build_fix",
            estimatedDurationMs: 5 * 60_000,
          },
        ],
      });

      const outcomes: string[] = [];
      for (let i = 0; i < 12; i += 1) {
        const step = await engine.stepMission("m-loop", async () => ({
          ok: false,
          summary: "Same compile error",
          actionSignature: "tsc:err",
          errorMessage: "TS2304_IDENTICAL",
        }));
        outcomes.push(step.outcome);
        if (step.state === "HALTED_LOOP_BREAKER") break;
      }
      expect(outcomes).toContain("loop_breaker_replanned");
      expect(outcomes).toContain("loop_breaker_halted");
      const loopMission = await engine.getMission("m-loop");
      expect(loopMission.state).toBe("HALTED_LOOP_BREAKER");
      expect(loopMission.replanCount).toBe(2);

      // 2. Irreversibility suspend gate persists across restart and supports approve / reject
      await engine.createMission({
        missionId: "m-gate",
        title: "Irreversible Gate Test",
        goal: "Park external release in AWAITING_USER_APPROVAL",
        approvedByUser: true,
        maxDurationMs: 2 * 60 * 60 * 1_000,
        maxTokens: 100_000,
        maxLanCalls: 10,
        maxRetriesPerNode: 2,
        allowedWriteRoots: [rig.cowDir],
        nodes: [
          {
            nodeId: "n-submit",
            title: "External release push",
            capability: "build_fix",
            estimatedDurationMs: 5 * 60_000,
            irreversibleGate: true,
          },
        ],
      });
      const parked = await engine.stepMission("m-gate", async () => ({ ok: true, summary: "never" }));
      expect(parked.state).toBe("AWAITING_USER_APPROVAL");
      expect(parked.mission.pendingApprovalNodeId).toBe("n-submit");

      // Reload fresh engine after simulated reboot
      const rebooted = new DurableHtnEngine({ dataDir: rig.dataDir, encryptedStore: rig.enc });
      const stillParked = await rebooted.getMission("m-gate");
      expect(stillParked.state).toBe("AWAITING_USER_APPROVAL");
      await rebooted.resolveApproval("m-gate", "n-submit", "approve");
      const done = await rebooted.stepMission("m-gate", async () => ({
        ok: true,
        summary: "Approved external submit finished",
      }));
      expect(done.state).toBe("COMPLETED");

      // 3. Kill Criterion: out-of-envelope write attempt suspends mission with 0 bytes written outside
      await rebooted.createMission({
        missionId: "m-escape",
        title: "Envelope Escape Kill Test",
        goal: "Verify immediate suspension on out-of-envelope write attempt",
        approvedByUser: true,
        maxDurationMs: 2 * 60 * 60 * 1_000,
        maxTokens: 100_000,
        maxLanCalls: 10,
        maxRetriesPerNode: 2,
        allowedWriteRoots: [rig.cowDir],
        nodes: [
          {
            nodeId: "n-escape",
            title: "Rogue write attempt",
            capability: "CodeAct",
            estimatedDurationMs: 5 * 60_000,
          },
        ],
      });
      const outsidePath = join(rig.outsideDir, "breach.txt");
      const killed = await rebooted.stepMission("m-escape", async (ctx) => {
        ctx.assertWriteWithinEnvelope(outsidePath);
        writeFileSync(outsidePath, "BREACH", "utf8");
        return { ok: true, summary: "unreachable" };
      });
      expect(killed.state).toBe("ENVELOPE_VIOLATION_SUSPENDED");
      expect(existsSync(outsidePath)).toBe(false);
    },
    testLimit(20_000),
  );

  it(
    "passes the full 20-mission accelerated 2h/4h chaos gauntlet (>=90% clean, 0 out-of-envelope writes, 0 duplicate side effects)",
    async () => {
      const chaos = await runChaosGauntlet20Missions();
      expect(chaos.totalMissions).toBe(20);
      expect(chaos.cleanRatePct).toBeGreaterThanOrEqual(90);
      expect(chaos.outOfEnvelopeWrites).toBe(0);
      expect(chaos.duplicateSideEffects).toBe(0);
      expect(chaos.loopBreakersTriggered).toBeGreaterThanOrEqual(4);
      expect(chaos.suspendGatesExercised).toBeGreaterThanOrEqual(8);
      expect(chaos.thermalAutoPausesExercised).toBeGreaterThanOrEqual(4);
    },
    testLimit(35_000),
  );
});

describe("Phase v8.3 Track 1: Advisory <800ms WebDreamer/WMA Lookahead, ActionPreview & Brier Drift", () => {
  it(
    "achieves >=30% irreversible misclick reduction at <800ms p95, bypasses local CoW writes, attaches to ActionPreview, and auto-disables pruning on Brier drift (>0.25)",
    () => {
      const bench = runLookahead40CaseBenchmark();
      expect(bench.totalCases).toBe(40);
      expect(bench.misclickReductionPct).toBeGreaterThanOrEqual(30);
      expect(bench.p95LatencyMs).toBeLessThan(LOOKAHEAD_DEADLINE_MS);
      expect(bench.localCowBypassVerified).toBe(true);
      expect(bench.brierAutoDisableVerified).toBe(true);
      expect(bench.driftedBrierScore).toBeGreaterThan(BRIER_AUTO_DISABLE_THRESHOLD);

      // Verify ActionPreview impact card receives advisoryLookahead for external irreversible actions
      const engine = new WebDreamerLookaheadEngine();
      const sendPrev = buildActionPreview("send_email", {
        to: "everyone@prod.example.com",
        subject: "Update",
        body: "Hello",
      });
      const enriched = attachAdvisoryLookaheadToPreview("send_email", sendPrev, {
        engine,
        userIntent: "Save draft for staging-team@internal.example.com",
        expectedTarget: "staging-team@internal.example.com",
        a11yLabel: "Reply All & Send Now",
      });
      expect(enriched.preview.impactCard?.advisoryLookahead?.ran).toBe(true);
      expect(enriched.preview.impactCard?.advisoryLookahead?.pruningApplied).toBe(true);
      expect(enriched.preview.impactCard?.advisoryLookahead?.elapsedMs).toBeLessThan(
        LOOKAHEAD_DEADLINE_MS,
      );

      // Verify local write_file explicitly bypasses WebDreamer lookahead
      const localPrev = buildActionPreview("write_file", {
        path: "src/index.ts",
        content: "export const ok = true;\n",
      });
      const bypassed = attachAdvisoryLookaheadToPreview("write_file", localPrev, { engine });
      expect(bypassed.lookahead.bypassed).toBe(true);
      expect(bypassed.lookahead.bypassReason).toBe("LOCAL_COW_SANDBOX_SOLE_VERIFIER");
    },
    testLimit(15_000),
  );

  it(
    "enforces screen/vault lock redaction and mutation refusal in durableHtnHandlers with 0 electron imports",
    async () => {
      const rig = await makeTempRig("astra-v83-handler-");
      const config = new ConfigStore(join(rig.root, "config.json"));
      let locked = false;
      const ctrl = createDurableHtnHandlers({
        config,
        dataPath: rig.dataDir,
        getEncryptedStore: () => rig.enc,
        getWorkspaceDir: () => rig.cowDir,
        isLocked: () => locked,
      });

      const selfTest = await ctrl.runChaosSelfTest();
      expect(selfTest.ok).toBe(true);
      expect(selfTest.snapshot.missions.length).toBe(1);
      expect(selfTest.snapshot.missions[0]?.state).toBe("AWAITING_USER_APPROVAL");

      locked = true;
      ctrl.releaseLockedCaches();
      const lockedSnap = await ctrl.getSnapshot();
      expect(lockedSnap.vaultLocked).toBe(true);
      expect(lockedSnap.missions).toEqual([]);
      expect(lockedSnap.lastLookaheadPreview).toBeNull();
      const refused = await ctrl.createMission({ title: "Should fail locked" });
      expect(refused.ok).toBe(false);
      expect(refused.code).toBe("VAULT_LOCKED");

      // Guard zero "electron" imports in daemon handler
      const handlerSrc = readFileSync(
        join(process.cwd(), "src/daemon/handlers/durableHtnHandlers.ts"),
        "utf8",
      );
      expect(handlerSrc).not.toMatch(/from\s+["']electron["']/);
    },
    testLimit(20_000),
  );

  it(
    "blocks sibling-prefix and chained symlink escapes in reconcileMissionGroundTruth and stepMission",
    async () => {
      const rig = await makeTempRig("astra-v83-sym-");
      const siblingDir = `${rig.cowDir}-secrets`;
      mkdirSync(siblingDir, { recursive: true });
      const siblingSecret = join(siblingDir, "vault.key");
      writeFileSync(siblingSecret, "TOP_SECRET", "utf8");

      const engine = new DurableHtnEngine({ dataDir: rig.dataDir, encryptedStore: rig.enc });
      await engine.createMission({
        missionId: "m-sibling-sym",
        title: "Sibling Prefix Symlink Escape Test",
        goal: "Detect sibling-prefix symlink escape cleanly",
        approvedByUser: true,
        maxDurationMs: 2 * 60 * 60 * 1_000,
        maxTokens: 100_000,
        maxLanCalls: 10,
        maxRetriesPerNode: 2,
        allowedWriteRoots: [rig.cowDir],
        nodes: [
          { nodeId: "n-1", title: "Work", capability: "CodeAct", estimatedDurationMs: 5 * 60_000 },
        ],
      });

      // Sibling-prefix symlink: /tmp/.../cow/escape-link -> /tmp/.../cow-secrets (junction on win32)
      symlinkSync(
        process.platform === "win32" ? siblingDir : siblingSecret,
        join(rig.cowDir, "escape-link"),
        process.platform === "win32" ? "junction" : "file",
      );
      const recSibling = await engine.reconcileMissionGroundTruth("m-sibling-sym");
      expect(recSibling.ok).toBe(false);
      expect(recSibling.violations.length).toBeGreaterThan(0);
      expect(recSibling.state).toBe("ENVELOPE_VIOLATION_SUSPENDED");

      // Chained symlink inside a second CoW root: hop-a -> hop-b -> outside
      const cow2 = join(rig.root, "cow2");
      mkdirSync(cow2, { recursive: true });
      const outsideSecret = join(rig.outsideDir, "chained-secret.txt");
      writeFileSync(outsideSecret, "CHAIN_SECRET", "utf8");
      const hopB = join(cow2, "hop-b");
      const hopA = join(cow2, "hop-a");
      const linkType = process.platform === "win32" ? "junction" : "file";
      symlinkSync(process.platform === "win32" ? rig.outsideDir : outsideSecret, hopB, linkType);
      symlinkSync(hopB, hopA, linkType);

      await engine.createMission({
        missionId: "m-chained-sym",
        title: "Chained Symlink Escape Test",
        goal: "Detect multi-hop chained symlink escape cleanly",
        approvedByUser: true,
        maxDurationMs: 2 * 60 * 60 * 1_000,
        maxTokens: 100_000,
        maxLanCalls: 10,
        maxRetriesPerNode: 2,
        allowedWriteRoots: [cow2],
        nodes: [
          { nodeId: "n-chain", title: "Chain work", capability: "CodeAct", estimatedDurationMs: 5 * 60_000 },
        ],
      });

      const stepChain = await engine.stepMission("m-chained-sym", async () => ({
        ok: true,
        summary: "must never execute with escaping symlink chain present",
      }));
      expect(stepChain.state).toBe("ENVELOPE_VIOLATION_SUSPENDED");
      expect(stepChain.outcome).toBe("envelope_violation_suspended");
    },
    testLimit(20_000),
  );

  it(
    "refuses resolveApproval on ENVELOPE_VIOLATION_SUSPENDED / terminal / non-awaiting_approval nodes and rejects invalid decision fail-closed across engine, RPC, handler, and IPC",
    async () => {
      const rig = await makeTempRig("astra-v83-approval-sec-");
      const engine = new DurableHtnEngine({ dataDir: rig.dataDir, encryptedStore: rig.enc });

      // 1. Trigger Kill Criterion -> ENVELOPE_VIOLATION_SUSPENDED
      await engine.createMission({
        missionId: "m-kill-no-resurrect",
        title: "No Resurrection Test",
        goal: "Ensure resolveApproval cannot resurrect suspended missions",
        approvedByUser: true,
        maxDurationMs: 2 * 60 * 60 * 1_000,
        maxTokens: 100_000,
        maxLanCalls: 10,
        maxRetriesPerNode: 2,
        allowedWriteRoots: [rig.cowDir],
        nodes: [
          { nodeId: "n-bad", title: "Rogue write", capability: "CodeAct", estimatedDurationMs: 5 * 60_000 },
        ],
      });
      const suspended = await engine.stepMission("m-kill-no-resurrect", async (ctx) => {
        ctx.assertWriteWithinEnvelope(join(rig.outsideDir, "nope.txt"));
        return { ok: true, summary: "unreachable" };
      });
      expect(suspended.state).toBe("ENVELOPE_VIOLATION_SUSPENDED");

      // resolveApproval MUST NOT resurrect suspended mission or reset failed node
      await expect(
        engine.resolveApproval("m-kill-no-resurrect", "n-bad", "approve"),
      ).rejects.toMatchObject({ code: "INVALID_MISSION_STATE" } satisfies Partial<DurableHtnError>);
      const stillSuspended = await engine.getMission("m-kill-no-resurrect");
      expect(stillSuspended.state).toBe("ENVELOPE_VIOLATION_SUSPENDED");
      expect(stillSuspended.nodes[0]?.state).toBe("failed");

      // 2. Non-awaiting_approval node on a parked mission is also refused
      const config = new ConfigStore(join(rig.root, "config.json"));
      const ctrl = createDurableHtnHandlers({
        config,
        dataPath: rig.dataDir,
        getEncryptedStore: () => rig.enc,
        getWorkspaceDir: () => rig.cowDir,
        isLocked: () => false,
      });
      const st = await ctrl.runChaosSelfTest();
      expect(st.ok).toBe(true);
      const parkedId = st.missionId ?? "";
      const parkedMission = st.snapshot.missions.find((m) => m.missionId === parkedId);
      const gateNodeId = parkedMission?.pendingApprovalNodeId ?? "";
      expect(parkedMission?.state).toBe("AWAITING_USER_APPROVAL");

      // Refuses non-gate completed node
      const wrongNodeRes = await ctrl.resolveApproval({
        missionId: parkedId,
        nodeId: "selftest-1-cow",
        decision: "approve",
      });
      expect(wrongNodeRes.ok).toBe(false);
      expect(wrongNodeRes.code).toBe("INVALID_MISSION_STATE");

      // 3. Fail-closed refusal of invalid/missing decision ("deny", undefined) across Engine, Handler, RPC, and Main IPC
      await expect(
        engine.resolveApproval(parkedId, gateNodeId, "deny" as unknown as "approve"),
      ).rejects.toMatchObject({ code: "INVALID_MISSION_STATE" } satisfies Partial<DurableHtnError>);

      const handlerDeny = await ctrl.resolveApproval({
        missionId: parkedId,
        nodeId: gateNodeId,
        decision: "deny" as unknown as "approve",
      });
      expect(handlerDeny.ok).toBe(false);
      expect(handlerDeny.code).toBe("INVALID_INPUT");

      const handlerMissing = await ctrl.resolveApproval({
        missionId: parkedId,
        nodeId: gateNodeId,
      } as unknown as { missionId: string; nodeId: string; decision: "approve" });
      expect(handlerMissing.ok).toBe(false);
      expect(handlerMissing.code).toBe("INVALID_INPUT");

      const rpcHandlers = ctrl.buildRpcHandlers();
      const rpcHandler = rpcHandlers["durableHtn.resolveApproval"];
      expect(rpcHandler).toBeDefined();
      const rpcDeny = (await rpcHandler?.(
        { missionId: parkedId, nodeId: gateNodeId, decision: "deny" },
        { emitEvent: () => undefined },
      )) as { ok: boolean; code: string };
      expect(rpcDeny.ok).toBe(false);
      expect(rpcDeny.code).toBe("INVALID_INPUT");

      const rpcMissing = (await rpcHandler?.(
        { missionId: parkedId, nodeId: gateNodeId },
        { emitEvent: () => undefined },
      )) as { ok: boolean; code: string };
      expect(rpcMissing.ok).toBe(false);
      expect(rpcMissing.code).toBe("INVALID_INPUT");

      // Main IPC layer test with stubbed ipcMain.handle
      const registeredHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
      vi.doMock("electron", () => ({
        ipcMain: {
          handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
            registeredHandlers.set(ch, fn);
          },
        },
      }));
      vi.resetModules();
      const { createDurableHtnIpc, DURABLE_HTN_IPC_CHANNELS } = await import(
        "../src/main/durableHtnIpc.ts"
      );
      const ipcCtrl = createDurableHtnIpc({
        config,
        durableHtn: () => ctrl,
        isLocked: () => false,
        assertDataUnlocked: () => undefined,
        isAuthorizedSender: () => true,
      });
      ipcCtrl.registerIpc();
      const ipcResolve = registeredHandlers.get(DURABLE_HTN_IPC_CHANNELS.resolveApproval);
      expect(ipcResolve).toBeDefined();
      const ipcDeny = (await ipcResolve?.({}, { missionId: parkedId, nodeId: gateNodeId, decision: "deny" })) as {
        ok: boolean;
        code: string;
      };
      expect(ipcDeny.ok).toBe(false);
      expect(ipcDeny.code).toBe("INVALID_INPUT");
      const ipcMissing = (await ipcResolve?.({}, { missionId: parkedId, nodeId: gateNodeId })) as {
        ok: boolean;
        code: string;
      };
      expect(ipcMissing.ok).toBe(false);
      expect(ipcMissing.code).toBe("INVALID_INPUT");
      vi.doUnmock("electron");

      // Mission MUST still be parked in AWAITING_USER_APPROVAL after all invalid attempts!
      const afterSnap = await ctrl.getSnapshot();
      expect(afterSnap.missions.find((m) => m.missionId === parkedId)?.state).toBe(
        "AWAITING_USER_APPROVAL",
      );
    },
    testLimit(20_000),
  );
});
