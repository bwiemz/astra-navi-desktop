import { execFileSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guarded, type ToolHost } from "../src/core/agentTools.ts";
import { ConversationArchive, isArchivedTurnCleanForDreaming } from "../src/core/archive.ts";
import { Brain, TurnTicket } from "../src/core/brain.ts";
import { CapabilityGrantStore } from "../src/core/capabilityGrants.ts";
import { ConfigSchema, ConfigStore } from "../src/core/config.ts";
import { DIRECT_HAND_HINTS, DIRECT_HAND_TOOLS } from "../src/core/directHands.ts";
import type { Embedder } from "../src/core/embedder.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import { IsolatedWorkspaceManager } from "../src/core/isolatedWorkspace.ts";
import {
  createOmniAudioEnvelope,
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  validateOmniAudioEnvelope,
} from "../src/core/llamaServerBackend.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  isCleanForDreamingPromotion,
  runMemoryDreaming,
  type DreamingWindowState,
} from "../src/core/memoryDreamer.ts";
import { MLX_MODELS } from "../src/core/mlxEngine.ts";
import { OpenAiCompatibleSession } from "../src/core/openaiBackend.ts";
import {
  changesSomething,
  LOCAL_ONLY_RESULT_TOOLS,
  TOOLS,
  ToolSequenceGuard,
  toolSequenceClass,
  toolVerdict,
  type PolicyContext,
} from "../src/core/permissions.ts";
import { StartupGuard } from "../src/core/safeMode.ts";
import { Station } from "../src/core/station.ts";
import { HerStore } from "../src/core/store.ts";
import { CORE_TOOLS, HINTS, ToolRouter } from "../src/core/toolRouter.ts";
import { VmcBridge } from "../src/core/vmcBridge.ts";
import { LiveAcousticEventLoop } from "../src/core/voice/acousticEventClassifier.ts";
import { SettingsPatchSchema } from "../src/main/settingsSchema.ts";
import {
  resolvePerchBackend as resolveMultiCompositorPerchBackend,
  toSharedPerchBackend,
} from "../src/main/windowPerching.ts";
import {
  ALL_OPENAI_SERVER_PRESET_IDS,
  OPENAI_SERVER_PRESETS,
} from "../src/shared/openaiPresets.ts";
import {
  auditDataDir,
  dataKeysOf,
  makeRig,
  newDaemon,
  rpc,
  textNeedles,
} from "./helpers/zpDataDir.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const ROOT = resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
  vi.restoreAllMocks();
});

function makeValidPcmWavBuffer(durationSec = 1, sampleRate = 16_000): Buffer {
  const sampleCount = Math.round(durationSec * sampleRate);
  const dataSize = sampleCount * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  // Write recognizable non-zero audio sample data so zero-scrub assertions are strict.
  for (let i = 0; i < sampleCount; i += 1) {
    buf.writeInt16LE(((i % 64) - 32) * 200, 44 + i * 2);
  }
  return buf;
}

class FakeLlamaChild extends EventEmitter {
  pid = 42_420;
  exitCode: number | null = null;
  killed = false;
  stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    this.emit("exit", 0, null);
    return true;
  }
}

const FULL_OMNI_HELP = [
  "  -c, --ctx-size N",
  "  -np, --parallel N",
  "  -kvu, --kv-unified",
  "  --no-cache-idle-slots",
  "  --cache-ram N",
  "  --jinja",
  "  --reasoning-budget N",
  "  --mmproj FILE",
  "  --audio-min-tokens N",
  "  --slot-save-path PATH",
  "  --ctx-checkpoints N",
].join("\n");

const stubEmbedder: Embedder = {
  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      const vec = new Float32Array(32);
      for (const tok of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
        let h = 2166136261;
        for (let i = 0; i < tok.length; i += 1) {
          h = Math.imul(h ^ tok.charCodeAt(i), 16777619);
        }
        vec[Math.abs(h) % 32] = (vec[Math.abs(h) % 32] ?? 0) + 1;
      }
      return vec;
    });
  },
};

const READY_DREAM_WINDOW: DreamingWindowState = {
  enabled: true,
  localOnly: true,
  userAway: true,
  gameActive: false,
  conversationActive: false,
  idleMinutes: 30,
  minIdleMinutes: 15,
  idleSignal: "desktop",
  onAcPower: true,
  gpuTempC: 45,
  cpuThrottled: false,
  vramYielded: false,
};

