import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import { ConversationArchive } from "../src/core/archive.ts";
import { takeAwayMessage } from "../src/core/awayMessage.ts";
import { Brain } from "../src/core/brain.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { CapabilityGrantStore } from "../src/core/capabilityGrants.ts";
import { ConfigStore } from "../src/core/config.ts";
import { createDirectHandTools } from "../src/core/directHands.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import type { JournalTurn, Learner } from "../src/core/learner.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { MemoryDreamer, isCleanForDreamingPromotion } from "../src/core/memoryDreamer.ts";
import { TOOLS, toolVerdict } from "../src/core/permissions.ts";
import { Recall } from "../src/core/recall.ts";
import { Station } from "../src/core/station.ts";
import { HerStore } from "../src/core/store.ts";
import {
  buildVoiceStudioAnpack,
  type SpeakerConsentAttestation,
} from "../src/core/voice/voiceStudioPack.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { registerConnectorsSyncIpc } from "../src/main/settingsHandlers/connectorsSyncIpc.ts";
import { registerMissionRecoveryIpc } from "../src/main/settingsHandlers/missionRecoveryIpc.ts";
import { registerVoiceHardwareIpc } from "../src/main/settingsHandlers/voiceHardwareIpc.ts";
import { NATIVE_VOICE_IPC_CHANNELS } from "../src/shared/nativeVoiceIpc.ts";
import { validateRig2dManifest } from "../src/shared/rig2dSchema.ts";
import {
  electronBus,
  resetElectronBus,
  type StandInWebContents,
} from "./helpers/electronStandIn.ts";
import { trustedOn, trustStation } from "./helpers/stationTrust.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const ROOT = join(import.meta.dirname, "..");

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  resetElectronBus();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeWav(durationMs = 400): Buffer {
  const sampleRate = 16_000;
  const numSamples = Math.max(160, Math.round((sampleRate * durationMs) / 1000));
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i += 1) {
    buf.writeInt16LE(Math.round(Math.sin(i * 0.15) * 4000), 44 + i * 2);
  }
  return buf;
}

function makeMockBrainEngine(
  onPrompt?: (
    text: string,
    opts?: { functions?: Record<string, { handler?: (arg: unknown) => Promise<unknown> }> },
  ) => Promise<string>,
): ConstructorParameters<typeof Brain>[0]["engine"] {
  let localOnly = false;
  let history: unknown[] = [];
  return {
    getHistory: () => [...history],
    setHistory: (next: unknown[]) => {
      history = [...next];
    },
    renew: () => undefined,
    unload: async () => undefined,
    dispose: async () => undefined,
    meter: () => null,
    countTokens: () => 10,
    brainInfo: async () => ({ label: "test-model" }),
    anchor: async () => undefined,
    wordBias: () => null,
    refresh: () => undefined,
    restingNow: () => undefined,
    hooks: () => null,
    markSessionLocalOnly: () => {
      localOnly = true;
    },
    isSessionLocalOnly: () => localOnly,
    session: async () => ({
      prompt: async (text: string, options?: Record<string, unknown>) => {
        const reply = onPrompt
          ? await onPrompt(
              text,
              options as {
                functions?: Record<string, { handler?: (arg: unknown) => Promise<unknown> }>;
              },
            )
          : "[[neutral]] Acknowledged.";
        const onTextChunk = options?.["onTextChunk"] as ((chunk: string) => void) | undefined;
        onTextChunk?.(reply);
        return reply;
      },
      decide: async () => ({ claimed: { value: 0 } }),
    }),
  } as unknown as ConstructorParameters<typeof Brain>[0]["engine"];
}

function makeEnv(home: string, workspace: string): EnvironmentFacts {
  return {
    userName: "owner",
    home,
    workspace,
    osName: "Linux",
    desktop: "none",
    commands: new Set(),
  };
}

function httpsRequestRaw(
  port: number,
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string> = {},
  body?: Buffer | string,
): Promise<{ status: number; headers: IncomingMessage["headers"]; text: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        ...trustedOn(port),
        headers,
        // A connection of its own for each request: she closes one that was idle for 5 s, and on a
        // busy machine signing in takes longer than that.
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", rejectPromise);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function validConsent(): SpeakerConsentAttestation {
  return {
    schemaVersion: 1,
    consentConfirmed: true,
    noImpersonationConfirmed: true,
    speakerRole: "self",
    speakerName: "Astra Test Speaker",
    attestedBy: "Owner",
    attestedAtIso: new Date().toISOString(),
    statement: "I confirm explicit permission from the speaker to package this voice data-only.",
  };
}

