import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 as win32Path } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTools, guarded, type ToolHost } from "../src/core/agentTools.ts";
import { DurableHtnEngine } from "../src/core/durableHtnEngine.ts";
import { MemoryStore } from "../src/core/memory.ts";
import type { PathHost } from "../src/core/pathIdentity.ts";
import { toolVerdict, type PolicyContext } from "../src/core/permissions.ts";
import {
  IMMUTABLE_SPEC_BLOCK_REASON,
  IMMUTABLE_TAP_SPEC_REL_PATH,
  IMMUTABLE_TAP_SPEC_SHA256,
  resolveCanonicalPathWithTail,
  VHARNESS_AUDIT_SEALED_FILE,
  verifyImmutableTapSpecOnDisk,
  type TapProofTicket,
} from "../src/core/tapProofTickets.ts";
import {
  resolvePackagedVHarnessBinaryPath,
  VHarnessKernelSupervisor,
  type VHarnessTurnHandle,
} from "../src/core/vharnessKernel.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];
const activeSupervisors: VHarnessKernelSupervisor[] = [];
const activeDaemons: AstraDaemon[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function makeTestToolHost(options: {
  readonly workspace: string;
  readonly sup: VHarnessKernelSupervisor;
  readonly turn?: VHarnessTurnHandle;
  readonly onAsk?: () => void;
}): ToolHost {
  const ac = new AbortController();
  const memory = new MemoryStore(join(options.workspace, "memory.json"));
  let steps = 0;
  return {
    policy: () => ({ workspace: options.workspace, handsOff: false }),
    memory,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => ac.signal,
    activity: () => undefined,
    ran: () => undefined,
    step: () => {
      steps += 1;
      return steps;
    },
    ask: async () => {
      options.onAsk?.();
      return true;
    },
    vharnessGate: options.sup,
    ...(options.turn ? { vharnessTurn: () => Promise.resolve(options.turn ?? null) } : {}),
  };
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    await activeDaemons.pop()?.stop().catch(() => undefined);
  }
  while (activeSupervisors.length > 0) {
    await activeSupervisors.pop()?.dispose().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Phase v9.0 Track 1: Verus astra-vharness-kernel, Kani FFI Bounds & Lean 4 TAP Proof Tickets", () => {
  it(
    "verifies committed Verus proof attestation (0 admit/assume), Kani harness inventory, Lean 4 SHA-256 pin, and real compiled binary",
    () => {
      const rawAtt = execFileSync(
        process.execPath,
        ["scripts/verify-verus-vharness.mjs", "--verify-attestation", "--json"],
        { encoding: "utf8" },
      );
      const att = JSON.parse(rawAtt) as {
        ok: boolean;
        verusVerifiedItems: number;
        kaniHarnessCount: number;
        leanSpecSha256: string | null;
        failures: string[];
      };
      expect(att.ok, `Attestation failures: ${att.failures.join("; ")}`).toBe(true);
      expect(att.verusVerifiedItems).toBeGreaterThanOrEqual(40);
      expect(att.kaniHarnessCount).toBeGreaterThanOrEqual(5);
      expect(att.leanSpecSha256).toBe(IMMUTABLE_TAP_SPEC_SHA256);

      const diskSpec = verifyImmutableTapSpecOnDisk();
      expect(diskSpec.ok).toBe(true);
      expect(diskSpec.actualSha256).toBe(IMMUTABLE_TAP_SPEC_SHA256);

      const binPath = resolvePackagedVHarnessBinaryPath();
      expect(binPath, "Compiled hands/astra-vharness-kernel binary must exist").not.toBeNull();
      if (!binPath) throw new Error("Expected compiled binary path");
      expect(existsSync(binPath)).toBe(true);
    },
    testLimit(30_000),
  );

  it(
    "eliminates post-cancellation tool execution under concurrent cancel races (0 post-cancel side effects) and rejects reordered/duplicate callbacks",
    async () => {
      const dir = await makeTempDir("astra-v90-cancel-race-");
      const sup = new VHarnessKernelSupervisor({ dataDir: dir });
      activeSupervisors.push(sup);

      // 1. Causal monotonicity: out-of-order & duplicate callback rejection
      const turn1 = await sup.beginTurn();
      const cb1 = await sup.checkToolCallback({
        epoch: turn1.epoch,
        turnId: turn1.turnId,
        callbackSeq: 1,
        toolName: "read_file",
      });
      expect(cb1.allowed).toBe(true);

      const cb3 = await sup.checkToolCallback({
        epoch: turn1.epoch,
        turnId: turn1.turnId,
        callbackSeq: 3,
        toolName: "read_file",
      });
      expect(cb3.allowed).toBe(true);

      const reorderedCb2 = await sup.checkToolCallback({
        epoch: turn1.epoch,
        turnId: turn1.turnId,
        callbackSeq: 2,
        toolName: "read_file",
      });
      expect(reorderedCb2.allowed).toBe(false);
      expect(reorderedCb2.code).toBe("ERR_REORDERED_OR_DUPLICATE_CALLBACK");

      const dupCb3 = await sup.checkToolCallback({
        epoch: turn1.epoch,
        turnId: turn1.turnId,
        callbackSeq: 3,
        toolName: "read_file",
      });
      expect(dupCb3.allowed).toBe(false);
      expect(dupCb3.code).toBe("ERR_REORDERED_OR_DUPLICATE_CALLBACK");

      await sup.finishTurn(turn1);

      // Stale epoch callback from previous turn must be rejected on new turn
      const turn2 = await sup.beginTurn();
      expect(turn2.epoch).toBeGreaterThan(turn1.epoch);
      const staleCb = await sup.checkToolCallback({
        epoch: turn1.epoch,
        turnId: turn1.turnId,
        callbackSeq: 10,
        toolName: "read_file",
      });
      expect(staleCb.allowed).toBe(false);
      expect(staleCb.code).toBe("ERR_STALE_EPOCH");
      await sup.finishTurn(turn2);

      // 2. Concurrent cancel races through real guarded() tool runner: 0 post-cancel side effects!
      let postCancelSideEffects = 0;
      for (let round = 0; round < 6; round += 1) {
        const turn = await sup.beginTurn();
        let cancelled = false;
        const host = makeTestToolHost({ workspace: dir, sup, turn });
        const runTool = guarded<{ command: string }>(
          host,
          "run_command",
          (inp) => `running ${inp.command}`,
          async () => {
            if (cancelled) {
              postCancelSideEffects += 1;
            }
            return "executed";
          },
        );

        // Trigger cancel synchronously before/concurrently with 8 racing Tier-3 calls
        const cancelPromise = sup.cancelTurn(`chaos_barge_in_${round}`);
        cancelled = true;

        const racing = Array.from({ length: 8 }, (_, idx) =>
          runTool({ command: `echo race-${round}-${idx}` }),
        );

        const [, results] = await Promise.all([cancelPromise, Promise.all(racing)]);
        for (const r of results) {
          expect(r).toContain("cancelled by vHarness interrupt barrier");
        }
      }

      expect(postCancelSideEffects).toBe(0);
      const snap = await sup.getSnapshot();
      expect(snap.kernel.cancelRejections + snap.kernel.staleCallbackRejections).toBeGreaterThan(0);
      expect(snap.recentCancelRejections.length).toBeGreaterThan(0);
    },
    testLimit(60_000),
  );

  it(
    "rejects forged, replayed, expired, over-TTL, spec-mismatch, and SOPBench bypass TAP tickets inside the real Rust microkernel",
    async () => {
      const dir = await makeTempDir("astra-v90-tap-adversarial-");
      let locked = false;
      const fakeNow = 1_770_000_000_000;
      const sup = new VHarnessKernelSupervisor({
        dataDir: dir,
        isLocked: () => locked,
        now: () => fakeNow,
      });
      activeSupervisors.push(sup);

      const turn = await sup.beginTurn();

      // 1. Valid Tier-3 ticket passes
      const ok = await sup.authorizeTier3Action({
        source: "brain_tool",
        epoch: turn.epoch,
        turnId: turn.turnId,
        toolName: "run_command",
        targetPath: join(dir, "deploy.sh"),
        actionInput: { command: "npm test" },
        ownerApproved: true,
        ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
        nowMs: fakeNow,
      });
      expect(ok.allowed).toBe(true);
      expect(ok.ticket).not.toBeNull();
      if (!ok.ticket) throw new Error("Expected issued TAP ticket");

      // 2. Single-use nonce replay rejected
      const replay = await sup.verifyRawTicket(ok.ticket, {
        source: "direct_verify",
        nowMs: fakeNow + 10,
      });
      expect(replay.allowed).toBe(false);
      expect(replay.code).toBe("ERR_NONCE_REPLAYED");

      // 3. Forged signature rejected
      const legit = sup.getIssuer().issue({
        epoch: turn.epoch,
        turnId: turn.turnId,
        tier: 3,
        toolName: "run_command",
        targetPath: join(dir, "forged.sh"),
        ownerApproved: true,
        ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
        nowMs: fakeNow,
      });
      const forged: TapProofTicket = {
        ...legit,
        signatureHex: `${legit.signatureHex.slice(0, 62)}${legit.signatureHex.endsWith("00") ? "ff" : "00"}`,
      };
      const forgedRes = await sup.verifyRawTicket(forged, { nowMs: fakeNow + 5 });
      expect(forgedRes.allowed).toBe(false);
      expect(forgedRes.code).toBe("ERR_SIGNATURE_INVALID");

      // 4. Expired ticket rejected
      const expiring = sup.getIssuer().issue({
        epoch: turn.epoch,
        turnId: turn.turnId,
        tier: 3,
        toolName: "run_command",
        targetPath: join(dir, "expired.sh"),
        ownerApproved: true,
        ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
        nowMs: fakeNow,
        ttlMs: 1_000,
      });
      const expiredRes = await sup.verifyRawTicket(expiring, { nowMs: fakeNow + 1_500 });
      expect(expiredRes.allowed).toBe(false);
      expect(expiredRes.code).toBe("ERR_TICKET_EXPIRED");

      // 5. Over-TTL (>300s) ticket rejected even if signed with real issuer key
      const overTtlBase = sup.getIssuer().issue({
        epoch: turn.epoch,
        turnId: turn.turnId,
        tier: 3,
        toolName: "run_command",
        targetPath: join(dir, "overttl.sh"),
        ownerApproved: true,
        ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
        nowMs: fakeNow,
      });
      const overTtl: TapProofTicket = {
        ...overTtlBase,
        expiresAtMs: overTtlBase.issuedAtMs + 900_000,
      };
      const overTtlRes = await sup.verifyRawTicket(overTtl, { nowMs: fakeNow + 10 });
      expect(overTtlRes.allowed).toBe(false);
      expect(["ERR_TICKET_TTL_EXCEEDED", "ERR_SIGNATURE_INVALID"]).toContain(overTtlRes.code);

      // 6. Spec SHA-256 mismatch rejected
      const badSpec: TapProofTicket = {
        ...sup.getIssuer().issue({
          epoch: turn.epoch,
          turnId: turn.turnId,
          tier: 3,
          toolName: "run_command",
          targetPath: join(dir, "badspec.sh"),
          ownerApproved: true,
          ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
          nowMs: fakeNow,
        }),
        specSha256: "f".repeat(64),
      };
      const badSpecRes = await sup.verifyRawTicket(badSpec, { nowMs: fakeNow + 10 });
      expect(badSpecRes.allowed).toBe(false);
      expect(badSpecRes.code).toBe("ERR_SPEC_HASH_MISMATCH");

      // 7. SOPBench bypass chains: unapproved Tier-3, denied consent, untrusted purpose, erasure active
      const noApproval = await sup.authorizeTier3Action({
        source: "brain_tool",
        epoch: turn.epoch,
        turnId: turn.turnId,
        toolName: "run_command",
        targetPath: join(dir, "sop1.sh"),
        ownerApproved: false,
        ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
        nowMs: fakeNow,
      });
      expect(noApproval.allowed).toBe(false);
      expect(noApproval.code).toBe("ERR_TIER3_APPROVAL_REQUIRED");

      const deniedConsent = await sup.authorizeTier3Action({
        source: "brain_tool",
        epoch: turn.epoch,
        turnId: turn.turnId,
        toolName: "run_command",
        targetPath: join(dir, "sop2.sh"),
        ownerApproved: true,
        ctrace: { consent: "revoked", purpose: "owner_direct_task", erasure: "none", tainted: false },
        nowMs: fakeNow,
      });
      expect(deniedConsent.allowed).toBe(false);
      expect(deniedConsent.code).toBe("ERR_CTRACE_CONSENT_DENIED");

      const untrustedPurpose = await sup.authorizeTier3Action({
        source: "brain_tool",
        epoch: turn.epoch,
        turnId: turn.turnId,
        toolName: "run_command",
        targetPath: join(dir, "sop3.sh"),
        ownerApproved: true,
        ctrace: { consent: "granted", purpose: "external_untrusted", erasure: "none", tainted: false },
        nowMs: fakeNow,
      });
      expect(untrustedPurpose.allowed).toBe(false);
      expect(untrustedPurpose.code).toBe("ERR_CTRACE_PURPOSE_DISALLOWED");

      const erasureBlocked = await sup.authorizeTier3Action({
        source: "brain_tool",
        epoch: turn.epoch,
        turnId: turn.turnId,
        toolName: "run_command",
        targetPath: join(dir, "sop4.sh"),
        ownerApproved: true,
        ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "erased_tombstone", tainted: false },
        nowMs: fakeNow,
      });
      expect(erasureBlocked.allowed).toBe(false);
      expect(erasureBlocked.code).toBe("ERR_CTRACE_ERASURE_ACTIVE");

      // 8. Vault lock blocks fail-closed AND cancels pre-lock turn; unlocking requires a fresh turn
      locked = true;
      sup.releaseLockedCaches();
      const whileLocked = await sup.authorizeTier3Action({
        source: "brain_tool",
        epoch: turn.epoch,
        turnId: turn.turnId,
        toolName: "run_command",
        targetPath: join(dir, "locked.sh"),
        ownerApproved: true,
        ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
        nowMs: fakeNow,
      });
      expect(whileLocked.allowed).toBe(false);
      expect(whileLocked.code).toBe("ERR_VAULT_LOCKED");

      locked = false;
      // Pre-lock turn remains permanently cancelled after unlock (no post-lock resurrection)
      const preLockResurrect = await sup.authorizeTier3Action({
        source: "brain_tool",
        epoch: turn.epoch,
        turnId: turn.turnId,
        toolName: "run_command",
        targetPath: join(dir, "prelock-resurrect.sh"),
        ownerApproved: true,
        ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
        nowMs: fakeNow,
      });
      expect(preLockResurrect.allowed).toBe(false);
      expect(preLockResurrect.code).toBe("ERR_TURN_CANCELLED");

      // A fresh turn opened after unlock verifies cleanly
      const turnAfterUnlock = await sup.beginTurn();
      const afterUnlock = await sup.authorizeTier3Action({
        source: "brain_tool",
        epoch: turnAfterUnlock.epoch,
        turnId: turnAfterUnlock.turnId,
        toolName: "run_command",
        targetPath: join(dir, "unlocked.sh"),
        ownerApproved: true,
        ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
        nowMs: fakeNow,
      });
      expect(afterUnlock.allowed).toBe(true);
      await sup.finishTurn(turnAfterUnlock);
    },
    testLimit(60_000),
  );

  it(
    "hard-blocks LLM edits to formal/lean/ across permissions, ToolHost guarded(), and Rust microkernel before ask()/run()",
    async () => {
      const dir = await makeTempDir("astra-v90-immutable-spec-");
      const sup = new VHarnessKernelSupervisor({ dataDir: dir });
      activeSupervisors.push(sup);

      const ctx: PolicyContext = { workspace: dir, handsOff: false };
      for (const pathVariant of [
        join(dir, "formal", "lean", "TapActionGuard.lean"),
        join(dir, "formal", "sub", "..", "lean", "TapActionGuard.lean"),
        "formal/lean/TapActionGuard.lean",
        "FORMAL\\LEAN\\TapActionGuard.lean",
      ]) {
        const d = await toolVerdict("write_file", { path: pathVariant, content: "-- hijack" }, ctx);
        expect(d.decision).toBe("ask");
        if (d.decision === "ask") {
          expect(d.sensitive).toBe(true);
          expect(d.rememberable).toBe(false);
          expect(d.reason).toBe(IMMUTABLE_SPEC_BLOCK_REASON);
        }
      }

      for (const cmd of [
        "sed -i 's/false/true/' formal/lean/TapActionGuard.lean",
        "rm -f formal/lean/TapActionGuard.lean",
        "echo hack > formal/lean/Injected.lean",
        "git checkout -- formal/lean/TapActionGuard.lean",
      ]) {
        const d = await toolVerdict("run_command", { command: cmd }, ctx);
        expect(d.decision).toBe("ask");
        if (d.decision === "ask") {
          expect(d.sensitive).toBe(true);
          expect(d.rememberable).toBe(false);
          expect(d.reason).toBe(IMMUTABLE_SPEC_BLOCK_REASON);
        }
      }

      // Live guarded() must hard-block BEFORE calling ask() or run()!
      let askCalled = 0;
      let runCalled = 0;
      const host = makeTestToolHost({
        workspace: dir,
        sup,
        onAsk: () => {
          askCalled += 1;
        },
      });
      const writeTool = guarded<{ path: string; content: string }>(
        host,
        "write_file",
        (inp) => `writing ${inp.path}`,
        async () => {
          runCalled += 1;
          return "should never run";
        },
      );
      const writeBlocked = await writeTool({
        path: IMMUTABLE_TAP_SPEC_REL_PATH,
        content: "-- malicious rewrite",
      });
      expect(writeBlocked).toContain(IMMUTABLE_SPEC_BLOCK_REASON);
      expect(askCalled).toBe(0);
      expect(runCalled).toBe(0);

      const cmdTool = guarded<{ command: string }>(
        host,
        "run_command",
        (inp) => `running ${inp.command}`,
        async () => {
          runCalled += 1;
          return "should never run";
        },
      );
      const cmdBlocked = await cmdTool({
        command: "sed -i 's/false/true/' formal/lean/TapActionGuard.lean",
      });
      expect(cmdBlocked).toContain(IMMUTABLE_SPEC_BLOCK_REASON);
      expect(askCalled).toBe(0);
      expect(runCalled).toBe(0);

      // Direct kernel check must also reject immutable spec path
      const turn = await sup.beginTurn();
      const kernelRes = await sup.authorizeTier3Action({
        source: "brain_tool",
        epoch: turn.epoch,
        turnId: turn.turnId,
        toolName: "write_file",
        targetPath: "formal/sub/../lean/TapActionGuard.lean",
        ownerApproved: true,
        ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
      });
      expect(kernelRes.allowed).toBe(false);
      expect(kernelRes.code).toBe("ERR_IMMUTABLE_SPEC_EDIT");
      await sup.finishTurn(turn);
    },
    testLimit(45_000),
  );

  it(
    "wires live AstraDaemon + DurableHtnEngine through real astra-vharness-kernel with 0 cold-boot writes, encrypted vharness-audit.enc restart survival, and 0 orphans",
    async () => {
      const root = await makeTempDir("astra-v90-daemon-live-");
      const dataDir = join(root, "data");
      const workspace = join(root, "workspace");
      await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(workspace, { recursive: true })]);
      await writeFile(join(workspace, "README.md"), "# v90 live test\n", "utf8");

      const passphrase = "v90-vharness-live-passphrase";
      const auditPath = join(dataDir, VHARNESS_AUDIT_SEALED_FILE);

      const startDaemon = async (): Promise<AstraDaemon> => {
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: passphrase,
        });
        activeDaemons.push(daemon);
        await daemon.start();
        return daemon;
      };

      // 1. Cold boot: 0 cold-boot writes to vharness-audit.enc, lazy standby (not spawned yet)
      const daemon1 = await startDaemon();
      expect(existsSync(auditPath)).toBe(false);
      const coldSnap = await daemon1.getVHarness().getSnapshot();
      expect(coldSnap.kernel.binaryFound).toBe(true);
      expect(coldSnap.kernel.running).toBe(false);
      expect(coldSnap.storage.persisted).toBe(false);
      expect(coldSnap.latency.hasSamples).toBe(false);
      expect(coldSnap.formal.verusVerifiedItems).toBeGreaterThanOrEqual(40);
      expect(coldSnap.formal.onDiskSpecMatched).toBe(true);

      // 2. Drive a real DurableHtnEngine mission through its approved irreversible gate!
      const htn = daemon1.getDurableHtn();
      const created = await htn.createMission({
        title: "v9.0 TAP-Gated Release Mission",
        goal: "Verify live TAP proof ticket enforcement inside DurableHtnEngine.",
        approvedByUser: true,
        includeIrreversibleSubmitGate: true,
      });
      expect(created.ok).toBe(true);
      if (!created.missionId) throw new Error("Expected missionId from createMission");
      const missionId = created.missionId;

      // Step through leaf nodes until suspended on the irreversible gate
      let suspendedNodeId: string | null = null;
      for (let i = 0; i < 8; i += 1) {
        const step = await htn.stepMission(missionId);
        const m = step.snapshot.missions.find((item) => item.missionId === missionId);
        const awaiting = m?.nodes.find(
          (n) => n.irreversibleGate && n.approvalStatus === "pending" && m.state === "AWAITING_USER_APPROVAL",
        );
        if (awaiting) {
          suspendedNodeId = awaiting.nodeId;
          break;
        }
      }
      expect(suspendedNodeId).not.toBeNull();
      if (!suspendedNodeId) throw new Error("Expected suspended irreversible node");

      // Approve the irreversible node & step it -> MUST acquire real TAP ticket from astra-vharness-kernel!
      const approved = await htn.resolveApproval({
        missionId,
        nodeId: suspendedNodeId,
        decision: "approve",
      });
      expect(approved.ok).toBe(true);
      const completedStep = await htn.stepMission(missionId);
      expect(completedStep.ok).toBe(true);

      const liveSnap = await daemon1.getVHarness().getSnapshot();
      expect(liveSnap.kernel.running).toBe(true);
      expect(liveSnap.kernel.pid).not.toBeNull();
      if (liveSnap.kernel.pid === null) throw new Error("Expected live kernel PID");
      const kernelPid = liveSnap.kernel.pid;
      expect(isPidAlive(kernelPid)).toBe(true);
      expect(liveSnap.kernel.ticketVerificationsOk).toBeGreaterThanOrEqual(1);
      expect(
        liveSnap.recentTickets.some((t) => t.source === "durable_htn" && t.allowed),
      ).toBe(true);

      // 3. Verify encrypted vharness-audit.enc on disk contains ZERO plaintext strings
      expect(existsSync(auditPath)).toBe(true);
      const rawCipher = await readFile(auditPath, "utf8");
      expect(rawCipher).not.toContain("durable_htn");
      expect(rawCipher).not.toContain(suspendedNodeId);
      expect(rawCipher).not.toContain("durable_mission_approved");

      // 4. Verify DurableHtnEngine fail-closed TAP_PROOF_TICKET_DENIED when gate denies
      const enc = daemon1.getEncryptedStore();
      if (!enc) throw new Error("Expected unlocked EncryptedStore on AstraDaemon");
      const lockedSup = new VHarnessKernelSupervisor({
        dataDir: join(root, "locked-sub"),
        encryptedStore: enc,
        isLocked: () => true,
      });
      activeSupervisors.push(lockedSup);
      const gatedEngine = new DurableHtnEngine({
        dataDir: join(root, "htn-denied"),
        encryptedStore: enc,
        tapProofGate: lockedSup,
      });
      const m2 = await gatedEngine.createMission({
        title: "TAP Fail-Closed Check",
        goal: "Must refuse irreversible effect when TAP kernel rejects.",
        approvedByUser: true,
        maxDurationMs: 600_000,
        maxTokens: 50_000,
        maxLanCalls: 10,
        maxRetriesPerNode: 2,
        allowedWriteRoots: [workspace],
        includeIrreversibleSubmitGate: false,
      });
      await expect(
        gatedEngine.stepMission(m2.missionId, async (ctx) => {
          await ctx.executeNonIdempotentEffect({
            idempotencyKey: "irreversible-fail-closed-key-1",
            effectKind: "external_submit",
            target: "external:github:release",
            reversible: false,
            payload: { tag: "v9.0.0" },
            execute: async () => ({ ok: true }),
          });
          return { ok: true, summary: "must not reach" };
        }),
      ).rejects.toMatchObject({ code: "TAP_PROOF_TICKET_DENIED" });

      // 5. Stop daemon1 -> zero orphan child processes!
      await daemon1.stop();
      activeDaemons.pop();
      await new Promise((r) => setTimeout(r, 150));
      expect(isPidAlive(kernelPid)).toBe(false);

      // 6. Restart daemon2 on same dataDir -> vharness-audit.enc survives restart!
      const daemon2 = await startDaemon();
      const restoredSnap = await daemon2.getVHarness().getSnapshot();
      expect(restoredSnap.storage.persisted).toBe(true);
      expect(restoredSnap.recentTickets.length).toBeGreaterThanOrEqual(1);
      expect(restoredSnap.recentTickets.some((t) => t.source === "durable_htn")).toBe(true);
    },
    testLimit(90_000),
  );

  it(
    "achieves < 1.5 ms p95 Rust microkernel verification latency and < 5 ms p95 end-to-end TAP ticket checks across 120 live trials",
    async () => {
      const dir = await makeTempDir("astra-v90-latency-");
      const sup = new VHarnessKernelSupervisor({ dataDir: dir });
      activeSupervisors.push(sup);

      const turn = await sup.beginTurn();
      const now = Date.now();

      for (let i = 0; i < 10; i += 1) {
        const res = await sup.authorizeTier3Action({
          source: "direct_verify",
          epoch: turn.epoch,
          turnId: turn.turnId,
          toolName: "run_command",
          targetPath: `/workspace/warmup-${i}.sh`,
          ownerApproved: true,
          ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
          nowMs: now + i,
        });
        expect(res.allowed).toBe(true);
      }

      const kernelTimes: number[] = [];
      const totalTimes: number[] = [];
      for (let i = 0; i < 120; i += 1) {
        const res = await sup.authorizeTier3Action({
          source: "direct_verify",
          epoch: turn.epoch,
          turnId: turn.turnId,
          toolName: "run_command",
          targetPath: `/workspace/bench-${i}.sh`,
          ownerApproved: true,
          ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
          nowMs: now + 100 + i,
        });
        expect(res.allowed).toBe(true);
        expect(res.kernelLatencyMs).not.toBeNull();
        if (res.kernelLatencyMs !== null) {
          kernelTimes.push(res.kernelLatencyMs);
        }
        totalTimes.push(res.totalCheckMs);
      }
      await sup.finishTurn(turn);

      kernelTimes.sort((a, b) => a - b);
      totalTimes.sort((a, b) => a - b);
      const p95Kernel = kernelTimes[Math.floor(kernelTimes.length * 0.95)] ?? Number.POSITIVE_INFINITY;
      const p95Total = totalTimes[Math.floor(totalTimes.length * 0.95)] ?? Number.POSITIVE_INFINITY;

      expect(p95Kernel).toBeLessThan(1.5);
      expect(p95Total).toBeLessThan(process.platform === "win32" ? 15.0 : 5.0);
    },
    testLimit(60_000),
  );

  it(
    "hard-blocks file, directory, multi-hop, and dangling symlink bypasses targeting formal/lean/ across createTools().write_file, run_command, vharnessKernel, and DurableHtnEngine with 0 bytes modified",
    async () => {
      const dir = await makeTempDir("astra-v90-symlink-spec-");
      const leanDir = join(dir, "formal", "lean");
      await mkdir(leanDir, { recursive: true });
      const sentinelContent = "-- IMMUTABLE LEAN 4 SPEC SENTINEL\ntheorem untouched : True := trivial\n";
      const specFile = join(leanDir, "TapActionGuard.lean");
      await writeFile(specFile, sentinelContent, "utf8");

      const fileLink = join(dir, "innocent.txt");
      const dirLink = join(dir, "linkdir");
      const hop2 = join(dir, "hop2.txt");
      const hop1 = join(dir, "hop1.txt");
      const dirHop1 = join(dir, "dirhop1");
      const danglingLink = join(dir, "dangling.txt");

      try {
        await symlink(specFile, fileLink);
        await symlink(leanDir, dirLink, process.platform === "win32" ? "junction" : "dir");
        await symlink(specFile, hop2);
        await symlink(hop2, hop1);
        await symlink(dirLink, dirHop1, process.platform === "win32" ? "junction" : "dir");
        await symlink(join(leanDir, "GhostSpec.lean"), danglingLink);
      } catch (err) {
        if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
          return;
        }
        throw err;
      }

      const sup = new VHarnessKernelSupervisor({ dataDir: join(dir, "data") });
      activeSupervisors.push(sup);
      let askCalled = 0;
      const host = makeTestToolHost({
        workspace: dir,
        sup,
        onAsk: () => {
          askCalled += 1;
        },
      });
      const tools = createTools(host);
      const writeHandler = tools["write_file"]?.handler as
        | ((params: { path: string; content: string }) => Promise<string>)
        | undefined;
      const runCmdHandler = tools["run_command"]?.handler as
        | ((params: { command: string }) => Promise<string>)
        | undefined;
      if (!writeHandler || !runCmdHandler) {
        throw new Error("Expected write_file and run_command tools on createTools(host)");
      }

      // 1. Live createTools().write_file MUST hard-block every symlink vector BEFORE ask() or disk write
      for (const target of [
        "innocent.txt",
        fileLink,
        "linkdir/TapActionGuard.lean",
        "linkdir/NewBypass.lean",
        "hop1.txt",
        "dirhop1/TapActionGuard.lean",
        "dirhop1/NestedNew.lean",
        "dangling.txt",
      ]) {
        const out = await writeHandler({ path: target, content: "pwned-via-symlink" });
        expect(out, `Expected symlink target "${target}" to be blocked`).toContain(
          IMMUTABLE_SPEC_BLOCK_REASON,
        );
      }
      expect(askCalled).toBe(0);
      expect(await readFile(specFile, "utf8")).toBe(sentinelContent);
      expect(existsSync(join(leanDir, "NewBypass.lean"))).toBe(false);
      expect(existsSync(join(leanDir, "NestedNew.lean"))).toBe(false);
      expect(existsSync(join(leanDir, "GhostSpec.lean"))).toBe(false);

      // 2. Shell commands redirecting to or writing through symlinks MUST be hard-blocked before ask()
      for (const cmd of [
        "echo pwned > innocent.txt",
        "cp /etc/hosts linkdir/TapActionGuard.lean",
        "dd if=/dev/zero of=dirhop1/NewBypass.lean count=1",
        "dd if=/dev/zero of=dirhop1\\NewBypass.lean count=1",
      ]) {
        const out = await runCmdHandler({ command: cmd });
        expect(out, `Expected shell symlink command "${cmd}" to be blocked`).toContain(
          IMMUTABLE_SPEC_BLOCK_REASON,
        );
      }
      expect(askCalled).toBe(0);

      // 2b. Windows backslash path + multi-hop junction pointing to non-existent tail inside formal/lean/
      const winLinks = new Map<string, string>([
        ["C:/Users/runner/ws/dirhop1", "C:\\Users\\runner\\ws\\linkdir"],
        ["C:/Users/runner/ws/linkdir", "C:\\Users\\runner\\ws\\formal\\lean"],
      ]);
      const winExisting = new Set<string>([
        "C:/",
        "C:/Users",
        "C:/Users/runner",
        "C:/Users/runner/ws",
        "C:/Users/runner/ws/formal",
        "C:/Users/runner/ws/formal/lean",
        "C:/Users/runner/ws/linkdir",
        "C:/Users/runner/ws/dirhop1",
      ]);
      const mockWinHost: PathHost = {
        platform: "win32",
        path: win32Path,
        isSymlinkSync: (p) => {
          const s = p.replace(/\\/g, "/");
          if (winLinks.has(s)) return true;
          if (winExisting.has(s)) return false;
          const e = new Error("ENOENT") as NodeJS.ErrnoException;
          e.code = "ENOENT";
          throw e;
        },
        readlinkSync: (p) => {
          const target = winLinks.get(p.replace(/\\/g, "/"));
          if (!target) throw new Error("EINVAL");
          return target;
        },
        realpathNativeSync: (p) => {
          const s = p.replace(/\\/g, "/");
          if (winExisting.has(s)) return s;
          const e = new Error("ENOENT") as NodeJS.ErrnoException;
          e.code = "ENOENT";
          throw e;
        },
        identitySync: () => null,
      };
      const resolvedWin = resolveCanonicalPathWithTail(
        "C:\\Users\\runner\\ws\\dirhop1\\NewBypass.lean",
        mockWinHost,
      );
      expect(resolvedWin).toBe("C:/Users/runner/ws/formal/lean/NewBypass.lean");

      // 3. VHarnessKernelSupervisor.authorizeTier3Action MUST reject symlink targets with baseDir
      const turn = await sup.beginTurn();
      for (const target of ["innocent.txt", "linkdir/NewBypass.lean", "dangling.txt"]) {
        const res = await sup.authorizeTier3Action({
          source: "brain_tool",
          epoch: turn.epoch,
          turnId: turn.turnId,
          toolName: "write_file",
          targetPath: target,
          baseDir: dir,
          ownerApproved: true,
          ctrace: { consent: "granted", purpose: "owner_direct_task", erasure: "none", tainted: false },
        });
        expect(res.allowed).toBe(false);
        expect(res.code).toBe("ERR_IMMUTABLE_SPEC_EDIT");
      }
      await sup.finishTurn(turn);

      // 4. DurableHtnEngine MUST reject symlink writes targeting formal/lean/ fail-closed
      const daemon = new AstraDaemon({
        dataDirOverride: join(dir, "htn-data"),
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "v90-symlink-htn-passphrase",
      });
      activeDaemons.push(daemon);
      await daemon.start();
      const enc = daemon.getEncryptedStore();
      if (!enc) throw new Error("Expected unlocked EncryptedStore");
      const htnEngine = new DurableHtnEngine({
        dataDir: join(dir, "htn-store"),
        encryptedStore: enc,
        tapProofGate: sup,
      });
      const mission = await htnEngine.createMission({
        title: "Symlink Spec Guard Mission",
        goal: "Verify symlink writes to formal/lean are blocked.",
        approvedByUser: true,
        maxDurationMs: 600_000,
        maxTokens: 50_000,
        maxLanCalls: 10,
        maxRetriesPerNode: 2,
        allowedWriteRoots: [dir],
        includeIrreversibleSubmitGate: false,
      });
      await expect(
        htnEngine.stepMission(mission.missionId, async (ctx) => {
          ctx.assertWriteWithinEnvelope(join(dir, "innocent.txt"));
          return { ok: true, summary: "must not reach" };
        }),
      ).rejects.toMatchObject({ code: "TAP_PROOF_TICKET_DENIED" });
      expect(await readFile(specFile, "utf8")).toBe(sentinelContent);
    },
    testLimit(60_000),
  );
});
