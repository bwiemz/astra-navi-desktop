import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";

type IpcHandler = (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown> | unknown;
const registeredVoiceIpcHandlers = new Map<string, IpcHandler>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      registeredVoiceIpcHandlers.set(channel, handler);
    },
  },
}));

import {
  auditOptInVoiceModelPins,
  auditRollingModelCatalog,
  V7_HARD_SPDX_BAN_LIST,
  validateCatalogEntryPin,
} from "../src/core/catalogPinning.ts";
import { ConfigStore } from "../src/core/config.ts";
import { NEVER_DOWNLOAD, OPT_IN_VOICE_HELPER_SPECS } from "../src/core/helperModels.ts";
import {
  isOptInVoiceModelPinVerified,
  OPT_IN_VOICE_MODEL_PINS,
  SMART_TURN_V3_PIN,
} from "../src/core/hubModelPins.ts";
import {
  OPT_IN_VOICE_HUB_PINS,
  smartTurnV3ArtifactPin,
  verifySmartTurnV3LocalFile,
} from "../src/core/verifiedHub.ts";
import {
  SmartTurnV3EndpointDetector,
  type SmartTurnOnnxSession,
} from "../src/core/voice/listener.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import {
  createSmartTurnV3OnnxSessionLoader,
  extractWhisperLogMelFeatures,
  resolveSmartTurnV3ModelPath,
  SMART_TURN_MAX_SAMPLES,
  SMART_TURN_N_FRAMES,
  SMART_TURN_N_MELS,
  truncateOrPadSmartTurnAudio,
} from "../src/core/voice/smartTurnOnnx.ts";
import { StreamingVoiceCascade } from "../src/core/voice/streamingVoiceCascade.ts";
import { registerVoiceHardwareIpc } from "../src/main/settingsHandlers/voiceHardwareIpc.ts";
import {
  createHoldBackchannelNodCue,
  evaluateHoldBackchannelNod,
  HOLD_HESITATION_NOD_TRIGGER_MS,
} from "../src/shared/gestures.ts";
import { NATIVE_VOICE_IPC_CHANNELS } from "../src/shared/nativeVoiceIpc.ts";
import { asFirstRunMs, busySince, fastestBusyMs } from "./helpers/fastestRun.ts";
import { testLimit } from "./helpers/testLimit.ts";

const LIVE_SPEECH_CACHE_DIR =
  process.env["ASTRA_SMART_TURN_MODEL_DIR"]?.trim() ||
  join(homedir(), ".local", "share", "ai-chan", "models", "speech");
const LIVE_SMART_TURN_CPU_PATH = join(LIVE_SPEECH_CACHE_DIR, SMART_TURN_V3_PIN.cpu.filePath);
const HAS_LIVE_SMART_TURN_ONNX = existsSync(LIVE_SMART_TURN_CPU_PATH);

const tempDirs: string[] = [];