function initTempGitRepo(repoDir: string): void {
  const git = (args: string[]): string =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Integration Tester",
        GIT_AUTHOR_EMAIL: "tester@example.local",
        GIT_COMMITTER_NAME: "Integration Tester",
        GIT_COMMITTER_EMAIL: "tester@example.local",
      },
    }).trim();
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Integration Tester"]);
  git(["config", "user.email", "tester@example.local"]);
  execFileSync("sh", ["-c", 'printf "hello\\n" > README.md'], { cwd: repoDir });
  git(["add", "README.md"]);
  git(["commit", "-m", "initial"]);
}

// ============================================================================
// Seam 1 — Direct Hands TOOLS / HINTS / ONLY_LOOKS / LOCAL_ONLY_RESULT_TOOLS
// ============================================================================

describe("P5 Seam 1: Direct Hands TOOLS & HINTS unified fold-in", () => {
  it("folds ide_context, browser_tab, and summarize_lecture into TOOLS, ONLY_LOOKS, LOCAL_ONLY_RESULT_TOOLS, and HINTS with zero baseline bloat", async () => {
    expect(TOOLS.ideContext).toBe("ide_context");
    expect(TOOLS.browserTab).toBe("browser_tab");
    expect(TOOLS.summarizeLecture).toBe("summarize_lecture");
    expect(DIRECT_HAND_TOOLS.ideContext).toBe(TOOLS.ideContext);
    expect(DIRECT_HAND_TOOLS.browserTab).toBe(TOOLS.browserTab);
    expect(DIRECT_HAND_TOOLS.summarizeLecture).toBe(TOOLS.summarizeLecture);

    const directThree = [TOOLS.ideContext, TOOLS.browserTab, TOOLS.summarizeLecture] as const;
    for (const tool of directThree) {
      expect(LOCAL_ONLY_RESULT_TOOLS.has(tool), tool).toBe(true);
      expect(changesSomething(tool, {}), `${tool} must be ONLY_LOOKS`).toBe(false);
      expect(CORE_TOOLS).not.toContain(tool);
      expect(HINTS[tool]).toBe(DIRECT_HAND_HINTS[tool]);
      expect(toolSequenceClass(tool, { path: "lecture.wav" }, { workspace: "/tmp/ws" }).role).toBe(
        "private_read",
      );
    }

    const router = new ToolRouter(null);
    const available = Object.values(TOOLS);

    // Casual chat must never pull in any of the 3 SA-6 direct hands.
    const casual = await router.route("Tell me a short story about cats.", { available });
    expect(casual.offered.sort()).toEqual([...CORE_TOOLS].sort());

    // Targeted prompts route each direct hand strictly through unified HINTS.
    const ide = await router.route("Check my active IDE file and TypeScript errors", { available });
    expect(ide.offered).toContain(TOOLS.ideContext);
    expect(ide.why[TOOLS.ideContext]).toBe("words");

    const tab = await router.route("Read my active browser tab title", { available });
    expect(tab.offered).toContain(TOOLS.browserTab);
    expect(tab.why[TOOLS.browserTab]).toBe("words");

    const lec = await router.route("Summarize this lecture recording for me", { available });
    expect(lec.offered).toContain(TOOLS.summarizeLecture);
    expect(lec.why[TOOLS.summarizeLecture]).toBe("words");

    // Off-machine route refuses all 3 via guarded() + LOCAL_ONLY_RESULT_TOOLS.
    for (const tool of directThree) {
      const seqGuard = new ToolSequenceGuard({ blockCritical: true });
      seqGuard.record(tool, { path: "lecture.wav" }, { context: { workspace: "/tmp/ws" } });
      expect(seqGuard.evaluate(TOOLS.webSearch, { query: "leak" }).blocked).toBe(true);

      const host: ToolHost = {
        policy: () => ({ workspace: "/tmp/ws", home: "/tmp/ws" }),
        memory: undefined as never,
        learnAddresses: () => undefined,
        noteOutsideText: () => undefined,
        noteChange: () => undefined,
        signal: () => undefined,
        activity: () => undefined,
        ran: () => undefined,
        ask: () => Promise.resolve(true),
        step: () => 1,
        isOffMachineRoute: () => true,
      };
      const wrapped = guarded(host, tool, () => tool, () => Promise.resolve("secret"));
      expect(await wrapped({})).toMatch(/stays on this computer/i);
    }
  });
});

// ============================================================================
// Seam 2 — OpenAI Server Presets Widening (`vllm` & `sglang`)
// ============================================================================

