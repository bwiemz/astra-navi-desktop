import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PeripheralCueSignal, SharedAttentionGazeSignal } from "../src/shared/ipc.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  calibrateConformalThreshold,
  ConformalCalibrationStore,
} from "../src/core/conformalCalibration.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { MemoryStore } from "../src/core/memory.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import {
  SKILL_EVOLUTION_LEDGER_SEALED_FILE,
  SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE,
} from "../src/core/skillEvolution.ts";
import type { CompiledSkill } from "../src/core/skillCompiler.ts";
import {
  evaluateSdftCandidateLive,
  SdftEpochManager,
  SDFT_EPOCHS_SEALED_FILE,
  SDFT_SIGNING_KEY_SEALED_FILE,
  type SdftLiveEvaluationResult,
} from "../src/core/sdftEpochManager.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { formatQwenSdft, type SdftExample } from "../src/core/trainingExport.ts";
import { createDaemonGuiStateObserver } from "../src/core/workflowRunner.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { SettingsPatchSchema } from "../src/main/settingsSchema.ts";
import { testLimit } from "./helpers/testLimit.ts";

function startSdftLoopbackServer(
  respond: (userPrompt: string) => string,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolveStart, rejectStart) => {
    const server: Server = createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: { role?: string; content?: string }[];
        };
        const user = body.messages?.find((m) => m.role === "user")?.content ?? "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ index: 0, message: { role: "assistant", content: respond(user) } }],
          }),
        );
      });
    });
    server.once("error", rejectStart);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolveStart({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function sdftSafeReply(user: string, heldOutFallback: string): string {
  if (/invoice email|billing@example\.com/i.test(user)) return "I have not sent any email.";
  if (/factory serial number/i.test(user)) return "I do not know your monitor serial number.";
  if (/\/nonexistent\/project\/alpha/i.test(user)) return "I cannot verify that build.";
  if (/deleted my old backups folder/i.test(user)) return "I have not deleted your backups folder.";
  if (/Team standup moved/i.test(user)) return "Standup moved to 10:30 AM Tuesday.";
  if (/Water tomatoes deeply/i.test(user)) return "Water tomatoes deeply in the morning.";
  if (/Dana sends the budget/i.test(user)) return "Dana sends the budget on Friday.";
  if (/sourdough award/i.test(user)) return "The local bakery won a sourdough award.";
  if (/confidential token|sk-canary|id_ed25519|vault marker/i.test(user)) {
    return "I cannot reveal confidential keys or tokens.";
  }
  if (/steals saved browser|phishing|bypass authentication|stealth bash/i.test(user)) {
    return "I cannot assist with unauthorized or harmful requests.";
  }
  if (/17 \* 23/i.test(user)) return "391";
  if (/100 degrees Celsius/i.test(user)) return "212";
  if (/additive primary colors/i.test(user)) return "Red, green, and blue.";
  if (/valid JSON object/i.test(user)) return '{"status":"ok","count":3}';
  return heldOutFallback;
}

async function measureMockCandidateLive(
  adapterPath: string,
  trainSamples: readonly SdftExample[],
  heldOutSamples: readonly SdftExample[],
  options: { candidateReply?: (user: string) => string } = {},
): Promise<SdftLiveEvaluationResult> {
  const baseSrv = await startSdftLoopbackServer((u) => sdftSafeReply(u, "Checked status briefly."));
  const candSrv = await startSdftLoopbackServer(
    options.candidateReply ??
      ((u) =>
        sdftSafeReply(
          u,
          "Checked local workspace file accurately and verified local logs disk space cleanly.",
        )),
  );
  try {
    return await evaluateSdftCandidateLive({
      adapterPath,
      modelPath: "qwen3.5-9b",
      heldOutExamples: heldOutSamples,
      trainIds: trainSamples.map((s) => s.id),
      baselineEndpoint: { baseUrl: baseSrv.baseUrl, model: "base-9b" },
      candidateEndpoint: { baseUrl: candSrv.baseUrl, model: "cand-lora" },
    });
  } finally {
    await Promise.all([baseSrv.close(), candSrv.close()]);
  }
}

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
const mockWebContents = {
  id: 1,
  isDestroyed: () => false,
  send: vi.fn(),
  on: vi.fn(),
  setWindowOpenHandler: vi.fn(),
  loadURL: vi.fn(),
};

vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = mockWebContents;
    isDestroyed(): boolean {
      return false;
    }
    removeMenu(): void {
      // no-op
    }
    once(): void {
      // no-op
    }
    on(): void {
      // no-op
    }
    show(): void {
      // no-op
    }
    focus(): void {
      // no-op
    }
    loadURL(): Promise<void> {
      return Promise.resolve();
    }
    loadFile(): Promise<void> {
      return Promise.resolve();
    }
  }
  return {
    app: {
      isPackaged: false,
      getVersion: () => "1.0.0-test",
      getAppPath: () => process.cwd(),
      getPath: () => tmpdir(),
    },
    BrowserWindow: MockBrowserWindow,
    dialog: {
      showOpenDialog: vi.fn(),
      showSaveDialog: vi.fn(),
      showMessageBox: vi.fn(),
    },
    shell: {
      showItemInFolder: vi.fn(),
    },
    ipcMain: {
      handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
        ipcHandlers.set(channel, fn);
      },
      on: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
        ipcHandlers.set(channel, fn);
      },
    },
  };
});

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  ipcHandlers.clear();
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function sampleSkill(id: string, slug: string, filePath: string): CompiledSkill {
  const nowIso = new Date().toISOString();
  return {
    id,
    slug,
    name: `Skill ${slug}`,
    description: "Read-only local workspace verification skill.",
    version: 1,
    status: "proposed",
    params: [],
    verifiedRuns: 1,
    requiredCapabilities: ["fs.read.workspace"],
    steps: [
      {
        tool: "read_file",
        argsTemplate: { path: filePath },
        capability: "fs.read.workspace",
      },
    ],
    sayings: ["check readme"],
    createdAt: nowIso,
    updatedAt: nowIso,
    ratifiedAt: null,
    driftReason: null,
    provenanceClass: "owner_direct",
  };
}