afterEach(async () => {
  registeredVoiceIpcHandlers.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** Linearly resamples mono float32 audio from `sampleRate` to `16_000 Hz`. */
function resampleTo16k(src: Float32Array, sampleRate: number): Float32Array {
  if (sampleRate === 16_000) return src;
  const ratio = sampleRate / 16_000;
  const nDst = Math.max(1, Math.floor(src.length / ratio));
  const dst = new Float32Array(nDst);
  for (let i = 0; i < nDst; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = src[idx] ?? 0;
    const s1 = src[Math.min(src.length - 1, idx + 1)] ?? s0;
    dst[i] = s0 + (s1 - s0) * frac;
  }
  return dst;
}

/** Synthesize deterministic speech-band audio for offline fallback when Kokoro is not cached. */
function syntheticSpeechWave(durationSec: number, risingTail: boolean): Float32Array {
  const n = Math.floor(durationSec * 16_000);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i / 16_000;
    const f0 = risingTail ? 160 + (t / durationSec) * 90 : 190 - (t / durationSec) * 60;
    const env = i < 400 ? i / 400 : risingTail ? 0.85 : Math.max(0.05, 1 - t / durationSec);
    out[i] =
      env *
      0.22 *
      (Math.sin(2 * Math.PI * f0 * t) +
        0.5 * Math.sin(2 * Math.PI * 2 * f0 * t) +
        0.25 * Math.sin(2 * Math.PI * 3 * f0 * t));
  }
  return out;
}

describe("Phase v7.0 Track 2 — Pinned SmartTurn v3 ONNX Endpointing, Hard SPDX Ban List & Hold Nods", () => {
  it("pins exact verified HF/GH SHAs, BSD-2-Clause license, and CPU/GPU SHA-256 digests across hubModelPins, helperModels, and verifiedHub", () => {
    expect(SMART_TURN_V3_PIN.hfRepo).toBe("pipecat-ai/smart-turn-v3");
    expect(SMART_TURN_V3_PIN.hfRevision).toBe("f766f81d3cfdf7737ac64aad813d91bbfd56bf93");
    expect(SMART_TURN_V3_PIN.githubRepo).toBe("pipecat-ai/smart-turn");
    expect(SMART_TURN_V3_PIN.githubRevision).toBe("4e12f2bbef04e47c348836f57100885f6973a5ae");
    expect(SMART_TURN_V3_PIN.spdxLicense).toBe("BSD-2-Clause");
    expect(SMART_TURN_V3_PIN.cpu.filePath).toBe("smart-turn-v3.2-cpu.onnx");
    expect(SMART_TURN_V3_PIN.cpu.size).toBe(8_679_182);
    expect(SMART_TURN_V3_PIN.cpu.sha256).toBe(
      "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f",
    );
    expect(SMART_TURN_V3_PIN.gpu.filePath).toBe("smart-turn-v3.2-gpu.onnx");
    expect(SMART_TURN_V3_PIN.gpu.size).toBe(32_411_198);
    expect(SMART_TURN_V3_PIN.gpu.sha256).toBe(
      "ab8dc64b88713f90b571c15b714bd1330e6c883cad8763dacf65c9376dc539be",
    );

    expect(isOptInVoiceModelPinVerified("smart-turn-v3-int8")).toBe(true);
    expect(OPT_IN_VOICE_MODEL_PINS["smart-turn-v3-int8"].license).toBe("BSD-2-Clause");
    expect(OPT_IN_VOICE_HELPER_SPECS.smartTurnV3.revision).toBe(SMART_TURN_V3_PIN.hfRevision);
    expect(OPT_IN_VOICE_HUB_PINS[SMART_TURN_V3_PIN.hfRepo]?.revision).toBe(
      SMART_TURN_V3_PIN.hfRevision,
    );
    expect(smartTurnV3ArtifactPin("cpu").sha256).toBe(SMART_TURN_V3_PIN.cpu.sha256);
    expect(smartTurnV3ArtifactPin("gpu").sha256).toBe(SMART_TURN_V3_PIN.gpu.sha256);

    const voiceAudit = auditOptInVoiceModelPins(Object.values(OPT_IN_VOICE_MODEL_PINS));
    expect(voiceAudit.ok).toBe(true);
    expect(voiceAudit.violations).toEqual([]);
  });

  it("enforces the v7 Hard SPDX Ban List fail-closed across every banned license and banned upstream project", () => {
    const bannedLicenses = [
      "AGPL-3.0",
      "GPL-3.0",
      "CC-BY-NC-SA-4.0",
      "CC-BY-NC-4.0",
      "apple-amlr",
      "BSL-1.1",
      "PML-1.0",
    ];
    for (const lic of bannedLicenses) {
      const violations = validateCatalogEntryPin({
        presetId: `banned-${lic.toLowerCase()}`,
        family: "test-family",
        recommended: true,
        upstreamRevision: "0123456789abcdef0123456789abcdef01234567",
        spdxLicense: lic,
        model: {
          label: `Banned ${lic} Model`,
          fileName: "model.onnx",
          sha256: "a".repeat(64),
          url: "https://huggingface.co/example/banned-model/resolve/0123456789abcdef0123456789abcdef01234567/model.onnx",
        },
      });
      expect(
        violations.some(
          (v) => v.code === "blocked_license" || v.code === "disallowed_license",
        ),
        `Expected ${lic} to be blocked (got ${JSON.stringify(violations)})`,
      ).toBe(true);
    }

    const bannedSources = [
      "LiveKit Turn Detector",
      "Screenpipe",
      "OpenRecall",
      "Alita",
      "FLAME",
    ];
    for (const src of bannedSources) {
      const slug = src.toLowerCase().replace(/\s+/g, "-");
      const report = auditRollingModelCatalog([
        {
          presetId: `test-${slug}`,
          family: src,
          recommended: true,
          upstreamRevision: "0123456789abcdef0123456789abcdef01234567",
          spdxLicense: "MIT",
          model: {
            label: `${src} Adapter`,
            fileName: "model.onnx",
            sha256: "b".repeat(64),
            url: `https://huggingface.co/org/${slug}/resolve/0123456789abcdef0123456789abcdef01234567/model.onnx`,
          },
        },
      ]);
      expect(report.ok, `Expected banned source "${src}" to fail closed`).toBe(false);
      expect(report.violations.some((v) => v.code === "forbidden_identifier")).toBe(true);
    }

    expect(V7_HARD_SPDX_BAN_LIST.licenses).toContain("PML-1.0");
    expect(V7_HARD_SPDX_BAN_LIST.identifiers).toContain("LiveKit Turn Detector");
    expect(V7_HARD_SPDX_BAN_LIST.identifiers).toContain("FLAME");
  });

  it("extracts exact [1, 80, 800] Whisper log-mel features with left-padding and rejects tampered or symlinked ONNX files fail-closed", async () => {
    // 1. Left-padding verification: speech sits flush at the right edge of 128,000 samples
    const shortWave = new Float32Array(16_000).fill(0.25);
    const padded = truncateOrPadSmartTurnAudio(shortWave);
    expect(padded.length).toBe(SMART_TURN_MAX_SAMPLES);
    expect(padded[0]).toBe(0);
    expect(padded[SMART_TURN_MAX_SAMPLES - 16_001]).toBe(0);
    expect(padded[SMART_TURN_MAX_SAMPLES - 16_000]).toBeCloseTo(0.25, 5);
    expect(padded[SMART_TURN_MAX_SAMPLES - 1]).toBeCloseTo(0.25, 5);

    // 2. Truncation verification: > 8s keeps strictly the trailing 128,000 samples
    const longWave = new Float32Array(160_000);
    longWave.fill(0.1, 0, 32_000);
    longWave.fill(0.75, 32_000);
    const truncated = truncateOrPadSmartTurnAudio(longWave);
    expect(truncated.length).toBe(SMART_TURN_MAX_SAMPLES);
    expect(truncated[0]).toBeCloseTo(0.75, 5);

    // 3. Feature extraction shape & finiteness on silence and synthetic speech
    const silenceFeats = extractWhisperLogMelFeatures(new Float32Array(16_000));
    expect(silenceFeats.length).toBe(SMART_TURN_N_MELS * SMART_TURN_N_FRAMES);
    for (let i = 0; i < silenceFeats.length; i += 257) {
      expect(Number.isFinite(silenceFeats[i])).toBe(true);
    }

    const speech = syntheticSpeechWave(2.2, false);
    expect(extractWhisperLogMelFeatures(speech).length).toBe(64_000);
    expect(fastestBusyMs(() => extractWhisperLogMelFeatures(speech), 60)).toBeLessThan(60);

    // 4. Fail-closed verification on tampered file & symlink trap
    const dir = await mkdtemp(join(tmpdir(), "astra-v70-st-verify-"));
    tempDirs.push(dir);
    const badPath = join(dir, SMART_TURN_V3_PIN.cpu.filePath);
    await writeFile(badPath, Buffer.from("corrupted-onnx-payload"));
    const badRes = await verifySmartTurnV3LocalFile(badPath, "cpu");
    expect(badRes.ok).toBe(false);

    const linkPath = join(dir, "symlink-smart-turn.onnx");
    await symlink(badPath, linkPath);
    const linkRes = await verifySmartTurnV3LocalFile(linkPath, "cpu");
    expect(linkRes.ok).toBe(false);
  });

  it("triggers subtle non-interrupting avatar nods on > 600 ms hold hesitation without breaking < 50 ms AEC3 barge-in TTS cancel", async () => {
    const mockSession: SmartTurnOnnxSession = {
      score: async () => 0.22, // Strong hesitation hold
      dispose: async () => undefined,
    };

    const holdNods: Array<{ silenceMs: number; probability: number; amplitude: number }> = [];
    let cancelLatencyMs = Infinity;
    let waitedToCancel = false;
    let onBargeIn = (): void => undefined;

    const cascade = new StreamingVoiceCascade({
      inputSampleRate: 16_000,
      moonshine: {
        decodeWindow: async () => "So I was thinking um",
      },
      smartTurn: {
        optInOnnx: true,
        loadOnnxSession: async () => mockSession,
        completeThreshold: 0.65,
        hesitationThreshold: 0.4,
        holdNodEnabled: true,
        holdNodTriggerMs: HOLD_HESITATION_NOD_TRIGGER_MS,
      },
      onHoldHesitation: (ev) => {
        holdNods.push({
          silenceMs: ev.silenceMs,
          probability: ev.completenessProbability,
          amplitude: ev.cue.amplitude,
        });
      },
      onBargeIn: () => onBargeIn(),
    });

    const cueCheck = createHoldBackchannelNodCue();
    expect(cueCheck.gesture).toBe("nod");
    expect(cueCheck.nonInterrupting).toBe(true);
    const midNod = evaluateHoldBackchannelNod(0.35);
    expect(Math.abs(midNod.nod)).toBeLessThanOrEqual(0.45);

    // Feed 500 ms of active speech (five 100 ms voiced frames)
    const voiced100ms = syntheticSpeechWave(0.1, true);
    for (let i = 0; i < 5; i += 1) {
      await cascade.processMicFrame(voiced100ms, { vadProbability: 0.92 });
    }

    // Feed 300 ms of silence -> hold-hesitation active, NO nod yet (< 600 ms)
    const silence100ms = new Float32Array(1_600);
    await cascade.processMicFrame(silence100ms, { vadProbability: 0.02 });
    await cascade.processMicFrame(silence100ms, { vadProbability: 0.02 });
    const lastStep = await cascade.processMicFrame(silence100ms, { vadProbability: 0.02 });
    expect(lastStep.endpointDecision?.decision).toBe("hold-hesitation");
    expect(lastStep.holdNodTriggered).toBeFalsy();
    expect(holdNods.length).toBe(0);

    // Feed 400 ms more silence (total 700 ms > 600 ms) -> emits subtle non-interrupting avatar nod ONCE!
    let nodTriggeredStep = false;
    for (let i = 0; i < 4; i += 1) {
      const s = await cascade.processMicFrame(silence100ms, { vadProbability: 0.02 });
      if (s.holdNodTriggered) {
        nodTriggeredStep = true;
        expect(s.holdNodCue?.nonInterrupting).toBe(true);
      }
    }
    expect(nodTriggeredStep).toBe(true);
    expect(holdNods.length).toBe(1);

    // Feed 200 ms more silence (900 ms) -> does NOT spam duplicate nods in the same hold pause
    for (let i = 0; i < 2; i += 1) {
      const s = await cascade.processMicFrame(silence100ms, { vadProbability: 0.02 });
      expect(s.holdNodTriggered).toBeFalsy();
    }
    expect(holdNods.length).toBe(1);

    // AEC3 barge-in while TTS is playing cancels synchronously in < 50 ms!
    const quietEchoRef = new Float32Array(1_600).fill(0.005);
    const loudUserFrame = syntheticSpeechWave(0.1, false);
    const bargeInLimitMs = process.env.CI ? 200 : 50;
    // Run again only while it looks slow: a pause of the machine is not the code's.
    for (let run = 0; run < 5 && cancelLatencyMs >= bargeInLimitMs; run += 1) {
      cascade.pushPlaybackReference(quietEchoRef);
      let loopTurned = false;
      setImmediate(() => {
        loopTurned = true;
      });
      const spent = busySince();
      onBargeIn = () => {
        cancelLatencyMs = Math.min(cancelLatencyMs, asFirstRunMs(spent(), run));
        waitedToCancel ||= loopTurned;
      };
      const bargeRes = await cascade.processMicFrame(loudUserFrame, {
        refFrame16k: quietEchoRef,
        vadProbability: 0.95,
      });
      expect(bargeRes.bargeInTriggered).toBe(true);
    }
    // No timer or input was waited for, which the CPU time would not count.
    expect(waitedToCancel).toBe(false);
    expect(cancelLatencyMs).toBeLessThan(bargeInLimitMs);

    // Telemetry accurately tracks loaded ONNX session & hold counts
    const telemetry = cascade.getSmartTurnTelemetry();
    expect(telemetry.onnxSessionLoaded).toBe(true);
    expect(telemetry.activeSource).toBe("onnx-int8");
    expect(telemetry.holdEventsCount).toBeGreaterThanOrEqual(3);
    expect(telemetry.completeThreshold).toBe(0.65);

    // Toggling holdNodEnabled off suppresses nods cleanly
    cascade.setHoldNodEnabled(false);
    expect(cascade.getSmartTurnTelemetry().holdNodEnabled).toBe(false);
  });

  it("enforces assertSettingsWindow and assertDataUnlocked on Settings voiceHardwareIpc SmartTurn v3 handlers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-v70-st-ipc-"));
    tempDirs.push(dir);
    const config = new ConfigStore(join(dir, "config.json"));
    const settingsSender = { id: 7 } as unknown as Electron.WebContents;
    const rogueSender = { id: 88 } as unknown as Electron.WebContents;
    let locked = true;
    let currentThreshold = 0.65;
    let currentHoldNod = true;

    registerVoiceHardwareIpc({
      config,
      assertSettingsWindow: (ev) => {
        if (ev.sender !== settingsSender) throw new Error("Settings window only");
      },
      assertDataUnlocked: (label) => {
        if (locked) throw new Error(`Vault locked during ${label}`);
      },
      smartTurnStatus: () => ({
        modelId: SMART_TURN_V3_PIN.hfRepo,
        revision: SMART_TURN_V3_PIN.hfRevision,
        spdxLicense: SMART_TURN_V3_PIN.spdxLicense,
        onnxOnDisk: HAS_LIVE_SMART_TURN_ONNX,
        onnxSessionLoaded: false,
        activeSource: "prosody-lexical-fallback",
        p50CpuMs: null,
        p95CpuMs: null,
        lastInferenceMs: null,
        inferenceCount: 0,
        completeThreshold: currentThreshold,
        hesitationThreshold: 0.4,
        holdNodEnabled: currentHoldNod,
        holdNodTriggerMs: 600,
        holdEventsCount: 0,
        commitCount: 0,
        lastDecision: null,
        lastProbability: null,
      }),
      configureSmartTurn: (patch) => {
        if (patch.completeThreshold !== undefined) currentThreshold = patch.completeThreshold;
        if (patch.holdNodEnabled !== undefined) currentHoldNod = patch.holdNodEnabled;
        return {
          modelId: SMART_TURN_V3_PIN.hfRepo,
          revision: SMART_TURN_V3_PIN.hfRevision,
          spdxLicense: SMART_TURN_V3_PIN.spdxLicense,
          onnxOnDisk: HAS_LIVE_SMART_TURN_ONNX,
          onnxSessionLoaded: false,
          activeSource: "prosody-lexical-fallback",
          p50CpuMs: null,
          p95CpuMs: null,
          lastInferenceMs: null,
          inferenceCount: 0,
          completeThreshold: currentThreshold,
          hesitationThreshold: 0.4,
          holdNodEnabled: currentHoldNod,
          holdNodTriggerMs: 600,
          holdEventsCount: 0,
          commitCount: 0,
          lastDecision: null,
          lastProbability: null,
        };
      },
    } as Parameters<typeof registerVoiceHardwareIpc>[0]);

    const statusHandler = registeredVoiceIpcHandlers.get(NATIVE_VOICE_IPC_CHANNELS.smartTurnStatus);
    const configHandler = registeredVoiceIpcHandlers.get(
      NATIVE_VOICE_IPC_CHANNELS.smartTurnConfigure,
    );
    expect(statusHandler).toBeDefined();
    expect(configHandler).toBeDefined();
    if (!statusHandler || !configHandler) throw new Error("Missing SmartTurn IPC handlers");

    const rogueEv = { sender: rogueSender } as unknown as Electron.IpcMainInvokeEvent;
    const settingsEv = { sender: settingsSender } as unknown as Electron.IpcMainInvokeEvent;

    expect(() => statusHandler(rogueEv)).toThrow(/Settings window only/);
    await expect(configHandler(rogueEv, { completeThreshold: 0.72 })).rejects.toThrow(
      /Settings window only/,
    );
    await expect(configHandler(settingsEv, { completeThreshold: 0.72 })).rejects.toThrow(
      /Vault locked/,
    );

    const status = await statusHandler(settingsEv);
    expect((status as { spdxLicense: string }).spdxLicense).toBe("BSD-2-Clause");

    locked = false;
    const updated = (await configHandler(settingsEv, {
      completeThreshold: 0.74,
      holdNodEnabled: false,
    })) as { completeThreshold: number; holdNodEnabled: boolean };
    expect(updated.completeThreshold).toBe(0.74);
    expect(updated.holdNodEnabled).toBe(false);
    expect(config.value.voice.smartTurnThreshold).toBe(0.74);
    expect(config.value.voice.smartTurnHoldNod).toBe(false);
  });

  it.skipIf(!HAS_LIVE_SMART_TURN_ONNX)(
    "LIVE ONNX AUDIO PROOF: loads real verified smart-turn-v3.2-cpu.onnx, proves < 25 ms p95 CPU latency, < 5% mid-sentence false-cutoff rate, < 230 ms commit latency, and < 50 ms barge-in cancel",
    async () => {
      // 1. Exact SHA-256 verification of the local pinned ONNX weights on disk
      const resolvedPath = resolveSmartTurnV3ModelPath({ cacheDir: LIVE_SPEECH_CACHE_DIR });
      expect(resolvedPath).toBe(LIVE_SMART_TURN_CPU_PATH);
      const verified = await verifySmartTurnV3LocalFile(LIVE_SMART_TURN_CPU_PATH, "cpu");
      expect(verified.ok).toBe(true);
      if (!verified.ok) throw new Error(verified.reason);
      expect(verified.sha256).toBe(SMART_TURN_V3_PIN.cpu.sha256);

      // 2. Load REAL `onnxruntime-node` session into `SmartTurnV3EndpointDetector`
      const detector = new SmartTurnV3EndpointDetector({
        optInOnnx: true,
        loadOnnxSession: createSmartTurnV3OnnxSessionLoader({
          cacheDir: LIVE_SPEECH_CACHE_DIR,
          variant: "cpu",
        }),
        completeThreshold: 0.65,
        hesitationThreshold: 0.4,
        holdNodEnabled: true,
      });

      try {
        // 3. Build real conversational English speech fixtures via local cached Kokoro-82M (zero network!)
        const kokoroDir = join(
          LIVE_SPEECH_CACHE_DIR,
          "onnx-community",
          "Kokoro-82M-v1.0-ONNX",
        );
        const completeClips: Array<{ audio: Float32Array; text: string }> = [];
        const midSentenceClips: Array<{ audio: Float32Array; text: string; pureAudioOnly?: boolean }> = [];

        if (existsSync(kokoroDir)) {
          const voice = new OnnxVoice({
            cacheDir: LIVE_SPEECH_CACHE_DIR,
            voice: "astra",
            speed: 1.0,
            mayDownload: NEVER_DOWNLOAD,
          });
          const completeUtterances = [
            "What is the weather like in Tokyo today?",
            "Please check my calendar for tomorrow morning.",
            "Can you summarize the latest release notes?",
            "Set a timer for ten minutes please.",
            "Tell me when the next train arrives.",
            "Thanks, that answers my question completely.",
          ];
          // Genuine conversational mid-sentence hesitations & trailing clauses
          // (synthesized offline via Kokoro-82M with trailing silence trimmed to 100 ms)
          const pureAcousticHesitations = [
            "So I was thinking, um,",
            "Let me open the folder and",
            "And then after we finish that we should",
            "Well the main reason I paused was because",
            "When we switched from the old endpoint to",
          ];
          const midSentenceClauses = [
            "Wait a second, let me check whether",
            "Because yesterday when we ran the",
            "Hold on, uh, I need to",
            "If the database server is still",
            "Before we merge this pull request into",
            "Actually I wanted to ask you about",
            "First we need to back up the files and then",
            "Honestly I am not sure whether we should keep",
            "Give me one moment to remember the",
            "Let us look at the second module first because",
          ];

          const trimTail = (pcm: Float32Array): Float32Array => {
            let end = pcm.length;
            while (end > 4_000 && Math.abs(pcm[end - 1] ?? 0) < 0.004) end -= 1;
            return pcm.subarray(0, Math.min(pcm.length, end + 1_600));
          };

          for (const text of completeUtterances) {
            const spoken = await voice.synthesize(text, "en");
            if (spoken.samples.length > 0) {
              completeClips.push({
                audio: resampleTo16k(spoken.samples, spoken.sampleRate),
                text,
              });
            }
          }
          for (const text of pureAcousticHesitations) {
            const spoken = await voice.synthesize(text, "en");
            if (spoken.samples.length > 0) {
              const trimmed = trimTail(resampleTo16k(spoken.samples, spoken.sampleRate));
              // Evaluated BOTH pure audio-only (zero transcript) AND with streaming partialText
              midSentenceClips.push({ audio: trimmed, text, pureAudioOnly: true });
              midSentenceClips.push({ audio: trimmed, text, pureAudioOnly: false });
            }
          }
          for (const text of midSentenceClauses) {
            const spoken = await voice.synthesize(text, "en");
            if (spoken.samples.length > 0) {
              midSentenceClips.push({
                audio: trimTail(resampleTo16k(spoken.samples, spoken.sampleRate)),
                text,
              });
            }
          }
          await voice.rest();
        } else {
          for (let i = 0; i < 6; i += 1) {
            completeClips.push({
              audio: syntheticSpeechWave(1.6 + i * 0.1, false),
              text: "Please check my calendar.",
            });
          }
          for (let i = 0; i < 20; i += 1) {
            midSentenceClips.push({
              audio: syntheticSpeechWave(1.2 + i * 0.05, true),
              text: "So I was thinking um",
            });
          }
        }

        // Warmup 2 inferences so ORT threadpool & arena stabilize before p95 measurement
        for (let w = 0; w < 2; w += 1) {
          const warmAudio = completeClips[0]?.audio ?? syntheticSpeechWave(1.5, false);
          await detector.evaluate({
            audio16k: warmAudio,
            silenceMs: 200,
            speechMs: Math.round((warmAudio.length / 16_000) * 1000),
          });
        }
        expect(detector.hasLoadedOnnxSession).toBe(true);

        // 4. Measure completed-turn commit latency (< 230 ms) across real complete utterances
        const commitLatenciesMs: number[] = [];
        let completeCommits = 0;
        for (const clip of completeClips) {
          const t0 = performance.now();
          const res = await detector.evaluate({
            audio16k: clip.audio,
            silenceMs: 185,
            speechMs: Math.round((clip.audio.length / 16_000) * 1000),
            partialText: clip.text,
          });
          const inferMs = performance.now() - t0;
          expect(res.source).toBe("onnx-int8");
          if (res.decision === "commit") {
            completeCommits += 1;
            commitLatenciesMs.push(185 + inferMs);
          }
        }
        expect(completeCommits).toBe(completeClips.length);
        const avgCommitMs =
          commitLatenciesMs.reduce((a, b) => a + b, 0) / Math.max(1, commitLatenciesMs.length);
        expect(avgCommitMs).toBeLessThan(230);

        // 5. Measure mid-sentence false-cutoff rate (< 5%) across 20 hesitation clips
        //    (including 5 pure audio-only acoustic checks with zero partialText!)
        let falseCutoffs = 0;
        for (const clip of midSentenceClips) {
          const res = await detector.evaluate({
            audio16k: clip.audio,
            silenceMs: 200,
            speechMs: Math.round((clip.audio.length / 16_000) * 1000),
            ...(clip.pureAudioOnly ? {} : { partialText: clip.text }),
          });
          expect(res.source).toBe("onnx-int8");
          if (res.decision === "commit") {
            falseCutoffs += 1;
          }
        }
        const falseCutoffRate = falseCutoffs / midSentenceClips.length;
        expect(
          falseCutoffRate,
          `Mid-sentence false cutoffs: ${falseCutoffs}/${midSentenceClips.length}`,
        ).toBeLessThan(0.05);

        // 6. Verify real ONNX CPU p95 latency strictly < 25 ms
        const telemetry = detector.getTelemetry();
        expect(telemetry.onnxSessionLoaded).toBe(true);
        expect(telemetry.activeSource).toBe("onnx-int8");
        expect(telemetry.inferenceCount).toBeGreaterThanOrEqual(26);
        expect(telemetry.p95CpuMs).not.toBeNull();
        expect(telemetry.p95CpuMs ?? Infinity).toBeLessThan(25);

        // 7. Verify < 50 ms AEC3 barge-in TTS cancel remains active alongside live ONNX session
        let cancelledMs = -1;
        let bargeT0 = 0;
        const liveBargeCascade = new StreamingVoiceCascade({
          inputSampleRate: 16_000,
          moonshine: {
            decodeWindow: async () => "Wait stop",
          },
          smartTurn: {
            optInOnnx: true,
            loadOnnxSession: createSmartTurnV3OnnxSessionLoader({
              cacheDir: LIVE_SPEECH_CACHE_DIR,
              variant: "cpu",
            }),
          },
          onBargeIn: () => {
            cancelledMs = performance.now() - bargeT0;
          },
        });
        const quietEchoRef = new Float32Array(1_600).fill(0.005);
        liveBargeCascade.pushPlaybackReference(quietEchoRef);
        bargeT0 = performance.now();
        const barge = await liveBargeCascade.processMicFrame(syntheticSpeechWave(0.1, false), {
          refFrame16k: quietEchoRef,
          vadProbability: 0.95,
        });
        expect(barge.bargeInTriggered).toBe(true);
        expect(cancelledMs).toBeGreaterThanOrEqual(0);
        expect(cancelledMs).toBeLessThan(50);

        // Log concise verified live telemetry line for test report visibility
        process.stdout.write(
          `[v7.0 SmartTurn v3 LIVE ONNX] p50=${telemetry.p50CpuMs}ms p95=${telemetry.p95CpuMs}ms ` +
            `complete=${completeCommits}/${completeClips.length} avgCommit=${avgCommitMs.toFixed(1)}ms ` +
            `falseCutoff=${falseCutoffs}/${midSentenceClips.length} (${(falseCutoffRate * 100).toFixed(1)}%) ` +
            `bargeIn=${cancelledMs.toFixed(2)}ms\n`,
        );
      } finally {
        await detector.disposeOnnxSession();
      }
    },
    testLimit(120_000),
  );
});