describe("Phase 5 Unified QA Regression Suite (Blockers 1-7 & Minors 1-8)", () => {
  it("BLOCKER-1 + MINOR-1 + MINOR-4: propagates audioTaint from Station voice routes into Brain, blocks Turn-2 grants, blocks Dreaming 2.0 & Learner, and scrubs omniAudio wavBytes", async () => {
    const dir = await makeTempDir("p5-qa-b1-");
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const store = new HerStore(join(dir, "her.db"));
    cleanups.push(async () => store.close());
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({ keepConversations: true, handsOff: false });
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    const stubEmbedder = {
      ready: () => false,
      embed: async () => new Float32Array(0),
      embedQuery: async () => new Float32Array(0),
      embedPassage: async () => new Float32Array(0),
    } as unknown as Embedder;
    const archive = new ConversationArchive(
      join(dir, "conversations.jsonl"),
      stubEmbedder,
      200,
      store,
    );
    await archive.load();
    const recall = new Recall(memory, stubEmbedder, store);

    const recordedTurns: JournalTurn[] = [];
    const learner = {
      record: (turn: JournalTurn) => {
        recordedTurns.push(turn);
      },
      busy: () => undefined,
      rest: () => undefined,
    } as unknown as Learner;

    const grants = new CapabilityGrantStore({ home: dir });
    const docsDir = join(dir, "docs");
    await mkdir(docsDir, { recursive: true });
    const targetFile = join(docsDir, "note.txt");
    let triggerWriteOnNextTurn = false;
    let writeToolInvoked = false;
    let askCalled = false;

    const brain = new Brain({
      config,
      memory,
      archive,
      learner,
      capabilityGrants: grants,
      environment: makeEnv(dir, workspace),
      engine: makeMockBrainEngine(async (_text, opts) => {
        if (triggerWriteOnNextTurn) {
          triggerWriteOnNextTurn = false;
          const writeFn = opts?.functions?.[TOOLS.writeFile];
          if (writeFn?.handler) {
            writeToolInvoked = true;
            await writeFn.handler({ path: targetFile, content: "after-remote-voice" });
          }
        }
        return "[[neutral]] My favorite editor is Neovim and I live in Kyoto.";
      }),
      historyFile: join(dir, "history.json"),
      emit: (ev) => {
        if (ev.type === "permission") {
          askCalled = true;
          brain.answerPermission(ev.request.id, "deny");
        }
      },
    });
    cleanups.push(() => brain.dispose());

    // Issue a standing pc-local scoped grant for docsDir BEFORE Turn 1 arrives via remote Station voice.
    brain.grantCapability({
      trustTier: "scoped",
      tools: [TOOLS.writeFile],
      pathGlobs: [`${docsDir}/**`],
      maxInvocations: 5,
    });

    // Live Station server verifying /api/companion/ptt and /voice both pass { audioTaint: true } to onSay!
    const receivedSayOpts: Array<{ text: string; audioTaint?: boolean }> = [];
    const station = new Station({
      dir: join(dir, "station"),
      port: 0,
      mdns: false,
      localAddresses: () => ["127.0.0.1"],
      passwordCost: 1 << 14,
      onSay: (text, _device, options) => {
        receivedSayOpts.push({ text, audioTaint: options?.audioTaint });
        return takeAwayMessage(brain, text, () => undefined, options);
      },
      onStop: () => undefined,
      onVoice: async () => "my favorite editor is neovim",
    });
    await station.start();
    await trustStation(station);
    await station.setAccount("captain", "correct horse battery");
    cleanups.push(() => station.stop());

    const { code } = station.beginPairing();
    const pairRes = await httpsRequestRaw(
      station.port,
      "POST",
      "/pair",
      { "Content-Type": "application/json" },
      JSON.stringify({ code, name: "Test Watch" }),
    );
    expect(pairRes.status).toBe(200);
    const token = (JSON.parse(pairRes.text) as { token: string }).token;

    const signInRes = await httpsRequestRaw(
      station.port,
      "POST",
      "/sign-in",
      {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      JSON.stringify({ username: "captain", password: "correct horse battery" }),
    );
    expect(signInRes.status).toBe(200);
    const session = (JSON.parse(signInRes.text) as { session: string }).session;

    // 1. /api/companion/ptt -> onSay receives { audioTaint: true } -> Brain latches audioTaint!
    const pttRes = await httpsRequestRaw(
      station.port,
      "POST",
      "/api/companion/ptt",
      {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Session": session,
      },
      JSON.stringify({ text: "I live in Kyoto and prefer Rust", waitForReplyMs: 0 }),
    );
    expect(pttRes.status).toBe(202);
    await brain.whenIdle();

    expect(receivedSayOpts[0]?.audioTaint).toBe(true);
    const privacy = brain.getSessionPrivacyState();
    expect(privacy.audioTaint).toBe(true);
    expect(privacy.readOutsideText).toBe(true);
    expect(privacy.cloudEgressBlocked).toBe(true);
    expect(privacy.lanOwnerHandoffBlocked).toBe(true);

    // 2. /voice also propagates { audioTaint: true }!
    const voiceRes = await httpsRequestRaw(
      station.port,
      "POST",
      "/voice",
      {
        "Content-Type": "audio/wav",
        Authorization: `Bearer ${token}`,
        "X-Session": session,
      },
      makeFakeWav(250),
    );
    expect(voiceRes.status).toBe(202);
    await brain.whenIdle();
    expect(receivedSayOpts[1]?.audioTaint).toBe(true);

    // 3. Turn 2 local PC turn MUST NOT bypass Trust Ladder standing grant while audioTaint is latched!
    triggerWriteOnNextTurn = true;
    brain.send(`Please write a file to ${targetFile}`, { away: false });
    await brain.whenIdle();
    expect(writeToolInvoked).toBe(true);
    expect(askCalled).toBe(true);
    expect(existsSync(targetFile)).toBe(false);

    // 4. Archived turns carry audioTaint: true -> Dreaming 2.0 hard-blocks promotion!
    const archivedTurns = archive.latest(10);
    expect(archivedTurns.length).toBeGreaterThanOrEqual(1);
    const firstTurn = must(archivedTurns[0], "first archived turn");
    expect(firstTurn.audioTaint).toBe(true);
    expect(isCleanForDreamingPromotion(firstTurn)).toBe(false);

    const dreamer = new MemoryDreamer({
      memory,
      recall,
      archive,
      db: store,
    });
    const dreamReport = await dreamer.dream({
      enabled: true,
      localOnly: true,
      userAway: true,
      gameActive: false,
      conversationActive: false,
      idleMinutes: 30,
      minIdleMinutes: 15,
      idleSignal: "desktop",
      onAcPower: true,
      gpuTempC: 50,
      cpuThrottled: false,
      vramYielded: false,
    });
    expect(dreamReport.promotedTriples).toEqual([]);
    expect(dreamReport.skippedTaintedTurns).toBeGreaterThanOrEqual(1);

    // 5. MINOR-1: Learner.record() receives readOutsideText: true + provenanceClass: "outside_tainted" + reply: null
    expect(recordedTurns.length).toBeGreaterThanOrEqual(1);
    expect(recordedTurns[0]?.readOutsideText).toBe(true);
    expect(recordedTurns[0]?.provenanceClass).toBe("outside_tainted");
    expect(recordedTurns[0]?.reply).toBeNull();

    // 6. MINOR-4: omniAudio.wavBytes is scrubbed both in handsOff early-return AND finally!
    await config.update({ handsOff: true });
    const wavHandsOff = makeFakeWav(300);
    expect(wavHandsOff.some((b) => b !== 0)).toBe(true);
    brain.send("listen under handsOff", {
      omniAudio: { wavBytes: wavHandsOff, format: "wav", source: "mic-ptt" },
    });
    await brain.whenIdle();
    expect(wavHandsOff.every((b) => b === 0)).toBe(true);

    await config.update({ handsOff: false });
    const wavNormal = makeFakeWav(300);
    expect(wavNormal.some((b) => b !== 0)).toBe(true);
    brain.send("listen normally", {
      omniAudio: { wavBytes: wavNormal, format: "wav", source: "mic-ptt" },
    });
    await brain.whenIdle();
    expect(wavNormal.every((b) => b === 0)).toBe(true);
  });

  it("BLOCKER-2: live GET /assets/sample-2d-rig/rig.json passes strict validateRig2dManifest(bundled-internal) with zero legacy drift", async () => {
    const dir = await makeTempDir("p5-qa-b2-");
    const station = new Station({
      dir: join(dir, "station"),
      port: 0,
      mdns: false,
      localAddresses: () => ["127.0.0.1"],
      passwordCost: 1 << 14,
      onSay: () => true,
      onStop: () => undefined,
    });
    await station.start();
    await trustStation(station);
    cleanups.push(() => station.stop());

    const res = await httpsRequestRaw(station.port, "GET", "/assets/sample-2d-rig/rig.json");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.text) as Record<string, unknown>;

    const checked = validateRig2dManifest(body, { source: "bundled-internal" });
    expect(checked.ok, checked.ok ? "" : checked.errors.join("; ")).toBe(true);
    expect(validateRig2dManifest(body, { source: "third-party-anpack" }).ok).toBe(false);

    // Semantic alignment with rig2dSchema.ts (no legacy keys, periodSec instead of periodMs, warm/focused aligned)
    expect(body["version"]).toBeUndefined();
    expect(body["width"]).toBeUndefined();
    expect(body["height"]).toBeUndefined();
    expect(body["visemeAssets"]).toBeUndefined();
    expect(body["blinkEyeAsset"]).toBeUndefined();
    expect(body["moodOverlays"]).toBeUndefined();
    const exprs = body["expressions"] as Record<string, unknown>;
    expect(exprs["warm"]).toBe("layers/expr_excited.svg");
    expect(exprs["focused"]).toBe("layers/expr_smug.svg");
    const idleBob = body["idleBob"] as Record<string, unknown>;
    expect(typeof idleBob["periodSec"]).toBe("number");
    expect(idleBob["periodMs"]).toBeUndefined();
  });

  it("BLOCKER-3: Brain.grantCapability() & live safety.grant RPC refuse grant issuance under live handsOff or ANY active taint/away latch", async () => {
    const dir = await makeTempDir("p5-qa-b3-");
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({ handsOff: false });
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();
    const grants = new CapabilityGrantStore({ home: dir });

    let visuallyTainted = false;
    const brain = new Brain({
      config,
      memory,
      capabilityGrants: grants,
      desktop: {
        sight: {
          isVisuallyTainted: () => visuallyTainted,
          resetVisualTaint: () => {
            visuallyTainted = false;
          },
        } as never,
      } as never,
      environment: makeEnv(dir, workspace),
      engine: makeMockBrainEngine(),
      historyFile: join(dir, "history.json"),
      emit: () => undefined,
    });
    cleanups.push(() => brain.dispose());

    const grantReq = {
      tools: [TOOLS.writeFile],
      pathGlobs: [`${workspace}/**`],
      handsOff: false,
      audioTaint: false,
      visualTaint: false,
      readOutsideText: false,
      away: false,
    };

    // Clean baseline succeeds
    const baseline = brain.grantCapability(grantReq);
    expect(baseline.grantId).toBeTruthy();

    // 1. Live handsOff blocks grantCapability even if caller passes handsOff: false
    await config.update({ handsOff: true });
    expect(() => brain.grantCapability(grantReq)).toThrow(/hands-off/i);
    await config.update({ handsOff: false });

    // 2. Live visualTaint blocks grantCapability
    visuallyTainted = true;
    expect(() => brain.grantCapability(grantReq)).toThrow(/taint/i);
    visuallyTainted = false;

    // 3. Live audioTaint blocks grantCapability
    brain.send("voice turn", { audioTaint: true });
    await brain.whenIdle();
    expect(() => brain.grantCapability(grantReq)).toThrow(/taint/i);

    // 4. Live readOutsideText blocks grantCapability (even on non-scoped write grant)
    await brain.newConversation({ keepLoaded: true });
    brain.announce("external notice text", { outsideText: true });
    await brain.whenIdle();
    expect(() => brain.grantCapability(grantReq)).toThrow(/taint/i);

    // 5. Live away turn blocks grantCapability
    await brain.newConversation({ keepLoaded: true });
    brain.send("from phone", { away: true });
    await brain.whenIdle();
    expect(() => brain.grantCapability(grantReq)).toThrow(/away|remote/i);

    // 6. Server-side safety.grant RPC on live AstraDaemon rejects under live handsOff & attachedBrain taint latches
    const daemonDir = await makeTempDir("p5-qa-b3-daemon-");
    const daemon = new AstraDaemon({
      dataDirOverride: daemonDir,
      workspaceDirOverride: workspace,
      startIpcServer: false,
      skipBackgroundTimers: true,
      principal: "ipc:uid:1000",
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    await daemon.setHandsOff(false);

    const safetyGrant = must(daemon.getRegisteredRpcHandler("safety.grant"), "safety.grant RPC");
    const rpcCtx = { principal: "ipc:uid:1000" } as never;
    const rpcParams = {
      taskId: "t-rpc-guard",
      tools: [TOOLS.writeFile],
      pathGlobs: [`${workspace}/**`],
    };
    const okRes = (await safetyGrant(rpcParams, rpcCtx)) as { ok: boolean };
    expect(okRes.ok).toBe(true);

    // Enable handsOff on daemon -> safety.grant MUST refuse even though client omitted handsOff!
    await daemon.setHandsOff(true);
    await expect(Promise.resolve().then(() => safetyGrant(rpcParams, rpcCtx))).rejects.toThrow(
      /hands-off/i,
    );
    await daemon.setHandsOff(false);

    // Latch audioTaint, mcpTaint, contextPulseTaint, readOutsideText, turnAway on attachedBrain -> safety.grant refuses server-side!
    const daemonBrain = must(daemon.getBrain(), "daemonBrain") as unknown as {
      audioTaint: boolean;
      mcpTaint: boolean;
      contextPulseTaint: boolean;
      readOutsideText: boolean;
      turnAway: boolean;
    };
    for (const [flag, pattern] of [
      ["audioTaint", /taint/i],
      ["mcpTaint", /taint/i],
      ["contextPulseTaint", /taint/i],
      ["readOutsideText", /taint/i],
      ["turnAway", /away|remote/i],
    ] as const) {
      daemonBrain[flag] = true;
      await expect(Promise.resolve().then(() => safetyGrant(rpcParams, rpcCtx))).rejects.toThrow(
        pattern,
      );
      daemonBrain[flag] = false;
    }
  });

  it("BLOCKER-4 + BLOCKER-5 + MINOR-2: spoken hands-off wiring, ManagedLlamaServerBackend privacy wiring, and synchronous setHandsOff ordering", async () => {
    const mainSrc = await readFile(join(ROOT, "src", "main", "index.ts"), "utf8");
    const cloudSrc = await readFile(
      join(ROOT, "src", "daemon", "handlers", "cloudCascadeHandlers.ts"),
      "utf8",
    );

    // BLOCKER-4: createVoiceController receives voiceCommandHandlers.setHandsOff honoring screenLocked
    expect(mainSrc).toMatch(
      /voiceCommandHandlers:\s*\{\s*setHandsOff:\s*\(enabled\)\s*=>\s*\{[\s\S]*if\s*\(screenLocked\s*&&\s*!enabled\)\s*return;[\s\S]*setHandsOff\(enabled\)/,
    );

    // BLOCKER-5: ManagedLlamaServerBackend receives handsOff, isHandsOff, and dataDir in cloudCascadeHandlers.ts
    const opsSrc = await readFile(join(ROOT, "src/daemon/runtime/operations.ts"), "utf8");
    expect(cloudSrc).toContain("handsOff: deps.config.value.handsOff === true");
    expect(cloudSrc).toContain("isHandsOff: () => deps.config.value.handsOff === true");
    expect(cloudSrc).toContain("dataDir: deps.dataPath");
    expect(opsSrc).toContain('onPrivacyBoundary("hands-off")');
    expect(mainSrc).toContain('onPrivacyBoundary("screen-lock")');

    // MINOR-2: In main/index.ts setHandsOff(), station?.setHandsOff(off) & binaryAudioPlane?.setHandsOff(off)
    // run synchronously right after grantKillSwitch.onHandsOff(off) and BEFORE await vmcBridge & daemon/config update
    const fnStart = mainSrc.indexOf("async function setHandsOff(off: boolean)");
    const fnBody = mainSrc.slice(fnStart, fnStart + 2400);
    const idxGrant = fnBody.indexOf("grantKillSwitch.onHandsOff(off)");
    const idxStation = fnBody.indexOf("daemon?.getReach()?.station?.setHandsOff(off)");
    const idxBinary = fnBody.indexOf(
      "daemon?.getIpcServer()?.getBinaryAudioPlane()?.setHandsOff(off)",
    );
    const idxVmc = fnBody.indexOf("await vmcBridge?.setHandsOff(off)");
    const idxConfig = fnBody.indexOf("await config.update({ handsOff: off })");
    expect(idxGrant).toBeGreaterThan(-1);
    expect(idxStation).toBeGreaterThan(idxGrant);
    expect(idxBinary).toBeGreaterThan(idxGrant);
    expect(idxStation).toBeLessThan(idxVmc);
    expect(idxBinary).toBeLessThan(idxVmc);
    expect(idxVmc).toBeLessThan(idxConfig);

    // Live AstraDaemon.setHandsOff(true) invokes managedLlamaServer.onPrivacyBoundary("hands-off")
    const dir = await makeTempDir("p5-qa-b5-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const boundaryCalls: string[] = [];
    const fakeManaged = {
      onPrivacyBoundary: async (reason: string) => {
        boundaryCalls.push(reason);
      },
    };
    const origCloudCascade = (
      daemon as unknown as { cloudCascade: { getManagedLlamaServer: () => unknown } }
    ).cloudCascade;
    const origGet = origCloudCascade.getManagedLlamaServer;
    origCloudCascade.getManagedLlamaServer = () => fakeManaged;
    try {
      await daemon.setHandsOff(true);
      expect(boundaryCalls).toEqual(["hands-off"]);
    } finally {
      origCloudCascade.getManagedLlamaServer = origGet;
    }
  });

  it("BLOCKER-6: Direct Hands wired into AstraDaemon Brain, blocked under handsOff (zero ffmpeg spawn), and away-gated in permissions.ts", async () => {
    const dir = await makeTempDir("p5-qa-b6-");
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });

    // 1. Real AstraDaemon wires directHands into Brain
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: workspace,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const brain = daemon.getBrain() as unknown as { deps?: { directHands?: unknown } } | null;
    expect(brain?.deps?.directHands).toBeDefined();

    // 2. guarded() blocks ide_context, browser_tab, summarize_lecture under handsOff === true without invoking handlers or ffmpeg!
    const execSpy = vi.fn();
    let stepCount = 0;
    const host: ToolHost = {
      policy: () => ({
        workspace,
        home: dir,
        handsOff: true,
      }),
      memory: { list: () => [] } as never,
      recall: {} as never,
      step: () => {
        stepCount += 1;
        return stepCount;
      },
      activity: () => undefined,
      ask: async () => false,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      ran: () => undefined,
      signal: () => new AbortController().signal,
      userAddress: () => "Captain",
    };

    const directTools = createDirectHandTools(host, {
      ide: { workspace },
      browser: {},
      lecture: {
        baseDir: workspace,
        dataDir: dir,
        execFfmpeg: execSpy as never,
        transcribe: execSpy as never,
      },
    });

    const ideFn = must(directTools[TOOLS.ideContext], "ide_context");
    const tabFn = must(directTools[TOOLS.browserTab], "browser_tab");
    const lecFn = must(directTools[TOOLS.summarizeLecture], "summarize_lecture");
    const ideOut = await (ideFn.handler as (a: unknown) => Promise<string>)({});
    const tabOut = await (tabFn.handler as (a: unknown) => Promise<string>)({});
    const lecOut = await (lecFn.handler as (a: unknown) => Promise<string>)({
      path: join(workspace, "lecture.mp3"),
    });

    expect(ideOut).toMatch(/hands off/i);
    expect(tabOut).toMatch(/hands off/i);
    expect(lecOut).toMatch(/hands off/i);
    expect(execSpy).not.toHaveBeenCalled();

    // 3. permissions.ts gates ide_context and browser_tab when context.away === true
    const awayIde = await toolVerdict(TOOLS.ideContext, {}, { workspace, home: dir, away: true });
    const awayTab = await toolVerdict(TOOLS.browserTab, {}, { workspace, home: dir, away: true });
    expect(awayIde.decision).toBe("ask");
    expect(awayTab.decision).toBe("ask");
  });

  it("BLOCKER-7: buildVoiceStudioAnpack() & voice:studio-pack-build IPC refuse paths and symlinks inside sealed dataDir", async () => {
    const root = await makeTempDir("p5-qa-b7-");
    const sealedDataDir = join(root, "sealed-data");
    const outsideDir = join(root, "outside");
    await mkdir(sealedDataDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const insidePath = join(sealedDataDir, "evil.anpack");
    const symlinkEscape = join(outsideDir, "link-to-data");
    await symlink(sealedDataDir, symlinkEscape);
    const symlinkTarget = join(symlinkEscape, "sneaky.anpack");

    const baseOpts = {
      id: "test-voice-pack",
      name: "Test Voice Pack",
      author: "Owner",
      license: "MIT",
      targetEngine: "pocket-tts" as const,
      consent: validConsent(),
      dataDir: sealedDataDir,
    };

    // Core builder refuses direct dataDir, subdir inside dataDir, and symlink into dataDir
    await expect(buildVoiceStudioAnpack({ ...baseOpts, packDir: sealedDataDir })).rejects.toThrow(
      /sealed data folder|dataDir/i,
    );
    await expect(buildVoiceStudioAnpack({ ...baseOpts, packDir: insidePath })).rejects.toThrow(
      /sealed data folder|dataDir/i,
    );
    await expect(buildVoiceStudioAnpack({ ...baseOpts, packDir: symlinkTarget })).rejects.toThrow(
      /sealed data folder|dataDir|symlink/i,
    );
    expect(existsSync(insidePath)).toBe(false);
    expect(existsSync(join(sealedDataDir, "sneaky.anpack"))).toBe(false);

    // IPC handler refuses BEFORE invoking deps.buildVoiceStudioPack!
    const buildOverrideSpy = vi.fn();
    const config = new ConfigStore(join(root, "cfg.json"));
    await config.load();
    registerVoiceHardwareIpc({
      config,
      assertSettingsWindow: () => undefined,
      assertDataUnlocked: () => undefined,
      settingsView: () => ({}) as never,
      reach: () => null,
      getStationAccountAtRest: () => null,
      rereadStationAccount: async () => undefined,
      clearResetAsked: () => undefined,
      dataDir: () => sealedDataDir,
      buildVoiceStudioPack: buildOverrideSpy,
    });
    const bus = electronBus();
    const buildHandler = must(
      bus.invokeHandlers.get(NATIVE_VOICE_IPC_CHANNELS.voiceStudioPackBuild),
      "voiceStudioPackBuild handler",
    );
    const fakeEv = { sender: { id: 1 } as unknown as StandInWebContents };

    const resInside = (await buildHandler(fakeEv, { ...baseOpts, packDir: insidePath })) as {
      ok: boolean;
      violations: string[];
    };
    expect(resInside.ok).toBe(false);
    expect(resInside.violations.join(" ")).toMatch(/sealed data folder|dataDir/i);

    const resLink = (await buildHandler(fakeEv, { ...baseOpts, packDir: symlinkTarget })) as {
      ok: boolean;
      violations: string[];
    };
    expect(resLink.ok).toBe(false);
    expect(buildOverrideSpy).not.toHaveBeenCalled();
  });

  it("MINOR-3 + MINOR-5 + MINOR-6 + MINOR-7 + MINOR-8: lazy LiveAcousticEventLoop, unlock guards, attached dreaming exclusion scrub, gitignore & UI polish", async () => {
    // 1. MINOR-3: LiveAcousticEventLoop stays null at idle boot (0 RSS), starts lazily on toggle, stops cleanly, refuses under handsOff
    const dir = await makeTempDir("p5-qa-m3-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    expect(daemon.getAcousticEventLoop()).toBeNull();
    expect(daemon.getAcousticClassifierStatus().enabled).toBe(false);

    // Default handsOff refuses enabling; clearing handsOff allows lazy instantiation + start
    await daemon.setHandsOff(true);
    await expect(daemon.setAcousticClassifierEnabled(true)).rejects.toThrow(/Hands-Off/i);

    await daemon.setHandsOff(false);
    const enabledStatus = await daemon.setAcousticClassifierEnabled(true);
    expect(enabledStatus.enabled).toBe(true);
    expect(enabledStatus.narrowedOnly).toBe(true);
    expect(daemon.getAcousticEventLoop()?.isRunning?.()).toBe(true);

    // Disable stops and frees loop
    const disabledStatus = await daemon.setAcousticClassifierEnabled(false);
    expect(disabledStatus.enabled).toBe(false);
    expect(daemon.getAcousticEventLoop()).toBeNull();

    // 2. MINOR-5: assertDataUnlocked up front on windowsAgent:set-connector-approval, settings:clear-screen-timeline, settings:run-dreaming
    const m5Dir = await makeTempDir("p5-qa-m5-");
    const config = new ConfigStore(join(m5Dir, "m5-cfg.json"));
    await config.load();
    const assertLocked = (label: string): void => {
      throw new Error(`VAULT_LOCKED:${label}`);
    };
    registerMissionRecoveryIpc({
      config,
      assertSettingsWindow: () => undefined,
      assertDataUnlocked: assertLocked,
      getSettingsWindow: () => null,
      settingsView: () => ({}) as never,
      sendWindowsAgentStatus: () => undefined,
    });
    registerConnectorsSyncIpc({
      config,
      assertSettingsWindow: () => undefined,
      assertDataUnlocked: assertLocked,
      isDataLocked: () => true,
      settingsView: () => ({}) as never,
      connectorsViewNow: () => [],
      syncStatusViewNow: () => ({}) as never,
      connectorManager: () => null,
      memoryStore: () => null,
      runDreamingNow: async () => ({}) as never,
    });
    const bus = electronBus();
    const fakeEv = { sender: { id: 1 } as unknown as StandInWebContents };
    await expect(
      must(
        bus.invokeHandlers.get("windowsAgent:set-connector-approval"),
        "windowsAgent:set-connector-approval",
      )(fakeEv, { connectorId: "c1", approved: true }),
    ).rejects.toThrow(/VAULT_LOCKED/);
    await expect(
      must(bus.invokeHandlers.get("settings:clear-screen-timeline"), "clear-screen-timeline")(
        fakeEv,
      ),
    ).rejects.toThrow(/VAULT_LOCKED/);
    await expect(
      must(bus.invokeHandlers.get("settings:run-dreaming"), "run-dreaming")(fakeEv),
    ).rejects.toThrow(/VAULT_LOCKED/);

    // 3. MINOR-6: dreaming.journal.forget / restore RPCs scrub excluded memories & attach liveMemoryText
    const mem = must(daemon.getMemoryStore(), "daemon memoryStore");
    const savedExcluded = await mem.save({
      kind: "fact",
      text: "Working on https://secret-project.example/omega",
      provenanceClass: "owner_direct",
    });
    const exclusion = new ExclusionPolicy({
      urls: ["secret-project.example"],
    });
    mem.setExclusionPolicy(exclusion);
    await mem.invalidateFact(savedExcluded.memory.id, {
      setAside: { by: "dreaming", how: "actr_decay", causeId: "actr_decay" },
    });
    const savedNormal = await mem.save({
      kind: "fact",
      text: "Prefers TypeScript strict mode",
      provenanceClass: "owner_direct",
    });
    await mem.invalidateFact(savedNormal.memory.id, {
      setAside: { by: "dreaming", how: "actr_decay", causeId: "actr_decay" },
    });
    const dreamer = must(daemon.getMemoryDreamer(), "daemon memoryDreamer");
    const excludedEntry = dreamer.getJournal().record({
      kind: "archive_decay",
      memoryId: savedExcluded.memory.id,
      subject: "owner",
      field: "project",
      value: "secret-project omega",
      summary: "Archived secret-project omega",
    });
    const normalEntry = dreamer.getJournal().record({
      kind: "archive_decay",
      memoryId: savedNormal.memory.id,
      subject: "owner",
      field: "language",
      value: "TypeScript",
      summary: "Archived TypeScript preference",
    });
    const restoreRpc = must(
      daemon.getRegisteredRpcHandler("dreaming.journal.restore"),
      "dreaming.journal.restore",
    );
    const restoreExcludedRes = (await restoreRpc(
      { entryId: excludedEntry.id },
      { principal: "ipc:uid:1000" } as never,
    )) as {
      ok: boolean;
      entry: { summary: string; value: string | null; liveMemoryText: string | null };
    };
    expect(restoreExcludedRes.ok).toBe(true);
    expect(restoreExcludedRes.entry.summary).toBe("Excluded memory");
    expect(restoreExcludedRes.entry.value).toBeNull();
    expect(restoreExcludedRes.entry.liveMemoryText).toBeNull();

    const restoreNormalRes = (await restoreRpc(
      { entryId: normalEntry.id },
      { principal: "ipc:uid:1000" } as never,
    )) as {
      ok: boolean;
      entry: { summary: string; liveMemoryText: string | null };
    };
    expect(restoreNormalRes.ok).toBe(true);
    expect(restoreNormalRes.entry.liveMemoryText).toBe("Prefers TypeScript strict mode");

    const forgetRpc = must(
      daemon.getRegisteredRpcHandler("dreaming.journal.forget"),
      "dreaming.journal.forget",
    );
    const forgetRes = (await forgetRpc(
      { entryId: normalEntry.id },
      { principal: "ipc:uid:1000" } as never,
    )) as {
      ok: boolean;
      entry: { summary: string; value: string | null; liveMemoryText: string | null };
    };
    expect(forgetRes.ok).toBe(true);
    expect(forgetRes.entry.value).toBeNull();
    expect(forgetRes.entry.liveMemoryText).toBeNull();

    // 4. MINOR-7 & MINOR-8 static verification
    const gitignore = await readFile(join(ROOT, ".gitignore"), "utf8");
    expect(gitignore).toContain("hands/astra-wasm-host/target/");

    const djPanel = await readFile(
      join(ROOT, "src", "renderer", "src", "settings", "dreamingJournalPanel.ts"),
      "utf8",
    );
    expect(djPanel).not.toContain("No Dreaming 2.0 entries recorded yet.");

    const vsPanel = await readFile(
      join(ROOT, "src", "renderer", "src", "settings", "voiceStudioPanel.ts"),
      "utf8",
    );
    expect(vsPanel).toContain("voice-studio-field");
    expect(vsPanel).toContain("I confirm explicit speaker permission to package this voice.");

    const settingsCss = await readFile(join(ROOT, "src", "renderer", "src", "settings.css"), "utf8");
    expect(settingsCss).toContain(".voice-studio-field");
    // One rule styles every list to choose from, `#inf-provider` and `#wiz-brain-select` too.
    expect(settingsCss).toMatch(/^:is\(select, [^{]+\{[^}]*background-color: var\(--field\);/m);

    const styleCss = await readFile(join(ROOT, "src", "renderer", "src", "style.css"), "utf8");
    expect(styleCss).toContain("bottom: calc(var(--over-her) + var(--ask-room));");
  });
});