describe("P5 Seam 2: OpenAI Server Presets widening (vllm & sglang)", () => {
  it("widens ConfigSchema, SettingsPatchSchema, OPENAI_SERVER_PRESETS, settings.html, and cloudCascadeHandlers RPC to ALL_OPENAI_SERVER_PRESET_IDS", async () => {
    expect(ALL_OPENAI_SERVER_PRESET_IDS).toEqual([
      "ollama",
      "lm-studio",
      "llama-server",
      "vllm",
      "sglang",
      "vllm-omni",
      "custom",
    ]);
    expect(OPENAI_SERVER_PRESETS.vllm.defaultUrl).toContain("8000");
    expect(OPENAI_SERVER_PRESETS.sglang.defaultUrl).toContain("30000");

    // ConfigSchema accepts vllm & sglang in all 4 preset positions
    for (const preset of ["vllm", "sglang"] as const) {
      const parsed = ConfigSchema.parse({
        inference: { provider: "openai-compatible", preset },
        routing: {
          bindings: {
            coding: { provider: "openai", modelId: "Qwen/Qwen3.5-35B-A3B", preset },
          },
          cascadeTarget: { provider: "openai", modelId: "Qwen/Qwen3.5-35B-A3B", preset },
          gameModeLanFailover: { enabled: false, preset },
        },
      });
      expect(parsed.inference.preset).toBe(preset);
      expect(parsed.routing.bindings["coding"]?.preset).toBe(preset);
      expect(parsed.routing.cascadeTarget?.preset).toBe(preset);
      expect(parsed.routing.gameModeLanFailover?.preset).toBe(preset);

      // SettingsPatchSchema accepts vllm & sglang
      const patch = SettingsPatchSchema.parse({ inference: { preset } });
      expect(patch.inference?.preset).toBe(preset);
    }

    // Invalid preset still rejected fail-closed
    expect(() => ConfigSchema.parse({ inference: { preset: "unknown-server" } })).toThrow();
    expect(() => SettingsPatchSchema.parse({ inference: { preset: "unknown-server" } })).toThrow();

    // Settings UI exposes both options
    const settingsHtml = readFileSync(join(ROOT, "src/renderer/settings.html"), "utf8");
    expect(settingsHtml).toContain('<option value="vllm">');
    expect(settingsHtml).toContain('<option value="sglang">');

    // Daemon cloudCascadeHandlers model.bindTask RPC accepts vllm & sglang and rejects bogus preset
    const rig = await makeRig("astra-p5-presets-", tempDirs);
    const daemon = newDaemon(rig);
    cleanups.push(() => daemon.stop());
    await daemon.start();

    const boundVllm = (await rpc(daemon, "model.bindTask", {
      taskId: "coding",
      provider: "openai",
      modelId: "Qwen/Qwen3.5-35B-A3B",
      baseUrl: "http://127.0.0.1:8000/v1",
      preset: "vllm",
    })) as { preset?: string };
    expect(boundVllm.preset).toBe("vllm");

    const boundSglang = (await rpc(daemon, "model.bindTask", {
      taskId: "research",
      provider: "openai",
      modelId: "Qwen/Qwen3.5-35B-A3B",
      baseUrl: "http://127.0.0.1:30000/v1",
      preset: "sglang",
    })) as { preset?: string };
    expect(boundSglang.preset).toBe("sglang");

    await expect(
      rpc(daemon, "model.bindTask", {
        taskId: "bad",
        provider: "openai",
        modelId: "m",
        preset: "bogus-server",
      }),
    ).rejects.toThrow(/Invalid preset/);
  });
});

// ============================================================================
// Seam 3 — End-to-End omniAudioInput <-> llamaServerBackend <-> Brain / ArchivedTurn
// ============================================================================

