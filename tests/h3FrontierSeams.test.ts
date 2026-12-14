import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AttentionArbiter } from "../src/core/attention.ts";
import { CascadeController } from "../src/core/cascade.ts";
import {
  ActionTrajectoryLogStore,
  CausalDryRunner,
  DeterministicCoWWorldModelAdapter,
} from "../src/core/dryRun.ts";
import {
  ExpectedFreeEnergyPolicyScorer,
  type EpistemicDecisionRecord,
} from "../src/core/epistemicPolicySeam.ts";
import { checkReply, type FinishedReply } from "../src/core/followThrough.ts";
import {
  checkMonotonicPolicyConfinement,
  validateActionGraphTaintCtl,
} from "../src/core/formalPolicySeam.ts";
import {
  createSessionStateHandle,
  LlamaRpcDistributedFabric,
  LlamaRpcTunnelManager,
  openSemanticContextDelta,
  sealSemanticContextDelta,
  type LlamaRpcSshTunnelSpec,
} from "../src/core/llamaRpcTunnel.ts";
import {
  PluginManifestSchema,
  PluginRegistry,
  signPluginManifest,
  verifyPluginSignature,
  type PluginManifest,
} from "../src/core/pluginSdk.ts";
import { GIB, MIB, ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { createHash } from "node:crypto";
import { ConfigStore } from "../src/core/config.ts";
import { createOrchestrationRpcHandlers } from "../src/daemon/handlers/orchestrationRpcHandlers.ts";

const cleanups: (() => Promise<void>)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("H3 Seam 1: PredictiveWorldModelAdapter & Secret-Scrubbed Trajectory Logging in dryRun.ts", () => {
  it("logs secret-scrubbed (preA11yDigest, actionAst, postDelta, reversible) tuples for shell & GUI dry-runs", async () => {
    const dir = await makeTempDir("astra-h3-world-");
    const targetDir = join(dir, "workspace");
    const logPath = join(dir, "trajectories.json");
    await writeFile(join(dir, "marker.txt"), "ok", "utf8");

    const { mkdir } = await import("node:fs/promises");
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(targetDir, "hello.txt"), "v1\n", "utf8");

    const adapter = new DeterministicCoWWorldModelAdapter();
    const trajectoryLog = new ActionTrajectoryLogStore({ filePath: logPath });
    const runner = new CausalDryRunner({
      home: dir,
      worldModelAdapter: adapter,
      trajectoryLog,
      runShell: async (_cmd, { cwd }) => {
        await writeFile(join(cwd, "hello.txt"), "v2\n", "utf8");
        return { exitCode: 0, output: "updated with sk-1234567890abcdefghijklmnop1234567890", timedOut: false };
      },
    });

    const shellRes = await runner.dryRunShellPipeline({
      targetDir,
      isolatedOnly: false,
      steps: [
        {
          title: "Update greeting",
          command: "echo sk-1234567890abcdefghijklmnop1234567890 > hello.txt",
        },
      ],
    });
    expect(shellRes.ok).toBe(true);
    expect(shellRes.worldModelPrediction?.adapterId).toBe("deterministic-cow-world-model");
    expect(shellRes.trajectoryRecord?.preA11yDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(shellRes.trajectoryRecord?.reversible).toBe(true);
    expect(shellRes.trajectoryRecord?.actionAst.operation).not.toContain("sk-1234567890");
    expect(shellRes.trajectoryRecord?.postDelta.summary).not.toContain("sk-1234567890");
    expect(shellRes.trajectoryRecord?.postDelta.filesModified).toBe(1);

    const guiRes = await runner.dryRunGuiSequence({
      appCommand: ["okular"],
      steps: [{ title: "Click Print", action: "click", target: "Print" }],
    });
    expect(guiRes.ok).toBe(true);
    expect(guiRes.trajectoryRecord?.actionAst.kind).toBe("gui");
    expect(adapter.recentHistory()).toHaveLength(2);

    // Durable trajectory log on disk contains zero leaked secrets
    const rawOnDisk = await readFile(logPath, "utf8");
    expect(rawOnDisk).not.toContain("sk-1234567890");
    const reloaded = new ActionTrajectoryLogStore({ filePath: logPath });
    expect((await reloaded.load()).length).toBe(2);
  });
});

describe("H3 Seam 2: Unified EpistemicDecisionRecord & Bounded EFE PolicyScorer", () => {
  it("wires EpistemicDecisionRecord + EFE across followThrough, cascade, and AttentionArbiter strictly inside hard outer bounds", async () => {
    const records: EpistemicDecisionRecord[] = [];
    const efeScorer = new ExpectedFreeEnergyPolicyScorer({ riskWeight: 1.0, epistemicWeight: 0.85 });

    // 1. followThrough.ts emits EpistemicDecisionRecord
    const turn: FinishedReply = {
      message: { text: "Did you save the note?", spoken: false, event: false },
      reply: "All done, I saved it!",
      saidBeforeLastTool: 0,
      steps: 0,
      toolsDone: 0,
      actionsRun: 0,
      refused: false,
      handsOff: false,
      hadNotes: false,
      onScreen: "",
      turnsSinceTool: 5,
      offeredFewer: false,
      has: () => true,
      offered: () => true,
      aborted: () => false,
      userWentOn: () => false,
      secondLook: async () => 0.9,
      policyScorer: efeScorer,
      onEpistemicDecision: (r) => records.push(r),
    };
    const checked = await checkReply(turn);
    expect(checked.falseClaim).toBe(true);
    expect(checked.epistemicDecision?.domain).toBe("follow_through");

    // 2. cascade.ts enforces hard VRAM guard outer bound BEFORE EFE
    const gov8 = new ResourceGovernor({
      hardwareProfile: {
        totalVramBytes: 8 * GIB,
        freeVramBytes: 6 * GIB,
        systemRamBytes: 16 * GIB,
        cpuThreads: 8,
        activeGameOrRender: false,
        platform: "linux",
        gpuVendor: "nvidia",
        gpuName: "RTX 4060",
      },
    });
    const cascade = new CascadeController({
      config: { enabled: true, confidenceThreshold: 0.75 },
      escalationTarget: { provider: "local-llama", modelId: "qwen3.5-27b" },
      resourceGovernor: gov8,
      policyScorer: efeScorer,
      onEpistemicDecision: (r) => records.push(r),
    });
    const blockedCascade = cascade.evaluate({
      text: "First analyze logs and then refactor every module",
      draftConfidence: 0.3,
      multiStepRequested: true,
      primaryProvider: "local-llama",
      primaryLocality: "local-gguf",
      targetLocality: "local-gguf",
    });
    expect(blockedCascade.escalate).toBe(false);
    expect(blockedCascade.blockedByVramGuard).toBe(true);
    expect(blockedCascade.epistemicDecision?.hardBoundActive).toBe(true);

    // 3. AttentionArbiter enforces hard Focus/Game outer bounds unconditionally; EFE operates strictly inside permitted idle window
    const arbiter = new AttentionArbiter({
      policyScorer: efeScorer,
      onEpistemicDecision: (r) => records.push(r),
    });
    const duringGame = arbiter.route(
      {
        id: "n-game",
        kind: "build",
        urgency: "timely",
        text: "Build finished",
        epistemicValue: 1.0,
        interruptionCost: 0.0,
      },
      { gameActive: true, voiceActive: false, screenLocked: false, idleSeconds: 0, phoneOnLan: false },
    );
    expect(duringGame.action).toBe("queue_digest");
    expect(duringGame.suppressedReason).toBe("attention_state");
    expect(duringGame.epistemicDecision?.hardBoundActive).toBe(true);

    // Inside permitted idle window, high interruptionCost / low epistemicValue defers via EFE
    const efeDeferred = arbiter.route(
      {
        id: "n-low-val",
        kind: "routine",
        urgency: "digestible",
        text: "Minor routine tip",
        epistemicValue: 0.05,
        interruptionCost: 0.9,
      },
      { gameActive: false, voiceActive: false, screenLocked: false, idleSeconds: 120, phoneOnLan: false },
    );
    expect(efeDeferred.action).toBe("queue_digest");
    expect(efeDeferred.suppressedReason).toBe("efe_deferred");
    expect(efeDeferred.epistemicDecision?.hardBoundActive).toBe(false);

    expect(records.map((r) => r.domain)).toEqual([
      "follow_through",
      "cascade",
      "attention_arbiter",
      "attention_arbiter",
    ]);
  });
});

describe("H3 Seam 3: Progent Monotonic Confinement, CaMeLoT Taint/CTL Validator & WASI verificationEnvelope", () => {
  it("enforces monotonic Policy IR confinement, CTL taint invariants, and additive PluginManifest.verificationEnvelope", () => {
    const parentPolicy = {
      policyId: "parent-workspace-readonly",
      allowedCapabilities: ["read_workspace", "read_active_window"],
      allowedPathPrefixes: ["/home/user/workspace"],
      allowedHosts: ["127.0.0.1"],
      allowNetworkEgress: false,
      allowDestructiveOps: false,
      maxSteps: 14,
    };

    const validChild = checkMonotonicPolicyConfinement(parentPolicy, {
      policyId: "child-subworker",
      allowedCapabilities: ["read_workspace"],
      allowedPathPrefixes: ["/home/user/workspace/src"],
      allowedHosts: ["127.0.0.1"],
      allowNetworkEgress: false,
      allowDestructiveOps: false,
      maxSteps: 8,
    });
    expect(validChild.confined).toBe(true);

    const escalatedChild = checkMonotonicPolicyConfinement(parentPolicy, {
      policyId: "rogue-child",
      allowedCapabilities: ["read_workspace", "write_workspace"],
      allowedPathPrefixes: ["/etc"],
      allowedHosts: ["evil.example"],
      allowNetworkEgress: true,
      allowDestructiveOps: true,
      maxSteps: 30,
    });
    expect(escalatedChild.confined).toBe(false);
    expect(escalatedChild.violations.length).toBeGreaterThanOrEqual(5);

    // Path traversal inside allowed prefix MUST fail closed!
    const traversalChild = checkMonotonicPolicyConfinement(parentPolicy, {
      policyId: "traversal-child",
      allowedCapabilities: ["read_workspace"],
      allowedPathPrefixes: ["/home/user/workspace/../../etc/passwd"],
      allowedHosts: ["127.0.0.1"],
    });
    expect(traversalChild.confined).toBe(false);

    // CaMeLoT static taint / CTL pre-flight verification catches private_read -> egress & taint -> unconfirmed_egress
    const ctlBad = validateActionGraphTaintCtl(
      [
        {
          id: "n1",
          tool: "read_web_page",
          capability: "read_web",
          introducesOutsideTaint: true,
        },
        {
          id: "n2",
          tool: "read_file",
          capability: "read_workspace",
          readsPrivateData: true,
        },
        {
          id: "n3",
          tool: "send_webhook",
          capability: "read_web",
          dependsOn: ["n1", "n2"],
          performsEgress: true,
          humanConfirmed: false,
        },
      ],
      {
        policyId: "egress-test",
        allowedCapabilities: ["read_web", "read_workspace"],
        allowNetworkEgress: true,
      },
    );
    expect(ctlBad.ok).toBe(false);
    expect(ctlBad.violations.some((v) => v.formula === "AG(outside_taint -> !unconfirmed_egress)")).toBe(
      true,
    );
    expect(ctlBad.violations.some((v) => v.formula === "AG(private_read -> !egress)")).toBe(true);

    // Additive WASI PluginManifest.verificationEnvelope preserves Ed25519 signing AND enforces confinement
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const manifest: PluginManifest = PluginManifestSchema.parse({
      id: "wasi-verifier-pack",
      name: "WASI Verifier Pack",
      version: "1.0.0",
      author: "Astra",
      description: "Read-only workspace plugin with formal verification envelope",
      runtime: "wasm",
      wasiTarget: "wasi-0.3",
      entry: "plugin.wasm",
      permissions: ["read_workspace"],
      sha256: "b".repeat(64),
      verificationEnvelope: {
        schemaVersion: 1,
        proofFormat: "progent-ir-v1",
        policyIr: {
          schemaVersion: 1,
          policyId: "wasi-pack-ir",
          allowedCapabilities: ["read_workspace"],
          allowedPathPrefixes: [],
          allowedHosts: [],
          allowNetworkEgress: false,
          allowDestructiveOps: false,
          maxSteps: 10,
        },
        proofCommitmentSha256: "c".repeat(64),
        verifiedCtlFormulas: ["AG(private_read -> !egress)"],
      },
    });
    const sig = signPluginManifest(manifest, privateKey);
    expect(verifyPluginSignature(manifest, sig, [publicKey])).toBe(true);

    // Envelope claiming broader capabilities than manifest permissions MUST fail schema parse!
    expect(() =>
      PluginManifestSchema.parse({
        ...manifest,
        verificationEnvelope: {
          ...manifest.verificationEnvelope,
          policyIr: {
            schemaVersion: 1,
            policyId: "escalated-ir",
            allowedCapabilities: ["read_workspace", "write_workspace"],
            allowNetworkEgress: true,
          },
        },
      }),
    ).toThrow(/exceeds declared manifest permissions/i);
  });
});

describe("H3 Seams 4 & 5: 0-VRAM SentinelPlane, DistributedInferenceFabric, SessionStateHandle & Encrypted SemanticContextDelta", () => {
  it("enforces 0-VRAM SentinelPlane, DistributedInferenceFabric kill-switch, and AES-256-GCM AAD-bound SemanticContextDelta", async () => {
    // 1. Explicit 0-VRAM SentinelPlane wired into ResourceGovernor
    const gov = new ResourceGovernor();
    const okSentinel = gov.sentinelPlane.registerWorkload({
      id: "moonshine-vad",
      label: "Moonshine CPU STT + VAD",
      backend: "cpu-onnx",
      estimatedRamBytes: 180 * MIB,
    });
    expect(okSentinel.admitted).toBe(true);
    const vramDenied = gov.sentinelPlane.registerWorkload({
      id: "rogue-gpu-sentinel",
      label: "Illegal GPU Sentinel",
      backend: "cpu-onnx",
      estimatedRamBytes: 64 * MIB,
      requestedVramBytes: 512 * MIB,
    });
    expect(vramDenied.admitted).toBe(false);
    expect(gov.getSnapshot().sentinelPlane?.vramBytesAllocated).toBe(0);
    expect(gov.getSnapshot().sentinelPlane?.activeWorkloads).toHaveLength(1);

    // 2. DistributedInferenceFabric trait backed by LlamaRpcTunnelManager
    const manager = new LlamaRpcTunnelManager();
    const sshTunnel: LlamaRpcSshTunnelSpec = {
      id: "lan-rtx-node",
      mode: "ssh",
      fullMirrorTrusted: true,
      remoteHost: "192.168.1.50",
      localEndpoint: "127.0.0.1:50052",
      remoteLoopbackTarget: "127.0.0.1:50052",
      strictHostKeyChecking: true,
    };
    const fabric = new LlamaRpcDistributedFabric({
      backend: "llama-rpc",
      manager,
      tunnels: [sshTunnel],
      llamaCppBuild: "b13000",
      vramByTunnelId: new Map([["lan-rtx-node", 24 * GIB]]),
    });
    expect(fabric.status().totalAvailableVramBytes).toBe(24 * GIB);
    const cliOk = fabric.resolveCliArgs({ handsOff: false });
    expect(cliOk.ok).toBe(true);
    expect(cliOk.args).toEqual(["--rpc", "127.0.0.1:50052"]);
    expect(fabric.resolveCliArgs({ handsOff: true }).ok).toBe(false);
    await fabric.killAll("privacy-boundary");
    expect(fabric.status().lockedOrRevoked).toBe(true);
    expect(fabric.resolveCliArgs({ handsOff: false }).ok).toBe(false);

    // 3. SessionStateHandle & AES-256-GCM encrypted SemanticContextDelta handoff
    const handle = createSessionStateHandle({
      sessionId: "sess-desktop-1",
      deviceId: "desktop-rtx",
      modelId: "qwen3.5-9b",
      stateKind: "deltanet_checkpoint",
      stateFingerprintSource: "turn-42-kv-hash",
      tokenCount: 8_192,
      containsTaintedContext: true,
    });
    expect(handle.stateDigestSha256).toMatch(/^[0-9a-f]{64}$/);

    const key = randomBytes(32);
    const sealed = sealSemanticContextDelta(
      {
        sourceSessionId: handle.sessionId,
        sourceDeviceId: handle.deviceId,
        targetDeviceId: "phone-pixel",
        baseStateDigestSha256: handle.stateDigestSha256,
        summaryBullets: [
          "Debugging PR build with key sk-1234567890abcdefghijklmnop1234567890",
        ],
        activeIntentIds: ["intent-build-check"],
        tainted: handle.containsTaintedContext,
      },
      key,
    );
    expect(sealed.ciphertextBase64).not.toContain("sk-1234567890");

    const opened = openSemanticContextDelta(sealed, key, {
      expectedTargetDeviceId: "phone-pixel",
    });
    expect(opened.tainted).toBe(true);
    expect(opened.summaryBullets[0]).not.toContain("sk-1234567890");

    // Wrong target device, wrong key, or tampered AAD MUST fail closed!
    expect(() =>
      openSemanticContextDelta(sealed, key, { expectedTargetDeviceId: "attacker-device" }),
    ).toThrow(/mismatch/i);
    expect(() => openSemanticContextDelta(sealed, randomBytes(32))).toThrow();
    expect(() =>
      openSemanticContextDelta({ ...sealed, sourceDeviceId: "spoofed-device" }, key),
    ).toThrow(/AAD/i);
  });

  it("activates all 5 H3 seams by default at runtime (CausalDryRunner defaults, epistemic ring buffers, PluginRegistry envelope gate, SentinelPlane defaults, contextDelta RPCs)", async () => {
    const dir = await makeTempDir("astra-h3-runtime-live-");
    const targetDir = join(dir, "workspace");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(targetDir, "a.txt"), "hello\n", "utf8");

    // Seam 1: default `new CausalDryRunner()` (no worldModelAdapter passed) populates worldModelPrediction & trajectoryRecord!
    const defaultRunner = new CausalDryRunner({
      home: dir,
      runShell: async () => ({ exitCode: 0, output: "ok", timedOut: false }),
    });
    const simRes = await defaultRunner.dryRunShellPipeline({
      targetDir,
      isolatedOnly: false,
      steps: [{ title: "Echo test", command: "echo ok" }],
    });
    expect(simRes.worldModelPrediction?.adapterId).toBe("deterministic-cow-world-model");
    expect(simRes.trajectoryRecord?.preA11yDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(defaultRunner.getRecentTrajectories()).toHaveLength(1);

    // Seam 2: CascadeController & AttentionArbiter record live epistemic decisions in ring buffers
    const cascade = new CascadeController({ config: { enabled: false } });
    cascade.evaluate({ text: "hello", draftConfidence: 0.95 });
    expect(cascade.getRecentEpistemicDecisions()).toHaveLength(1);
    const arbiter = new AttentionArbiter();
    arbiter.route(
      { id: "n1", kind: "build", urgency: "timely", text: "Done" },
      { gameActive: true, voiceActive: false, screenLocked: false, idleSeconds: 0, phoneOnLan: false },
    );
    expect(arbiter.getRecentEpistemicDecisions()).toHaveLength(1);

    // Seam 3: PluginRegistry.authorizeToolCall enforces Progent verificationEnvelope at runtime
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const entryBytes = Buffer.from("export default {};", "utf8");
    const manifest: PluginManifest = PluginManifestSchema.parse({
      id: "formal-confined-plugin",
      name: "Formal Confined Plugin",
      version: "1.0.0",
      author: "Astra",
      description: "Plugin with formal envelope restricting runtime scope",
      entry: "index.js",
      permissions: ["read_workspace", "read_web"],
      sha256: createHash("sha256").update(entryBytes).digest("hex"),
      verificationEnvelope: {
        schemaVersion: 1,
        proofFormat: "progent-ir-v1",
        policyIr: {
          schemaVersion: 1,
          policyId: "formal-confined-ir",
          allowedCapabilities: ["read_workspace"],
          allowedPathPrefixes: [],
          allowedHosts: [],
          allowNetworkEgress: false,
          allowDestructiveOps: false,
          maxSteps: 8,
        },
        proofCommitmentSha256: "d".repeat(64),
        verifiedCtlFormulas: ["AG(outside_taint -> !unconfirmed_egress)"],
      },
    });
    const registry = new PluginRegistry({ enabled: true, trustedPublicKeysPem: [publicKey] });
    const regRes = await registry.register({
      manifest,
      signature: signPluginManifest(manifest, privateKey),
      entryBytes,
      approvedByUser: true,
    });
    expect(regRes.ok).toBe(true);
    const blockedByEnvelope = await registry.authorizeToolCall(
      manifest.id,
      "read_web",
      "read_web_page",
      { url: "https://example.com" },
      { workspace: targetDir, home: dir },
    );
    expect(blockedByEnvelope.allowed).toBe(false);
    expect(blockedByEnvelope.reason).toMatch(/verificationEnvelope does not grant capability/i);

    // Seam 4: ResourceGovernor.admitDefaultSentinels() admits 3 zero-VRAM CPU sentinels
    const gov = new ResourceGovernor();
    const snap = gov.admitDefaultSentinels();
    expect(snap.vramBytesAllocated).toBe(0);
    expect(snap.activeWorkloads.length).toBeGreaterThanOrEqual(3);
    expect(snap.activeWorkloads.some((w) => w.id === "care-cpu-span-verifier")).toBe(true);

    // Seam 5: orchestration.contextDelta.{seal,open} RPCs round-trip encrypted AAD-bound context deltas
    // and fail closed on vault lock, Hands-Off, uninitialized MissionControl, or non-object sealed payloads
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();
    let safetyState = { locked: false, handsOff: false };
    let missionsAvailable = true;
    const rpcHandlers = createOrchestrationRpcHandlers(
      {
        config: cfg,
        dataPath: dir,
        getWorkspaceDir: () => targetDir,
        getHomeDir: () => dir,
        getMissions: () =>
          missionsAvailable
            ? { getEffectiveSafetyState: () => safetyState }
            : null,
      } as unknown as Parameters<typeof createOrchestrationRpcHandlers>[0],
      () => undefined,
    );
    const keyBase64 = randomBytes(32).toString("base64");
    const fakeRpcCtx = {
      principal: "test",
      clientId: "test",
      signal: new AbortController().signal,
    } as unknown as Parameters<NonNullable<typeof rpcHandlers[string]>>[1];
    const sealHandler = rpcHandlers["orchestration.contextDelta.seal"];
    const openHandler = rpcHandlers["orchestration.contextDelta.open"];
    if (!sealHandler || !openHandler) throw new Error("Expected contextDelta RPC handlers");
    const sealedRpc = (await sealHandler(
      {
        keyBase64,
        sourceDeviceId: "desktop-rtx",
        targetDeviceId: "phone-pixel",
        summaryBullets: ["Checked build with sk-1234567890abcdefghijklmnop1234567890"],
        tainted: true,
      },
      fakeRpcCtx,
    )) as { ok: boolean; sealed: unknown };
    expect(sealedRpc.ok).toBe(true);
    const openedRpc = (await openHandler(
      {
        keyBase64,
        sealed: sealedRpc.sealed,
        expectedTargetDeviceId: "phone-pixel",
      },
      fakeRpcCtx,
    )) as { ok: boolean; payload: { summaryBullets: string[]; tainted: boolean } };
    expect(openedRpc.ok).toBe(true);
    expect(openedRpc.payload.tainted).toBe(true);
    expect(openedRpc.payload.summaryBullets[0]).not.toContain("sk-1234567890");

    // Non-plain-object sealed payloads must fail closed before decryption
    expect(() => openHandler({ keyBase64, sealed: null }, fakeRpcCtx)).toThrow(/plain object/i);
    expect(() => openHandler({ keyBase64, sealed: [] }, fakeRpcCtx)).toThrow(/plain object/i);
    expect(() => openHandler({ keyBase64, sealed: "raw" }, fakeRpcCtx)).toThrow(/plain object/i);

    // Invalid key length must fail closed
    expect(() =>
      sealHandler(
        { keyBase64: randomBytes(16).toString("base64"), targetDeviceId: "phone-pixel" },
        fakeRpcCtx,
      ),
    ).toThrow(/32-byte/i);
    expect(() =>
      openHandler(
        { keyBase64: randomBytes(16).toString("base64"), sealed: sealedRpc.sealed },
        fakeRpcCtx,
      ),
    ).toThrow(/32-byte/i);

    // Vault locked: both seal and open MUST fail closed
    safetyState = { locked: true, handsOff: false };
    expect(() =>
      sealHandler({ keyBase64, targetDeviceId: "phone-pixel" }, fakeRpcCtx),
    ).toThrow(/vault is locked/i);
    expect(() =>
      openHandler({ keyBase64, sealed: sealedRpc.sealed }, fakeRpcCtx),
    ).toThrow(/vault is locked/i);

    // MissionControl Hands-Off: both seal and open MUST fail closed
    safetyState = { locked: false, handsOff: true };
    expect(() =>
      sealHandler({ keyBase64, targetDeviceId: "phone-pixel" }, fakeRpcCtx),
    ).toThrow(/Hands off/i);
    expect(() =>
      openHandler({ keyBase64, sealed: sealedRpc.sealed }, fakeRpcCtx),
    ).toThrow(/Hands off/i);

    // Uninitialized MissionControl: both seal and open MUST fail closed
    safetyState = { locked: false, handsOff: false };
    missionsAvailable = false;
    expect(() =>
      sealHandler({ keyBase64, targetDeviceId: "phone-pixel" }, fakeRpcCtx),
    ).toThrow(/MissionControl is not initialized/i);
    expect(() =>
      openHandler({ keyBase64, sealed: sealedRpc.sealed }, fakeRpcCtx),
    ).toThrow(/MissionControl is not initialized/i);
  });
});