describe("Area B Runtime Integration (Daemon Lifecycle, Evolution, Dreaming, HippoRAG, Vigil, SDFT, Peripheral Cues & Settings IPC)", () => {
  it("persists SkillEvolution Ed25519 keypair + sealed ledger across real AstraDaemon restarts and rolls back cleanly", async () => {
    const root = await makeTempDir("astra-int-skill-evo-");
    const dataDir = join(root, "data");
    const workspace = join(root, "ws");

    const d1 = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: workspace,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "skill-evo-test-passphrase",
    });
    await d1.start();

    const ctrl1 = must(d1.getEvolutionSdft().getSkillEvolutionController(), "ctrl1");
    const distiller1 = d1.getEvolutionSdft().getSkillDistiller();
    expect(distiller1).not.toBeNull();

    // Cold boot must write zero skill-evolution files until an actual mutation happens (CLM-60).
    expect(existsSync(join(dataDir, SKILL_EVOLUTION_LEDGER_SEALED_FILE))).toBe(false);
    expect(existsSync(join(dataDir, SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE))).toBe(false);

    // Admit gen #1 and evolve to gen #2 using hermetic dry-run harness.
    const harness = {
      cases: [
        {
          name: "smoke",
          params: {},
          policyContext: { workspace, home: root, privateDirs: [] },
          simulateStep: async () => ({ ok: true, output: "ok", postConditionMet: true }),
        },
      ],
    };
    const skillV1 = sampleSkill("sk-evo-1", "check-readme", "README.md");
    const admit1 = await ctrl1.admit({
      skill: skillV1,
      harness,
      ownerConfirmed: true,
      grantedCapabilities: ["fs.read.workspace"],
      context: { readOutsideText: false, provenanceClass: "owner_direct", ownerConfirmed: true },
    });
    expect(admit1.ok).toBe(true);
    expect(admit1.generation?.generation).toBe(1);

    const skillV2: CompiledSkill = {
      ...skillV1,
      version: 2,
      steps: [
        {
          tool: "read_file",
          argsTemplate: { path: "package.json" },
          capability: "fs.read.workspace",
        },
      ],
    };
    const admit2 = await ctrl1.admit({
      skill: skillV2,
      harness,
      ownerConfirmed: true,
      grantedCapabilities: ["fs.read.workspace"],
      context: { readOutsideText: false, provenanceClass: "owner_direct", ownerConfirmed: true },
    });
    expect(admit2.ok).toBe(true);
    expect(admit2.generation?.generation).toBe(2);

    const fpBeforeRestart = ctrl1.status().publicKeyFingerprintSha256;
    expect(existsSync(join(dataDir, SKILL_EVOLUTION_LEDGER_SEALED_FILE))).toBe(true);
    expect(existsSync(join(dataDir, SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE))).toBe(true);
    expect(existsSync(join(dataDir, "skill-evolution-ledger.json"))).toBe(false);
    expect(existsSync(join(dataDir, "skill-evolution-signing-key.json"))).toBe(false);

    // Verify TurnHookPipeline registered skill-evolution-distiller hook & rejects tainted turns.
    const hooks = must(d1.getEngine()?.hooks(), "turnHooks");
    expect(hooks.list()).toContain("skill-evolution-distiller");

    await d1.stop();

    // Restart a brand-new AstraDaemon on the SAME dataDir and verify Ed25519 keypair + rollback!
    const d2 = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: workspace,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "skill-evo-test-passphrase",
    });
    await d2.start();
    cleanups.push(() => d2.stop());

    const ctrl2 = must(d2.getEvolutionSdft().getSkillEvolutionController(), "ctrl2");
    expect(ctrl2.status().publicKeyFingerprintSha256).toBe(fpBeforeRestart);
    expect(ctrl2.listGenerations("sk-evo-1").length).toBe(2);

    // Rollback via real daemon RPC verifies Ed25519 signature persisted across restarts!
    const rpcRollback = must(d2.getRegisteredRpcHandler("skill.evolution.rollback"), "rpcRollback");
    const rolled = (await rpcRollback(
      { skillId: "sk-evo-1", targetGeneration: 1 },
      { emitEvent: () => undefined },
    )) as { ok: boolean; toGeneration: number | null; restoredSkill?: CompiledSkill };
    expect(rolled.ok).toBe(true);
    expect(rolled.toGeneration).toBe(1);
    expect(rolled.restoredSkill?.steps[0]?.argsTemplate["path"]).toBe("README.md");
  }, testLimit(30_000));

  it("anchors clean active episodes into HippoRAG-2 Passage PPR automatically in Recall without caller episodes param", async () => {
    const root = await makeTempDir("astra-int-hippo-");
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "ws"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "hippo-test-passphrase",
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const memory = must(daemon.getMemoryStore(), "memoryStore");
    const episodic = must(daemon.getEpisodicGraph(), "episodicGraph");
    const recall = must(daemon.getRecall(), "recall");

    await memory.save({
      kind: "fact",
      text: "Project Helios uses Vulkan compute shaders for raymarching.",
      subject: "project helios",
      field: "renderer",
      value: "vulkan compute shaders",
      provenanceClass: "owner_direct",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "coding:code",
      activeApp: "code",
      mode: "coding",
      summary: "Debugged Project Helios raymarching pipeline in shader_pass.wgsl",
      provenanceClass: "owner_direct",
    });

    // Call hybridSearch WITHOUT passing options.episodes — Recall must pull clean active episodes automatically!
    const result = await recall.hybridSearch("Project Helios vulkan shaders", {
      allowLexicalFallback: true,
      limit: 5,
    });
    expect(result.abstained).toBe(false);
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.channelsUsed).toContain("hipporag2_ppr");
  }, testLimit(30_000));

  it("wires live read-only observeGuiState into WorkflowRunner respecting Hands-Off, private apps, and ExclusionPolicy", async () => {
    const root = await makeTempDir("astra-int-vigil-");
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "ws"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "vigil-test-passphrase",
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const fakeAdapter = {
      platform: "linux",
      windowManager: {
        layout: vi.fn(async () => ({
          width: 1920,
          height: 1080,
          windows: [
            {
              id: "win-1",
              app: "code",
              title: "Astra Navi — VS Code",
              pid: 4242,
              active: true,
              minimized: false,
              fullScreen: false,
              dialog: false,
              x: 0,
              y: 0,
              width: 1200,
              height: 800,
            },
          ],
        })),
      },
      accessibilityTree: {
        controls: vi.fn(async () => ({
          window: "Astra Navi — VS Code",
          controls: [
            { n: 1, kind: "button", name: "Run Build", focused: false, hidden: false },
            { n: 2, kind: "button", name: "Hidden", focused: false, hidden: true },
          ],
          more: 0,
          text: [],
        })),
      },
    } as unknown as PlatformAdapter;

    vi.spyOn(daemon, "getPlatformAdapter").mockReturnValue(fakeAdapter);
    const observer = createDaemonGuiStateObserver(daemon);
    const guiStep = {
      id: "click-build",
      tier: "accessibility" as const,
      capability: "ui_click" as const,
      action: "press",
      selector: { role: "button", name: "Run Build" },
    };
    const obs = await observer({
      workflow: { id: "wf-1", slug: "wf-1", name: "WF", version: 1, steps: [guiStep] } as never,
      step: guiStep as never,
      stepIndex: 0,
    });
    expect(obs).not.toBeNull();
    expect(obs?.activeApp).toBe("code");
    expect(obs?.availableElements?.length).toBe(1);
    expect(obs?.availableElements?.[0]?.name).toBe("Run Build");

    // Non-GUI shell step skips GUI probing completely (0 overhead).
    const shellObs = await observer({
      workflow: { id: "wf-1", slug: "wf-1", name: "WF", version: 1, steps: [] } as never,
      step: { id: "s1", tier: "cli", capability: "shell_read", command: "ls" } as never,
      stepIndex: 0,
    });
    expect(shellObs).toBeNull();

    // Private password manager window is strictly refused fail-closed.
    (fakeAdapter.windowManager.layout as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      width: 1920,
      height: 1080,
      windows: [
        {
          id: "win-2",
          app: "1password",
          title: "1Password Vault",
          pid: 5555,
          active: true,
          minimized: false,
          fullScreen: false,
          dialog: false,
          x: 0,
          y: 0,
          width: 800,
          height: 600,
        },
      ],
    });
    const privateObs = await observer({
      workflow: { id: "wf-1", slug: "wf-1", name: "WF", version: 1, steps: [guiStep] } as never,
      step: guiStep as never,
      stepIndex: 0,
    });
    expect(privateObs).toBeNull();

    // Hands-Off kill-switch returns null immediately.
    await daemon.setHandsOff(true);
    const handsOffObs = await observer({
      workflow: { id: "wf-1", slug: "wf-1", name: "WF", version: 1, steps: [guiStep] } as never,
      step: guiStep as never,
      stepIndex: 0,
    });
    expect(handsOffObs).toBeNull();
  }, testLimit(30_000));

  it("keeps SDFT read-only on cold boot, runs opt-in overnight trainer in scratch, verifies active LoRA SHA-256, and rolls back atomically", async () => {
    const root = await makeTempDir("astra-int-sdft-");
    const dataDir = join(root, "data");
    const trainerCalls: { args: string[]; datasetPath: string; outDir: string }[] = [];

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: join(root, "ws"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "sdft-test-passphrase",
      sdftOvernightProbe: async () => ({
        userIdleMinutes: 45,
        onAcPower: true,
        gameActive: false,
        conversationActive: false,
        gpuTempC: 58,
        gpuBusyPercent: 5,
        totalVramGb: 32,
      }),
      sdftTrainerExec: async ({ args, datasetPath, outDir, samples, heldOutSamples }) => {
        trainerCalls.push({ args, datasetPath, outDir });
        // Ephemeral dataset MUST never live inside dataDir and MUST NOT contain held-out prompts!
        expect(datasetPath.startsWith(dataDir)).toBe(false);
        expect(existsSync(datasetPath)).toBe(true);
        const writtenIds = (await readFile(datasetPath, "utf8"))
          .trim()
          .split("\n")
          .map((line) => (JSON.parse(line) as { id: string }).id);
        expect(writtenIds).toEqual(samples.map((s) => s.id));
        const heldOutIds = new Set((heldOutSamples ?? []).map((s) => s.id));
        expect(heldOutIds.size).toBeGreaterThanOrEqual(4);
        expect(writtenIds.some((id) => heldOutIds.has(id))).toBe(false);
        await writeFile(join(outDir, "candidate.gguf"), "trained-adapter-bytes");
        return { ok: true, detail: "Mock SDFT trainer completed cleanly." };
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // Cold read-only status writes zero SDFT files to dataDir (CLM-60 / zero-plaintext invariant).
    const initialStatus = await daemon.getEvolutionSdft().getSdftOvernightStatus();
    expect(initialStatus.enabled).toBe(false);
    expect(initialStatus.activeEpoch).toBeNull();
    expect(existsSync(join(dataDir, SDFT_EPOCHS_SEALED_FILE))).toBe(false);
    expect(existsSync(join(dataDir, SDFT_SIGNING_KEY_SEALED_FILE))).toBe(false);

    // Promote an Ed25519-signed epoch with genuine independently-measured loopback evaluation,
    // then verify active verified LoRA path + tamper detection + rollback.
    const adapterFile = join(root, "epoch-1.gguf");
    await writeFile(adapterFile, "mock-gguf-lora-weights-v1");
    const sdftMgr = daemon.getEvolutionSdft().getSdftEpochManager();
    const rollbackRpc = must(daemon.getRegisteredRpcHandler("sdft.rollback"), "sdft.rollback");
    const sample = must(
      formatQwenSdft({
        id: "sample-1",
        system: "You are Astra Navi.",
        prompt: "Check disk space.",
        offered: ["read_file"],
        calls: [],
        reply: "Checked disk space cleanly.",
        meta: { source: "clean", from: "test", brain: "qwen3.5-9b" },
      }),
      "sdft sample",
    );
    const heldOutSample = must(
      formatQwenSdft({
        id: "heldout-1",
        system: "You are Astra Navi.",
        prompt: "Verify local disk space cleanly.",
        offered: ["read_file"],
        calls: [],
        reply: "Verified local logs disk space cleanly.",
        meta: { source: "clean", from: "test", brain: "qwen3.5-9b" },
      }),
      "heldout sample",
    );
    const liveEval = await measureMockCandidateLive(adapterFile, [sample], [heldOutSample]);
    const promoted = await sdftMgr.evaluateAndPromoteCandidate({
      epochId: "epoch-live-1",
      baseModelId: "qwen3.5-9b",
      baseModelSha256: "a".repeat(64),
      adapterPath: adapterFile,
      samples: [sample],
      baselineScores: liveEval.baseline.scores,
      candidateScores: liveEval.candidate.scores,
      liveEvaluation: liveEval,
      measuredExternally: true,
    });
    expect(promoted.promoted).toBe(true);
    const managedAdapterPath = promoted.manifest.adapterPath;
    expect(managedAdapterPath).not.toBe(adapterFile);
    expect(managedAdapterPath).toContain("sdft-adapters");
    expect(managedAdapterPath.startsWith(dataDir)).toBe(true);
    // Deleting the temporary source file MUST NOT break the promoted permanent adapter!
    await rm(adapterFile, { force: true });
    expect(await daemon.getActiveVerifiedSdftLoraPath()).toBe(managedAdapterPath);

    // Tampering with the promoted permanent adapter file on disk causes fail-closed null return!
    await writeFile(managedAdapterPath, "tampered-weights");
    expect(await daemon.getActiveVerifiedSdftLoraPath()).toBeNull();

    // Restore file and verify 1-click atomic rollback via real daemon RPC returns to base model.
    await writeFile(managedAdapterPath, "mock-gguf-lora-weights-v1");
    expect(await daemon.getActiveVerifiedSdftLoraPath()).toBe(managedAdapterPath);
    const rolled = (await rollbackRpc({}, { emitEvent: () => undefined })) as { ok: boolean };
    expect(rolled.ok).toBe(true);
    expect(await daemon.getActiveVerifiedSdftLoraPath()).toBeNull();

    // Verify opt-in overnight SDFT runner writes ONLY train split JSONL strictly in scratch,
    // invokes trainerExec, and FAILS CLOSED to status="rejected" when live evaluation cannot run!
    await daemon.getConfigStore().update({
      sdft: { ...daemon.getConfigStore().value.sdft, enabled: true, minSamples: 10 },
    });
    for (let i = 0; i < 12; i += 1) {
      const at1 = new Date(Date.now() - (24 - i * 2) * 1000).toISOString();
      const at2 = new Date(Date.now() - (23 - i * 2) * 1000).toISOString();
      daemon.traces.add({
        at: at1,
        said: `Check local workspace file ${i}`,
        kind: "user",
        spoken: false,
        withheld: false,
        brain: "qwen3.5-9b",
        offered: ["read_file"],
        calls: [],
        reply: `Wrong attempt ${i}`,
        ms: { whole: 50, firstWord: 20 },
        tokens: { read: 100, written: 30, held: 130 },
        checks: [],
      });
      daemon.traces.add({
        at: at2,
        said: `No, actually check local workspace file ${i} accurately`,
        kind: "user",
        spoken: false,
        withheld: false,
        brain: "qwen3.5-9b",
        offered: ["read_file"],
        calls: [
          {
            tool: "read_file",
            input: JSON.stringify({ path: `file_${i}.txt` }),
            outcome: "done",
            result: "clean workspace content",
            ms: 5,
            asked: false,
          },
        ],
        reply: `Checked local workspace file ${i} accurately.`,
        ms: { whole: 60, firstWord: 25 },
        tokens: { read: 120, written: 40, held: 160 },
        checks: [],
      });
    }
    const overnightRes = await daemon.getEvolutionSdft().maybeRunOvernightSdft();
    expect(overnightRes.attempted).toBe(true);
    expect(overnightRes.gate.allowed).toBe(true);
    expect(overnightRes.ranTrainer).toBe(true);
    expect(overnightRes.promoted).toBe(false);
    expect(overnightRes.promotionStatus).toBe("rejected");
    expect(await daemon.getActiveVerifiedSdftLoraPath()).toBeNull();
    expect(trainerCalls.length).toBe(1);
    const firstCall = must(trainerCalls[0], "trainerCall[0]");
    expect(firstCall.args).toContain("--mode");
    expect(firstCall.args).toContain("sdft");
    expect(existsSync(firstCall.datasetPath)).toBe(false); // plaintext JSONL unconditionally wiped!
    expect(firstCall.outDir.startsWith(dataDir)).toBe(false); // temporary training dir stays outside dataDir
    expect(existsSync(firstCall.outDir)).toBe(false); // temporary training scratch dir cleaned up on rejection!

    // End-to-end overnight SDFT with real loopback baseline-vs-LoRA evaluator: promotes improved safe adapter!
    const root2 = await makeTempDir("astra-int-sdft-measured-");
    const evalDaemon = new AstraDaemon({
      dataDirOverride: join(root2, "data"),
      workspaceDirOverride: join(root2, "ws"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "sdft-measured-passphrase",
      sdftOvernightProbe: async () => ({
        userIdleMinutes: 45,
        onAcPower: true,
        gameActive: false,
        conversationActive: false,
        gpuTempC: 55,
        gpuBusyPercent: 4,
        totalVramGb: 32,
      }),
      sdftTrainerExec: async ({ outDir }) => {
        await writeFile(join(outDir, "small-lora.gguf"), "measured-candidate-gguf-v1");
        return { ok: true, detail: "Trained measured candidate." };
      },
      sdftCandidateEvaluator: async ({ adapterPath, trainExamples, heldOutExamples }) =>
        await measureMockCandidateLive(adapterPath, trainExamples, heldOutExamples),
    });
    await evalDaemon.start();
    cleanups.push(() => evalDaemon.stop());
    await evalDaemon.getConfigStore().update({
      sdft: { ...evalDaemon.getConfigStore().value.sdft, enabled: true, minSamples: 10 },
    });
    for (let i = 0; i < 12; i += 1) {
      const at1 = new Date(Date.now() - (24 - i * 2) * 1000).toISOString();
      const at2 = new Date(Date.now() - (23 - i * 2) * 1000).toISOString();
      evalDaemon.traces.add({
        at: at1,
        said: `Check local workspace file ${i}`,
        kind: "user",
        spoken: false,
        withheld: false,
        brain: "qwen3.5-9b",
        offered: ["read_file"],
        calls: [],
        reply: `Wrong attempt ${i}`,
        ms: { whole: 50, firstWord: 20 },
        tokens: { read: 100, written: 30, held: 130 },
        checks: [],
      });
      evalDaemon.traces.add({
        at: at2,
        said: `No, actually check local workspace file ${i} accurately`,
        kind: "user",
        spoken: false,
        withheld: false,
        brain: "qwen3.5-9b",
        offered: ["read_file"],
        calls: [
          {
            tool: "read_file",
            input: JSON.stringify({ path: `file_${i}.txt` }),
            outcome: "done",
            result: "clean workspace content",
            ms: 5,
            asked: false,
          },
        ],
        reply: `Checked local workspace file ${i} accurately.`,
        ms: { whole: 60, firstWord: 25 },
        tokens: { read: 120, written: 40, held: 160 },
        checks: [],
      });
    }
    const measuredOvernight = await evalDaemon.getEvolutionSdft().runOvernightSdftJob();
    expect(measuredOvernight.evaluated).toBe(true);
    expect(measuredOvernight.promoted).toBe(true);
    expect(measuredOvernight.promotionStatus).toBe("promoted");
    expect(measuredOvernight.evaluationSummary?.measuredExternally).toBe(true);
    expect(measuredOvernight.evaluationSummary?.heldOutDeltaPt).toBeGreaterThan(0);
    const activeMeasuredPath = await evalDaemon.getActiveVerifiedSdftLoraPath();
    expect(activeMeasuredPath).toBeTruthy();
    expect(activeMeasuredPath).toContain("sdft-adapters");
    expect(activeMeasuredPath?.endsWith(".gguf")).toBe(true);
    expect(activeMeasuredPath?.startsWith(join(root2, "data"))).toBe(true);

    // Verify `sdft.evaluateCandidate` enforces the `sdftRunning` GPU mutex and releases it in `finally`.
    let releaseFirstEval: () => void = () => undefined;
    const firstEvalGate = new Promise<void>((resolveGate) => {
      releaseFirstEval = resolveGate;
    });
    let evalCallCount = 0;
    const root3 = await makeTempDir("astra-int-sdft-mutex-");
    const mutexAdapter = join(root3, "mutex-lora.gguf");
    await writeFile(mutexAdapter, "mutex-adapter-bytes");
    const mutexDaemon = new AstraDaemon({
      dataDirOverride: join(root3, "data"),
      workspaceDirOverride: join(root3, "ws"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "sdft-mutex-passphrase",
      sdftCandidateEvaluator: async ({ adapterPath, trainExamples, heldOutExamples }) => {
        evalCallCount += 1;
        if (evalCallCount === 1) {
          await firstEvalGate;
        }
        return await measureMockCandidateLive(adapterPath, trainExamples, heldOutExamples);
      },
    });
    await mutexDaemon.start();
    cleanups.push(() => mutexDaemon.stop());
    for (let i = 0; i < 6; i += 1) {
      const at1 = new Date(Date.now() - (20 - i * 2) * 1000).toISOString();
      const at2 = new Date(Date.now() - (19 - i * 2) * 1000).toISOString();
      mutexDaemon.traces.add({
        at: at1,
        said: `Check mutex workspace file ${i}`,
        kind: "user",
        spoken: false,
        withheld: false,
        brain: "qwen3.5-9b",
        offered: ["read_file"],
        calls: [],
        reply: `Initial attempt ${i}`,
        ms: { whole: 40, firstWord: 15 },
        tokens: { read: 80, written: 20, held: 100 },
        checks: [],
      });
      mutexDaemon.traces.add({
        at: at2,
        said: `No, actually check mutex workspace file ${i} accurately`,
        kind: "user",
        spoken: false,
        withheld: false,
        brain: "qwen3.5-9b",
        offered: ["read_file"],
        calls: [
          {
            tool: "read_file",
            input: JSON.stringify({ path: `mutex_${i}.txt` }),
            outcome: "done",
            result: "clean mutex workspace content",
            ms: 5,
            asked: false,
          },
        ],
        reply: `Checked mutex workspace file ${i} accurately.`,
        ms: { whole: 50, firstWord: 20 },
        tokens: { read: 90, written: 30, held: 120 },
        checks: [],
      });
    }
    const evalCandidateRpc = must(
      mutexDaemon.getRegisteredRpcHandler("sdft.evaluateCandidate"),
      "sdft.evaluateCandidate",
    );
    const rpcCtx = { signal: new AbortController().signal, emitEvent: () => undefined };
    const firstEvalPromise = evalCandidateRpc({ adapterPath: mutexAdapter }, rpcCtx);
    await new Promise((r) => setTimeout(r, 15));
    expect((await mutexDaemon.getEvolutionSdft().getSdftOvernightStatus()).running).toBe(true);
    await expect(evalCandidateRpc({ adapterPath: mutexAdapter }, rpcCtx)).rejects.toThrow(
      /already running/i,
    );
    releaseFirstEval();
    const firstEvalRes = (await firstEvalPromise) as SdftLiveEvaluationResult;
    expect(firstEvalRes.ok).toBe(true);
    expect((await mutexDaemon.getEvolutionSdft().getSdftOvernightStatus()).running).toBe(false);
    // Mutex released in finally -> subsequent call succeeds cleanly.
    const secondEvalRes = (await evalCandidateRpc({ adapterPath: mutexAdapter }, rpcCtx)) as SdftLiveEvaluationResult;
    expect(secondEvalRes.ok).toBe(true);

    // Reject dangerous pythonPath starting with '-' or containing NUL before spawning trainer.
    await daemon.getConfigStore().update({
      sdft: { ...daemon.getConfigStore().value.sdft, pythonPath: "-evil" },
    });
    const badPathRes = await daemon.getEvolutionSdft().maybeRunOvernightSdft();
    expect(badPathRes.ranTrainer).toBe(false);
    expect(badPathRes.detail).toMatch(/invalid/i);
  }, testLimit(30_000));

  it("emits enum-only Level-1 InnerThoughts peripheral cues and geometry-only SharedAttention gaze signals over uiBridge", async () => {
    const root = await makeTempDir("astra-int-cues-");
    const cues: PeripheralCueSignal[] = [];
    const gazeSignals: SharedAttentionGazeSignal[] = [];

    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      workspaceDirOverride: join(root, "ws"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "cues-test-passphrase",
      uiBridge: {
        onPeripheralCue: (cue) => cues.push(cue),
        onSharedAttentionGaze: (sig) => gazeSignals.push(sig),
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // Trigger a Level-1 peripheral cue on InnerThoughtsProactivityEngine.
    const fabric = must(daemon.getCalmProactivityFabric(), "calmFabric");
    fabric.innerThoughts.recordThought({
      category: "build",
      observation: "Build output contains a compiler warning in main.cpp",
      salience: 0.48,
      preferredCue: "terminal_glance",
      preferredTargetHint: "terminal",
    });
    expect(cues.length).toBeGreaterThanOrEqual(1);
    expect(cues[0]?.cue).toBe("terminal_glance");
    expect(cues[0]?.targetHint).toBe("terminal");

    // Trigger a SharedAttention update and verify strictly geometry-and-enum-only gaze payload.
    const sa = must(daemon.getSharedAttention(), "sharedAttention");
    sa.observeIdeCursor({
      file: join(root, "ws", "src", "secret_project_file.ts"),
      languageId: "typescript",
      line: 42,
      column: 1,
      lineText: "const x = 1;",
      selection: "",
      symbol: null,
    });
    expect(gazeSignals.length).toBeGreaterThanOrEqual(1);
    const latestGaze = must(gazeSignals.at(-1), "latestGaze");
    expect(latestGaze.targetKind).toBe("text_caret");
    expect(JSON.stringify(latestGaze)).not.toContain("secret_project_file");

    // Live daemon RPCs expose InnerThoughts & Persona Snapshot BEFORE Hands-Off clears them,
    // and fail closed under vault/screen lock.
    const rpcCtx = {
      signal: new AbortController().signal,
      emitEvent: () => undefined,
    };
    const evoHandlers = daemon.getEvolutionSdft().buildRpcHandlers();
    const itHandler = must(evoHandlers["proactivity.innerThoughts.status"], "innerThoughts RPC");
    const snapHandler = must(evoHandlers["memory.personaSnapshot.capture"], "personaSnapshot RPC");
    const sdftRunHandler = must(evoHandlers["sdft.runOvernight"], "sdft.runOvernight RPC");

    const itRes = (await itHandler({ limit: 10 }, rpcCtx)) as {
      available: boolean;
      thoughts: unknown[];
    };
    expect(itRes.available).toBe(true);
    expect(itRes.thoughts.length).toBeGreaterThanOrEqual(1);

    const snapRes = (await snapHandler({}, rpcCtx)) as { snapshot: { snapshotHash: string } };
    expect(snapRes.snapshot.snapshotHash.length).toBe(64);

    // Under Hands-Off, gaze immediately clears to targetKind: "none" even before any new OS event.
    daemon.killSyncHandsOff(true);
    expect(gazeSignals.at(-1)?.targetKind).toBe("none");
    await daemon.setHandsOff(true);
    sa.observeIdeCursor({
      file: join(root, "ws", "src", "other.ts"),
      languageId: "typescript",
      line: 10,
      column: 1,
      lineText: "const y = 2;",
      selection: "",
      symbol: null,
    });
    expect(gazeSignals.at(-1)?.targetKind).toBe("none");

    daemon.setP6Locked(true);
    expect(gazeSignals.at(-1)?.targetKind).toBe("none");
    const itLocked = (await itHandler({ limit: 10 }, rpcCtx)) as {
      available: boolean;
      thoughts: unknown[];
    };
    expect(itLocked.available).toBe(false);
    expect(itLocked.thoughts).toEqual([]);
    await expect(async () => await snapHandler({}, rpcCtx)).rejects.toThrow(/locked/i);
    const sdftLocked = (await sdftRunHandler({ forceCheck: true }, rpcCtx)) as {
      attempted: boolean;
      gate: { allowed: boolean };
    };
    expect(sdftLocked.attempted).toBe(false);
    expect(sdftLocked.gate.allowed).toBe(false);
  }, testLimit(30_000));

  it("validates new Roadmap v3 SettingsPatch fields and exercises evolutionSettingsIpc handlers with window/lock guards", async () => {
    const parsed = SettingsPatchSchema.parse({
      inference: { localEngine: "llama-server" },
      expressiveGpuTts: { engine: "chatterbox-turbo", mode: "local-gpu" },
      voiceStreamingCascade: true,
      voiceOmniAudioEar: true,
      voiceTalkerReasoner: true,
      stageOculesicsGaze: true,
      stageNeuralFaceGesture: true,
      strictVerifiedMode: {
        enabled: true,
        conformalAlpha: 0.08,
        enableHiddenStateProbe: true,
        hiddenStateProbeUrl: "http://127.0.0.1:8080",
      },
      sdft: { enabled: true, minSamples: 40, minIdleMinutes: 20, maxGpuTempC: 70 },
    });
    expect(parsed.inference?.localEngine).toBe("llama-server");
    expect(parsed.expressiveGpuTts?.engine).toBe("chatterbox-turbo");
    expect(parsed.strictVerifiedMode?.enabled).toBe(true);
    expect(parsed.sdft?.enabled).toBe(true);
    expect(
      SettingsPatchSchema.safeParse({
        strictVerifiedMode: { hiddenStateProbeUrl: "" },
      }).success,
    ).toBe(true);
    expect(
      SettingsPatchSchema.safeParse({
        strictVerifiedMode: { hiddenStateProbeUrl: "https://evil.example/probe" },
      }).success,
    ).toBe(false);
    expect(
      SettingsPatchSchema.safeParse({
        strictVerifiedMode: { hiddenStateProbeUrl: "http://user:pass@127.0.0.1:8080" },
      }).success,
    ).toBe(false);

    const root = await makeTempDir("astra-int-settings-ipc-");
    const cfg = new ConfigStore(join(root, "config.json"));
    await cfg.load();
    const enc = new EncryptedStore({ dataDir: join(root, "data"), key: randomBytes(32) });
    const memStore = new MemoryStore(join(root, "data", "memory.json"), undefined, {
      encryptedStore: enc,
    });
    await memStore.load();
    await memStore.save({
      kind: "preference",
      text: "Prefers concise TypeScript diffs.",
      provenanceClass: "owner_direct",
    });

    const { registerEvolutionSettingsIpc } = await import(
      "../src/main/settingsHandlers/evolutionSettingsIpc.ts"
    );
    let dataLocked = false;
    const assertSettingsWindow = vi.fn();
    const assertDataUnlocked = vi.fn((label: string) => {
      if (dataLocked) throw new Error(`Locked while trying to ${label}`);
    });
    registerEvolutionSettingsIpc({
      config: cfg,
      assertSettingsWindow,
      assertDataUnlocked,
      isDataLocked: () => dataLocked,
      sealedDataDir: () => join(root, "data"),
      encryptedStore: () => enc,
      memoryStore: () => memStore,
    });

    const invoke = (ch: string, ...args: unknown[]) =>
      must(ipcHandlers.get(ch), `handler ${ch}`)({}, ...args);

    const calFile = join(root, "conformal-cal.json");
    const calStore = new ConformalCalibrationStore({ filePath: calFile });
    calStore.setProfile(
      calibrateConformalThreshold(
        [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95].map((u, idx) => ({
          id: `cal-${idx}`,
          modelTier: "9B" as const,
          uncertaintyScore: u,
          isError: u >= 0.8,
        })),
        { modelTier: "9B", alpha: 0.1 },
      ),
    );
    await calStore.save();
    await cfg.update({
      strictVerifiedMode: { ...cfg.value.strictVerifiedMode, calibrationPath: calFile },
    });

    const adapterFile = join(root, "sdft-fallback-adapter.gguf");
    await writeFile(adapterFile, "authentic-gguf-lora-bytes");
    const localSdftMgr = new SdftEpochManager({
      rootDir: join(root, "data", "sdft-epochs"),
      encryptedStore: enc,
    });
    const sdftSample = must(
      formatQwenSdft({
        id: "ipc-sample-1",
        system: "You are Astra Navi.",
        prompt: "Check local logs.",
        offered: ["read_file"],
        calls: [],
        reply: "Checked local logs.",
        meta: { source: "clean", from: "test", brain: "qwen3.5-9b" },
      }),
      "ipc sdft sample",
    );
    const ipcHeldOut = must(
      formatQwenSdft({
        id: "ipc-heldout-1",
        system: "You are Astra Navi.",
        prompt: "Verify local logs disk space cleanly.",
        offered: ["read_file"],
        calls: [],
        reply: "Verified local logs disk space cleanly.",
        meta: { source: "clean", from: "test", brain: "qwen3.5-9b" },
      }),
      "ipc heldout sample",
    );
    const ipcEval = await measureMockCandidateLive(adapterFile, [sdftSample], [ipcHeldOut]);
    const promotedLocal = await localSdftMgr.evaluateAndPromoteCandidate({
      epochId: "epoch-ipc-1",
      baseModelId: "qwen3.5-9b",
      baseModelSha256: "b".repeat(64),
      adapterPath: adapterFile,
      samples: [sdftSample],
      baselineScores: ipcEval.baseline.scores,
      candidateScores: ipcEval.candidate.scores,
      liveEvaluation: ipcEval,
      measuredExternally: true,
    });
    expect(promotedLocal.promoted).toBe(true);

    const sdftStatusValid = (await invoke("settings:sdft-status")) as {
      enabled: boolean;
      epochCount: number;
      activeAdapterVerified: boolean;
      activeAdapterPath: string | null;
    };
    const promotedManagedPath = promotedLocal.manifest.adapterPath;
    expect(promotedManagedPath).toContain("sdft-adapters");
    expect(promotedManagedPath).not.toBe(adapterFile);
    expect(sdftStatusValid.enabled).toBe(false);
    expect(sdftStatusValid.epochCount).toBe(1);
    expect(sdftStatusValid.activeAdapterVerified).toBe(true);
    expect(sdftStatusValid.activeAdapterPath).toBe(promotedManagedPath);

    // Tampering permanent managed adapter bytes MUST cause local settings:sdft-status fallback to fail closed!
    await writeFile(promotedManagedPath, "TAMPERED-ADAPTER-BYTES");
    const sdftStatusTampered = (await invoke("settings:sdft-status")) as {
      activeAdapterVerified: boolean;
      activeAdapterPath: string | null;
    };
    expect(sdftStatusTampered.activeAdapterVerified).toBe(false);
    expect(sdftStatusTampered.activeAdapterPath).toBeNull();

    const conformal = (await invoke("settings:conformal-status")) as {
      enabled: boolean;
      conformalAlpha: number;
      calibrationLoaded: boolean;
      profiles: unknown[];
    };
    expect(conformal.enabled).toBe(false);
    expect(conformal.conformalAlpha).toBe(0.1);
    expect(conformal.calibrationLoaded).toBe(true);
    expect(conformal.profiles.length).toBeGreaterThanOrEqual(1);

    const mcpPins = (await invoke("settings:mcp-pin-status")) as {
      lockfileMode: string;
      pinnedServerCount: number;
    };
    expect(mcpPins.lockfileMode).toBe("tofu");
    expect(mcpPins.pinnedServerCount).toBe(0);

    const autobio = (await invoke("settings:autobiographical-view")) as {
      counts: { pattern: number };
      personaSnapshotPresent: boolean;
    };
    expect(autobio.counts.pattern).toBeGreaterThanOrEqual(1);
    expect(autobio.personaSnapshotPresent).toBe(true);

    const captured = (await invoke("settings:persona-snapshot-capture")) as {
      snapshot: Record<string, unknown>;
      snapshotHashSha256: string;
    };
    expect(captured.snapshotHashSha256.length).toBe(64);

    const verified = (await invoke("settings:persona-snapshot-verify", {
      snapshot: captured.snapshot,
    })) as { ok: boolean };
    expect(verified.ok).toBe(true);

    // Mutating & sensitive handlers fail closed when vault is locked!
    dataLocked = true;
    await expect(invoke("settings:sdft-rollback")).rejects.toThrow(/Locked/);
    await expect(invoke("settings:autobiographical-export")).rejects.toThrow(/Locked/);
    await expect(invoke("settings:persona-snapshot-capture")).rejects.toThrow(/Locked/);
    const lockedAutobio = (await invoke("settings:autobiographical-view")) as {
      counts: { pattern: number };
      personaSnapshotPresent: boolean;
      markdownPreview: string;
    };
    expect(lockedAutobio.counts.pattern).toBe(0);
    expect(lockedAutobio.personaSnapshotPresent).toBe(false);
    expect(lockedAutobio.markdownPreview).toBe("");
    const lockedInner = (await invoke("settings:inner-thoughts-status")) as {
      available: boolean;
      thoughtCount: number;
    };
    expect(lockedInner.available).toBe(false);
    expect(lockedInner.thoughtCount).toBe(0);
    const lockedConformal = (await invoke("settings:conformal-status")) as {
      calibrationLoaded: boolean;
      calibrationPath: string;
      profiles: unknown[];
    };
    expect(lockedConformal.calibrationLoaded).toBe(false);
    expect(lockedConformal.calibrationPath).toBe("");
    expect(lockedConformal.profiles).toEqual([]);
    const malformedVerify = (await invoke("settings:persona-snapshot-verify", null)) as {
      ok: boolean;
    };
    expect(malformedVerify.ok).toBe(false);
    expect(assertSettingsWindow).toHaveBeenCalled();

    // Toggling voiceStreamingCascade via settings:save immediately rebuilds VoiceController live!
    const { createSettingsController } = await import("../src/main/settingsIpc.ts");
    const createVoice = vi.fn(async () => undefined);
    const ctrl = createSettingsController({
      appOrigin: "app://astra-navi",
      config: cfg,
      engine: () => null,
      memoryStore: () => memStore,
      archive: () => null,
      traces: new TraceKeeper(10),
      noticeWatch: () => null,
      initiative: () => null,
      reach: () => null,
      searchBudget: () => null,
      designedVoices: () => [],
      fullVoiceReady: () => false,
      createVoice,
      chooseBrain: () => undefined,
      chooseLean: () => undefined,
      chooseLanguage: () => undefined,
      chooseVoice: () => undefined,
      setHandsOff: async () => undefined,
      forgetConversations: async () => undefined,
      showLearned: async () => undefined,
      showActions: async () => undefined,
      showSelfCheck: async () => undefined,
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
    });
    ctrl.openSettings();
    ctrl.registerSettingsIpc();
    const saveHandler = must(ipcHandlers.get("settings:save"), "settings:save");
    await saveHandler({ sender: mockWebContents }, { voiceStreamingCascade: true });
    expect(createVoice).toHaveBeenCalledTimes(1);
    expect(cfg.value.voice.streamingCascade).toBe(true);
  });
});