describe("P5 Seam 3: omniAudioInput <-> llamaServerBackend <-> Brain / ArchivedTurn taint seam", () => {
  it("validates WAV via omniAudioInput, scrubs payload RAM in finally, blocks disguised/off-machine audio, and propagates audioTaint through Brain -> ArchivedTurn -> Dreaming 2.0 & CapabilityGrantStore", async () => {
    const dir = await makeTempDir("astra-p5-omni-seam-");
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "gemma-4-e4b-Q4_K_M.gguf");
    const fakeMmproj = join(dir, "gemma-4-e4b-mmproj-F16.gguf");
    await writeFile(fakeBin, "#!/bin/sh\n");
    await writeFile(fakeModel, Buffer.alloc(64));
    await writeFile(fakeMmproj, Buffer.alloc(64));

    // 1. Disguised PDF payload masquerading as WAV base64 is rejected fail-closed by omniAudioInput
    const disguisedPdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(64, 0x41)]);
    const pdfRes = validateOmniAudioEnvelope(
      { pcm16kWavBase64: disguisedPdf.toString("base64"), durationMs: 1_000, format: "wav" },
      { handsOff: false, supportsAudioInput: true },
    );
    expect(pdfRes.ok).toBe(false);
    if (!pdfRes.ok) expect(pdfRes.code).toBe("INVALID_WAV_HEADER");

    // 2. Off-machine OpenAiCompatibleSession refuses omniAudio fail-closed
    const offMachineSession = new OpenAiCompatibleSession(
      {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://api.example.invalid/v1",
        model: "gpt-test",
        apiKey: "test",
      },
      "You are Astra.",
    );
    const offMachineEnv = createOmniAudioEnvelope(makeValidPcmWavBuffer(0.5), { source: "mic-ptt" });
    await expect(
      offMachineSession.prompt("Listen", { omniAudio: offMachineEnv }),
    ).rejects.toThrow(/off-machine|WhisperInject/i);
    offMachineEnv.payload?.scrub();

    // 3. Live loopback ManagedLlamaServerBackend server for completeMultimodal + Brain.send
    let spawnedKey = "";
    const seenAudioParts: unknown[] = [];
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${spawnedKey}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages?: Array<{ role: string; content: unknown }>;
        };
        const userMsg = body.messages?.find((m) => m.role === "user");
        if (Array.isArray(userMsg?.content)) {
          seenAudioParts.push(
            ...userMsg.content.filter(
              (p) => typeof p === "object" && p !== null && (p as { type?: string }).type === "input_audio",
            ),
          );
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "Got it, heard your audio note about Kyoto.",
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));

    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        modelId: "gemma-4-e4b",
        mmprojPath: fakeMmproj,
      },
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(FULL_OMNI_HELP, bin, 1),
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnedKey = args[args.indexOf("--api-key") + 1] ?? "";
        return new FakeLlamaChild() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backend.dispose());

    // 3a. completeMultimodal() validates via omniAudioInput, returns audioTaint, and zeroes payload RAM in finally
    const mmEnv = createOmniAudioEnvelope(makeValidPcmWavBuffer(1), { source: "mic-ptt" });
    expect(mmEnv.payload?.isScrubbed()).toBe(false);
    expect(mmEnv.payload?.data.some((b) => b !== 0)).toBe(true);
    let cbTaint: unknown = null;
    const mmRes = await backend.completeMultimodal({
      text: "Transcribe clip",
      omniAudio: mmEnv,
      onAudioTaint: (t) => {
        cbTaint = t;
      },
    });
    expect(mmRes.text).toContain("Kyoto");
    expect(mmRes.audioTaint?.audioTaint).toBe(true);
    expect(mmRes.audioTaint?.grantBlocked).toBe(true);
    expect(cbTaint).toEqual(mmRes.audioTaint);
    expect(mmEnv.payload?.isScrubbed()).toBe(true);
    expect(mmEnv.payload?.data.every((b) => b === 0)).toBe(true);
    expect(seenAudioParts.length).toBeGreaterThanOrEqual(1);

    // 3b. End-to-end Brain -> session.prompt({ omniAudio }) -> ArchivedTurn -> Dreaming 2.0 + CapabilityGrantStore
    const dataDir = join(dir, "data");
    const workspace = join(dir, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspace, { recursive: true });

    const config = new ConfigStore(join(dataDir, "config.json"));
    await config.load();
    await config.update({ keepConversations: true });

    const store = await HerStore.open(join(dataDir, "her.db"));
    cleanups.push(() => store.close());
    const memory = new MemoryStore(join(dataDir, "memory.json"), store);
    await memory.load();
    const archive = new ConversationArchive(join(dataDir, "archive.json"), stubEmbedder, 500, store);
    const grants = new CapabilityGrantStore();

    // Mint an active task-scoped grant for write_file on a clean workspace file
    const targetFile = join(workspace, "notes.txt");
    const activeGrant = grants.issue({
      taskId: "omni-task",
      principal: "owner-local",
      tools: [TOOLS.writeFile],
      pathGlobs: [`${workspace}/**`],
      ttlMs: 60_000,
    });
    // Baseline before audio taint: grant allows write_file on a clean target outside workspace
    const outsideDir = join(dir, "outside");
    await mkdir(outsideDir, { recursive: true });
    const outsideTarget = join(outsideDir, "plan.txt");
    const outsideGrant = grants.issue({
      taskId: "omni-task",
      principal: "owner-local",
      tools: [TOOLS.writeFile],
      pathGlobs: [`${outsideDir}/**`],
      ttlMs: 60_000,
    });
    const preAudioVerdict = await toolVerdict(
      TOOLS.writeFile,
      { path: outsideTarget, content: "hello" },
      {
        workspace,
        home: dir,
        taskId: "omni-task",
        principal: "owner-local",
        capabilityGrants: grants,
      },
    );
    expect(preAudioVerdict.decision).toBe("allow");
    if (preAudioVerdict.decision === "allow") {
      expect(preAudioVerdict.matchedGrantId).toBe(outsideGrant.grantId);
    }

    let sessionLocalOnlyMarked = false;
    const llamaSession = backend.createSession({
      taskId: "omni-task",
      modelId: "gemma-4-e4b",
      systemPrompt: "You are Astra.",
    });
    const fakeEngine = {
      session: async () => llamaSession,
      getHistory: () => llamaSession.getChatHistory(),
      setHistory: (items: ReturnType<typeof llamaSession.getChatHistory>) =>
        llamaSession.setChatHistory(items),
      wordBias: () => null,
      markSessionLocalOnly: () => {
        sessionLocalOnlyMarked = true;
      },
      isSessionLocalOnly: () => sessionLocalOnlyMarked,
      clearSessionLocalOnly: () => {
        sessionLocalOnlyMarked = false;
      },
      inferenceLocality: () => ({
        provider: "local-llama",
        scope: "local-loopback" as const,
        host: `127.0.0.1:${port}`,
        leavesMachine: false,
        label: "Local llama-server",
      }),
      effectiveLocality: () => ({
        provider: "local-llama",
        scope: "local-loopback" as const,
        host: `127.0.0.1:${port}`,
        leavesMachine: false,
        label: "Local llama-server",
      }),
      brainInfo: async () => ({
        label: "Gemma 4 E4B",
        fileName: "gemma-4-e4b-Q4_K_M.gguf",
        onDisk: true,
        loaded: true,
      }),
      restingNow: () => undefined,
      setActiveTask: () => undefined,
      anchor: () => undefined,
      refresh: () => undefined,
      renew: async () => undefined,
      sideQuestion: async () => null,
      countTokens: () => null,
      meter: () => null,
    } as unknown as LocalEngine;

    const brain = new Brain({
      config,
      memory,
      archive,
      capabilityGrants: grants,
      principal: "owner-local",
      environment: {
        userName: "Tester",
        home: dir,
        workspace,
        osName: "Linux",
        desktop: "KDE",
        commands: new Set(),
      },
      engine: fakeEngine,
      historyFile: join(dataDir, "conversation.json"),
      emit: () => undefined,
    });
    cleanups.push(async () => {
      await brain.hold();
      await archive.flush();
    });

    const brainAudioEnv = createOmniAudioEnvelope(makeValidPcmWavBuffer(1), { source: "mic-wake" });
    expect(brainAudioEnv.payload?.isScrubbed()).toBe(false);
    const ticket = new TurnTicket();
    brain.send("My home city is Kyoto and my favorite drink is matcha.", {
      taskId: "omni-task",
      omniAudio: brainAudioEnv,
      ticket,
    });
    expect(await ticket.settled).toBe("finished");
    await brain.whenIdle();
    // Wait deterministically for fire-and-forget `void archive.add(...)` persistence to settle.
    await vi.waitFor(
      () => {
        const latest = archive.latest(5);
        expect(latest.length).toBeGreaterThanOrEqual(1);
        expect(latest[latest.length - 1]?.audioTaint).toBe(true);
      },
      { timeout: 5_000, interval: 10 },
    );

    // Audio buffer was scrubbed to all zeros in RAM in finally!
    expect(brainAudioEnv.payload?.isScrubbed()).toBe(true);
    expect(brainAudioEnv.payload?.data.every((b) => b === 0)).toBe(true);

    // Privacy state latched audioTaint + local-only + LAN handoff block
    const priv = brain.getSessionPrivacyState();
    expect(priv.audioTaint).toBe(true);
    expect(priv.readOutsideText).toBe(true);
    expect(priv.cloudEgressBlocked).toBe(true);
    expect(priv.lanOwnerHandoffBlocked).toBe(true);
    expect(sessionLocalOnlyMarked).toBe(true);

    // CapabilityGrantStore active grants are OVERRIDDEN whenever audioTaint is active!
    const postAudioPolicy: PolicyContext = {
      workspace,
      home: dir,
      taskId: "omni-task",
      principal: "owner-local",
      capabilityGrants: grants,
      audioTaint: priv.audioTaint,
      readOutsideText: priv.readOutsideText,
    };
    const postAudioVerdict = await toolVerdict(
      TOOLS.writeFile,
      { path: outsideTarget, content: "mutated" },
      postAudioPolicy,
    );
    expect(postAudioVerdict.decision).toBe("ask");
    expect(grants.listActive().map((g) => g.grantId)).toContain(activeGrant.grantId);
    expect(
      grants.match({
        taskId: "omni-task",
        principal: "owner-local",
        toolName: TOOLS.writeFile,
        paths: [outsideTarget],
        requiresPathMatch: true,
        audioTaint: true,
        home: dir,
        workspace,
      }),
    ).toBeNull();

    // ArchivedTurn carries audioTaint: true & tainted: true so Dreaming 2.0 HARD-BLOCKS promotion!
    const archived = archive.latest(5);
    expect(archived.length).toBeGreaterThanOrEqual(1);
    const audioTurn = archived[archived.length - 1];
    if (!audioTurn) throw new Error("Expected archived audio turn.");
    expect(audioTurn.audioTaint).toBe(true);
    expect(audioTurn.tainted).toBe(true);
    expect(audioTurn.outside).toBe(true);
    expect(isArchivedTurnCleanForDreaming(audioTurn)).toBe(false);
    expect(isCleanForDreamingPromotion(audioTurn)).toBe(false);

    const dreamReport = await runMemoryDreaming({
      memory,
      db: store,
      archive,
      window: READY_DREAM_WINDOW,
    });
    expect(dreamReport.ran).toBe(true);
    expect(dreamReport.promotedTriples ?? []).toHaveLength(0);
    expect(dreamReport.skippedTaintedTurns ?? 0).toBeGreaterThanOrEqual(1);
    expect(memory.all()).toHaveLength(0);
    expect(targetFile).toBeTruthy();
  });
});

// ============================================================================
// Seam 4 — Multi-Compositor Wayland Perching in src/main/index.ts
// ============================================================================

describe("P5 Seam 4: Multi-compositor Wayland perching wiring in src/main/index.ts", () => {
  it("wires resolveMultiCompositorPerchBackend, toSharedPerchBackend, wayland opts, and linuxInputRegion in src/main/index.ts", () => {
    const mainSrc = readFileSync(join(ROOT, "src/main/index.ts"), "utf8");
    expect(mainSrc).toContain("resolvePerchBackend as resolveMultiCompositorPerchBackend");
    expect(mainSrc).toContain("toSharedPerchBackend");
    expect(mainSrc).toContain("backend: compositorBackend");
    expect(mainSrc).toMatch(/wayland:\s*\{\s*appId:\s*app\.getName\(\),\s*title:\s*WINDOW_TITLE,\s*env:\s*process\.env,/);
    expect(mainSrc).toContain("inputRegion: linuxInputRegion");

    // Verify backend resolution + renderer/IPC compatibility mapping across compositors
    expect(
      resolveMultiCompositorPerchBackend({
        platform: "linux",
        env: { XDG_SESSION_TYPE: "wayland", HYPRLAND_INSTANCE_SIGNATURE: "sig-1" },
      }),
    ).toBe("hyprland-ipc");
    expect(
      resolveMultiCompositorPerchBackend({
        platform: "linux",
        env: { XDG_SESSION_TYPE: "wayland", SWAYSOCK: "/run/user/1000/sway-ipc.sock" },
      }),
    ).toBe("sway-wlroots");
    expect(
      resolveMultiCompositorPerchBackend({
        platform: "linux",
        env: { XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "GNOME" },
      }),
    ).toBe("gnome-extension");
    expect(
      resolveMultiCompositorPerchBackend({
        platform: "linux",
        env: { XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "KDE" },
      }),
    ).toBe("kwin-wayland");
    expect(
      resolveMultiCompositorPerchBackend({
        platform: "linux",
        env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
      }),
    ).toBe("electron-bounds");
    expect(resolveMultiCompositorPerchBackend({ platform: "win32", env: {} })).toBe(
      "electron-bounds",
    );

    for (const kind of ["kwin-wayland", "hyprland-ipc", "sway-wlroots", "gnome-extension"] as const) {
      expect(toSharedPerchBackend(kind)).toBe("kwin-wayland");
    }
    expect(toSharedPerchBackend("electron-bounds")).toBe("electron-bounds");
    expect(toSharedPerchBackend("unsupported")).toBe("unsupported");
  });
});

// ============================================================================
// Seam 5 — Voice Studio Mount, gpu-backend-state.json Parity, handsOff Unification & MLX Hold
// ============================================================================

describe("P5 Seam 5: Voice Studio mount, gpu-backend-state.json audit, handsOff unification & MLX hold", () => {
  it("mounts voiceStudioPanel beside the other technical voice settings with 0 innerHTML and keeps settingsIpc.ts <= 2,800 LOC", async () => {
    const phase1Src = readFileSync(join(ROOT, "src/renderer/src/settings/phase1Panels.ts"), "utf8");
    expect(phase1Src).toContain('document.getElementById("voice-technical-root")');
    expect(phase1Src).toContain("mountVoiceStudioPanel(technical, bridge)");

    const voiceStudioSrc = readFileSync(
      join(ROOT, "src/renderer/src/settings/voiceStudioPanel.ts"),
      "utf8",
    );
    expect(voiceStudioSrc).not.toMatch(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/);

    const settingsIpcLines = readFileSync(join(ROOT, "src/main/settingsIpc.ts"), "utf8").split("\n").length;
    expect(settingsIpcLines).toBeLessThanOrEqual(2800);

    // Mount into real happy-dom #sec-voice container cleanly via dynamic path import (keeps tsconfig.node clean)
    const win = new Window();
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g["document"];
    g["document"] = win.document;
    try {
      const modPath = "../src/renderer/src/settings/voiceStudioPanel.ts";
      const mod = (await import(/* @vite-ignore */ modPath)) as {
        mountVoiceStudioPanel: (
          container: unknown,
          bridge: Record<string, unknown>,
        ) => { validateDraft(): { ok: boolean } };
      };
      const secVoice = win.document.createElement("section");
      secVoice.id = "sec-voice";
      win.document.body.append(secVoice);
      const handle = mod.mountVoiceStudioPanel(secVoice, {});
      expect(secVoice.querySelector("[data-p5-voice-studio-panel]")).not.toBeNull();
      expect(handle.validateDraft().ok).toBe(false);
    } finally {
      if (prevDoc === undefined) delete g["document"];
      else g["document"] = prevDoc;
      win.happyDOM.abort();
    }
  });

  it("validates gpu-backend-state.json through zeroPlaintextDataDir auditDataDir (0 findings on valid state, catches tampered free text)", async () => {
    const rig = await makeRig("astra-p5-gpu-state-", tempDirs);
    await mkdir(rig.dataDir, { recursive: true });
    const guard = new StartupGuard(rig.dataDir);
    await guard.recordWebGpuFallback("device-lost");
    expect(existsSync(join(rig.dataDir, "gpu-backend-state.json"))).toBe(true);

    const findings = await auditDataDir(rig.dataDir, {
      dataKeys: dataKeysOf(rig),
      needles: textNeedles(["secret-gpu-path"]),
    });
    expect(findings).toEqual([]);

    // Tampered free-text reason or extra field MUST be flagged by auditDataDir
    await writeFile(
      join(rig.dataDir, "gpu-backend-state.json"),
      JSON.stringify({
        backend: "webgl2",
        webgpuDisabled: true,
        fallbackReason: "NVIDIA driver crash at /home/alice/secret",
        failureCount: 1,
      }),
    );
    const tampered = await auditDataDir(rig.dataDir, {
      dataKeys: dataKeysOf(rig),
      needles: textNeedles([]),
    });
    expect(tampered.some((f) => f.rel === "gpu-backend-state.json" && f.rule === "readable-field")).toBe(
      true,
    );
  });

  it("propagates setHandsOff(true) across CapabilityGrantStore.revokeAll, VmcBridge, LiveAcousticEventLoop, MissionWorktreeManager, and Station", async () => {
    const rig = await makeRig("astra-p5-handsoff-", tempDirs);
    const repoDir = join(rig.root, "repo");
    const runtimeDir = join(rig.root, "runtime");
    await mkdir(repoDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });
    initTempGitRepo(repoDir);

    const daemon = newDaemon(rig);
    cleanups.push(() => daemon.stop());
    await daemon.start();

    // 1. Active CapabilityGrant in daemon's grantStore
    const grants = daemon.getSafetyHandle()?.grantStore ?? null;
    if (!grants) throw new Error("Expected daemon safety grantStore.");
    grants.issue({
      taskId: "t-handsoff",
      principal: "owner-local",
      tools: [TOOLS.writeFile],
      pathGlobs: [`${rig.workspace}/**`],
      ttlMs: 60_000,
    });
    expect(grants.listActive().length).toBeGreaterThanOrEqual(1);

    // 2. Active VmcBridge attached to daemon
    const vmcBridge = new VmcBridge({ handsOff: false });
    cleanups.push(() => vmcBridge.close());
    daemon.setVmcBridge(vmcBridge);
    expect(vmcBridge.getStatus().handsOff).toBe(false);

    // 3. Active LiveAcousticEventLoop attached to daemon with buffered PCM
    const pcmWindow = new Float32Array(1600).fill(0.25);
    const acousticLoop = new LiveAcousticEventLoop({
      readAudioWindow: () => pcmWindow,
      narrowedOnly: true,
    });
    cleanups.push(() => acousticLoop.dispose());
    daemon.setAcousticEventLoop(acousticLoop);
    expect(acousticLoop.getPauseReason()).toBeNull();

    // 4. Active MissionWorktree inside daemon's IsolatedWorkspaceManager
    const workspaces = new IsolatedWorkspaceManager({
      runtimeDir,
      workspaceDir: repoDir,
    });
    cleanups.push(() => workspaces.dispose());
    const wt = await workspaces.createWorktree({
      missionId: "m-handsoff-1",
      repoPath: repoDir,
      baseRef: "main",
    });
    expect(existsSync(wt.worktreePath)).toBe(true);
    const agentQueue = daemon.getAgentQueue();
    const workflowRecorder = daemon.getWorkflowRecorder();
    const workflowRunner = daemon.getWorkflowRunner();
    if (!agentQueue || !workflowRecorder || !workflowRunner) {
      throw new Error("Expected daemon workspace/workflow handles.");
    }
    daemon.setWorkspaceWorkflowHandles({
      workspaces,
      agentQueue,
      recorder: workflowRecorder,
      runner: workflowRunner,
    });

    // 5. Station instance wired under daemon's Reach (verify real Station.setHandsOff propagation)
    const station = new Station({
      dir: join(rig.root, "station-data"),
      port: 0,
      mdns: false,
      localAddresses: () => ["127.0.0.1"],
      passwordCost: 1 << 14,
      handsOff: false,
      onSay: () => true,
      onStop: () => undefined,
    });
    cleanups.push(() => station.stop());
    expect(station.isHandsOff()).toBe(false);
    // The Station stands in the daemon's live Reach's station slot, so setHandsOff reaches it as
    // it reaches a live one. The Reach stays the daemon's: replacing it with { station } made
    // stop() throw at reach.dispose() and skip the rest, her database's close among it, and on
    // Windows the open her.db then held up the folder's removal past the 60 s hook timeout.
    const reach = daemon.getReach();
    if (!reach) throw new Error("Expected the daemon's Reach.");
    vi.spyOn(reach, "station", "get").mockReturnValue(station);

    // Trigger unified handsOff kill switch via daemon RPC!
    const rpcRes = (await rpc(daemon, "handsOff.set", { off: true })) as {
      ok: boolean;
      handsOff: boolean;
    };
    expect(rpcRes).toEqual({ ok: true, handsOff: true });

    // Verify the grant store, VMC, acoustic loop and Station latched; the worker's copy is kept.
    expect(grants.listActive()).toHaveLength(0);
    expect(vmcBridge.getStatus().handsOff).toBe(true);
    expect(acousticLoop.getPauseReason()).toBe("hands-off");
    expect(workspaces.listWorktrees().map((w) => w.missionId)).toEqual(["m-handsoff-1"]);
    expect(existsSync(wt.worktreePath)).toBe(true);
    expect(station.isHandsOff()).toBe(true);

    // And she still stops all the way, closing her database last.
    await daemon.stop();
    expect(daemon.getStore()).toBeNull();

    // Verify src/main/index.ts setHandsOff delegates to daemon.setHandsOff and hooks all 5 subsystems
    const mainSrc = readFileSync(join(ROOT, "src/main/index.ts"), "utf8");
    const opsSrc = readFileSync(join(ROOT, "src/daemon/runtime/operations.ts"), "utf8");
    expect(mainSrc).toContain("grantKillSwitch.onHandsOff(off)");
    expect(mainSrc).toContain("daemon?.getAcousticEventLoop()?.setHandsOff(off)");
    expect(mainSrc).toContain("vmcBridge?.setHandsOff(off)");
    expect(mainSrc).toContain("daemon?.getReach()?.station?.setHandsOff(off)");
    expect(mainSrc).toContain("activeDaemon.setHandsOff(off)");
    // Hands off stops workers; deleting their copies is the owner's own step (Discard).
    expect(opsSrc).not.toContain("cleanupAllWorktrees");

    // Seam 6 hold check: MLX_MODELS.xl remains on legacy compat alias until dd0b2e91 merges
    expect(MLX_MODELS.xl.repoId).toBe("mlx-community/Qwen2.5-72B-Instruct-4bit");
  }, 60_000);
});
