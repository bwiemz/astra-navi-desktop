import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AcousticEventClassifier,
  decideAcousticReaction,
} from "../src/core/acousticEvents.ts";
import { OsContextEventBus } from "../src/core/osEventBus.ts";
import { ShipEars, SHIP_EARS_RATE } from "../src/core/shipEars.ts";
import type { ClipProcessOptions, ClipProcessResult } from "../src/core/transcriber.ts";
import {
  createNonContendingSubtitleTranslator,
  LiveSubtitlesController,
  type SubtitleTranscriberLike,
  type SubtitleVadScorer,
} from "../src/main/liveSubtitles.ts";
import type { SubtitlesOverlayTarget } from "../src/main/subtitlesOverlay.ts";
import {
  DEFAULT_LIVE_SUBTITLES_CONFIG,
  SUBTITLE_VAD_FRAME,
  type LiveSubtitlesOverlayPayload,
} from "../src/shared/liveSubtitles.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const cleanups: (() => Promise<void>)[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-v6b-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Builds a short crisp queue-pop chime (950 Hz burst for 180 ms inside 1 s buffer). */
function makeMatchFoundChime(sr = SHIP_EARS_RATE): Float32Array {
  const buf = new Float32Array(sr);
  const start = Math.round(sr * 0.2);
  const end = Math.round(sr * 0.38);
  for (let i = start; i < end; i += 1) {
    buf[i] = Math.sin((2 * Math.PI * 950 * i) / sr) * 0.35;
  }
  return buf;
}

/** Builds a sustained steady 1200 Hz timer/alarm tone (1 s). */
function makeAlarmTone(sr = SHIP_EARS_RATE): Float32Array {
  const buf = new Float32Array(sr);
  for (let i = 0; i < buf.length; i += 1) {
    buf[i] = Math.sin((2 * Math.PI * 1200 * i) / sr) * 0.4;
  }
  return buf;
}

/** Builds a pitch-drifting melody (900 Hz shifting to 1450 Hz) mimicking music/singing. */
function makePitchDriftingMusic(sr = SHIP_EARS_RATE): Float32Array {
  const buf = new Float32Array(sr);
  let phase = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const freq = 900 + (550 * i) / buf.length;
    phase += (2 * Math.PI * freq) / sr;
    buf[i] = Math.sin(phase) * 0.35;
  }
  return buf;
}

class FakeRecorder extends EventEmitter {
  readonly stdout = new EventEmitter();
  kill(): boolean {
    return true;
  }
}

class FakeOverlay implements SubtitlesOverlayTarget {
  readonly backend = "electron-overlay" as const;
  visible = false;
  rect = null;
  readonly payloads: LiveSubtitlesOverlayPayload[] = [];
  hideCalls = 0;

  async ensureVisible(payload: LiveSubtitlesOverlayPayload): Promise<void> {
    this.visible = true;
    this.payloads.push(structuredClone(payload));
  }
  push(payload: LiveSubtitlesOverlayPayload): void {
    this.payloads.push(structuredClone(payload));
  }
  reposition(): void {}
  async hideAndClear(): Promise<void> {
    this.hideCalls += 1;
    this.visible = false;
  }
  async dispose(): Promise<void> {
    this.visible = false;
  }
}

function makeSpeechSamples(frames: number, amplitude = 0.14): Float32Array {
  const out = new Float32Array(frames * SUBTITLE_VAD_FRAME);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Math.sin((2 * Math.PI * 300 * i) / SHIP_EARS_RATE) * amplitude;
  }
  return out;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("V-6b Narrowed AcousticEventClassifier fused with OsContextEventBus", () => {
  it("fires match_found during active gaming (!micCaptureActive) and suppresses YouTube/podcasts/Spotify/calls", async () => {
    const bus = new OsContextEventBus();
    const classifier = new AcousticEventClassifier({
      osContextBus: bus,
      narrowedOnly: true,
    });
    const chime = makeMatchFoundChime();

    // 1. Active game + no mic capture -> fires high-precision match_found!
    bus.setGameState("Dota 2");
    bus.updateCallHushing({ active: false, source: "none", detectedAtMs: Date.now() });
    const inGame = await classifier.classify(chime, SHIP_EARS_RATE);
    expect(inGame.label).toBe("match_found");
    expect(inGame.alertableEvent).toBe("match_found");
    expect(inGame.suppressedByContext).toBe(false);
    expect(decideAcousticReaction(inGame, bus.current())).toMatchObject({
      pingPhone: true,
      staySilent: false,
      event: "match_found",
    });

    // 2. Watching YouTube (no active game) -> MUST NOT false-fire!
    bus.setGameState(null);
    const ytBus = new OsContextEventBus({
      adapter: {
        windowManager: {
          layout: async () => ({
            windows: [
              {
                id: "w1",
                app: "firefox",
                title: "Dota 2 Queue Pop Compilation - YouTube",
                active: true,
                minimized: false,
                fullScreen: false,
                bounds: { x: 0, y: 0, width: 1280, height: 720 },
              },
            ],
          }),
        },
        gameDetector: { activeFullscreenGame: async () => null },
        audioLoopback: { listStreams: async () => [] },
      } as never,
      desktopIdleFn: async () => ({ idleMs: 0, signal: "none" }),
    });
    await ytBus.pollOnce();
    const ytClassifier = new AcousticEventClassifier({ osContextBus: ytBus, narrowedOnly: true });
    const onYoutube = await ytClassifier.classify(chime, SHIP_EARS_RATE);
    expect(onYoutube.alertableEvent).toBe("none");
    expect(onYoutube.suppressedByContext).toBe(true);
    expect(decideAcousticReaction(onYoutube, ytBus.current()).pingPhone).toBe(false);

    // 3. Podcast / Spotify playback -> suppresses both chime AND alarm tone!
    const podcastCtx = {
      gamingActive: false,
      activeApp: "Spotify",
      windowTitle: "Tech Podcast Ep. 42",
      micCaptureActive: false,
    };
    const podChime = await classifier.classify(chime, SHIP_EARS_RATE, podcastCtx);
    expect(podChime.alertableEvent).toBe("none");
    expect(podChime.suppressedByContext).toBe(true);

    const podAlarm = await classifier.classify(makeAlarmTone(), SHIP_EARS_RATE, podcastCtx);
    expect(podAlarm.alertableEvent).toBe("none");
    expect(podAlarm.suppressedByContext).toBe(true);
    expect(decideAcousticReaction(podAlarm, podcastCtx).pingPhone).toBe(false);

    // 4. Active voice call (micCaptureActive: true) -> suppresses even while gaming!
    const inCallCtx = {
      gamingActive: true,
      gameName: "CS2",
      activeApp: "cs2",
      micCaptureActive: true,
    };
    const duringCall = await classifier.classify(chime, SHIP_EARS_RATE, inCallCtx);
    expect(duringCall.alertableEvent).toBe("none");
    expect(duringCall.suppressedByContext).toBe(true);
    expect(decideAcousticReaction(duringCall, inCallCtx)).toMatchObject({
      staySilent: true,
      pingPhone: false,
      event: "none",
    });

    // 5. Genuine steady timer/alarm chime on idle desktop or Clock app -> fires alarm!
    const desktopCtx = {
      gamingActive: false,
      activeApp: "kclock",
      windowTitle: "Kitchen Timer",
      micCaptureActive: false,
    };
    const realAlarm = await classifier.classify(makeAlarmTone(), SHIP_EARS_RATE, desktopCtx);
    expect(realAlarm.label).toBe("alarm");
    expect(realAlarm.alertableEvent).toBe("alarm");
    expect(decideAcousticReaction(realAlarm, desktopCtx).pingPhone).toBe(true);

    // 6. Pitch-drifting music melody -> never false-fires alarm even without OS context!
    const rawClassifier = new AcousticEventClassifier({ narrowedOnly: true });
    const melody = await rawClassifier.classify(makePitchDriftingMusic(), SHIP_EARS_RATE);
    expect(melody.alertableEvent).toBe("none");
    expect(decideAcousticReaction(melody).pingPhone).toBe(false);
  });
});

describe("V-6b Non-Contending Live Subtitles Dual-Line Translation", () => {
  it("prefers 0-VRAM CPU/glossary NMT even during active brain turns and strictly skips idle-only LLM while isBrainTurnActive() is true", async () => {
    const dir = await makeTempDir();
    let brainBusy = true;
    let cpuNmtCalls = 0;
    let idleLlmCalls = 0;
    let skippedCount = 0;

    const translator = createNonContendingSubtitleTranslator({
      cpuNmt: async (req) => {
        cpuNmtCalls += 1;
        if (req.text.includes("ボス")) return "The boss is charging an attack!";
        return null;
      },
      idleLlmTranslate: async (req) => {
        idleLlmCalls += 1;
        return `Idle LLM: ${req.text}`;
      },
      isBrainTurnActive: () => brainBusy,
      onContentionSkipped: () => {
        skippedCount += 1;
      },
    });

    // 1. CPU NMT succeeds at 0 VRAM EVEN WHILE brain turn is active!
    const cpuHit = await translator({
      text: "ボスが攻撃してくる！",
      sourceLanguage: "ja",
      targetLanguage: "en",
      speaker: "media",
      mode: "ja-en",
      isFinal: true,
    });
    expect(cpuHit).toEqual({
      translatedText: "The boss is charging an attack!",
      backend: "cpu-nmt",
      vramBytes: 0,
    });
    expect(cpuNmtCalls).toBe(1);
    expect(idleLlmCalls).toBe(0);

    // 2. Built-in 0-VRAM glossary translates common callouts even while brain turn is active!
    const glossaryHit = await translator({
      text: "ナイスファイト！",
      sourceLanguage: "ja",
      targetLanguage: "en",
      speaker: "media",
      mode: "ja-en",
      isFinal: true,
    });
    expect(glossaryHit).toEqual({
      translatedText: "Nice fight!",
      backend: "glossary",
      vramBytes: 0,
    });
    expect(idleLlmCalls).toBe(0);

    // 3. Unknown sentence while brain turn is active -> skips idleLlmTranslate (ZERO contention with LocalEngine!)
    const skipped = await translator({
      text: "未知の長い文章です",
      sourceLanguage: "ja",
      targetLanguage: "en",
      speaker: "media",
      mode: "ja-en",
      isFinal: true,
    });
    expect(skipped).toBeNull();
    expect(idleLlmCalls).toBe(0);
    expect(skippedCount).toBe(1);

    // 4. Once brain turn finishes (idle), idleLlmTranslate runs cleanly on final captions!
    brainBusy = false;
    const idleHit = await translator({
      text: "未知の長い文章です",
      sourceLanguage: "ja",
      targetLanguage: "en",
      speaker: "media",
      mode: "ja-en",
      isFinal: true,
    });
    expect(idleHit).toEqual({
      translatedText: "Idle LLM: 未知の長い文章です",
      backend: "idle-llm",
    });
    expect(idleLlmCalls).toBe(1);

    // 5. Wire into LiveSubtitlesController end-to-end with Hands-Off instant abort + RAM wipe!
    const overlay = new FakeOverlay();
    const ears = new ShipEars({
      source: "default",
      spawn: () => new FakeRecorder() as never,
    });
    const processCalls: ClipProcessOptions[] = [];
    const transcriber: SubtitleTranscriberLike = {
      modelMissing: () => false,
      isLoaded: () => true,
      warm: async () => undefined,
      process: async (_samples, opts): Promise<ClipProcessResult> => {
        processCalls.push(opts ?? {});
        return {
          text: "ボスが攻撃してくる！",
          originalText: null,
          language: "ja",
          task: "transcribe",
          translated: false,
          latencyMs: 42,
        };
      },
    };
    const vad: SubtitleVadScorer = {
      scoreFrame: async (frame) => {
        let max = 0;
        for (let i = 0; i < frame.length; i += 1) {
          const a = Math.abs(frame[i] ?? 0);
          if (a > max) max = a;
        }
        return max > 0.02 ? 0.92 : 0.02;
      },
      reset: () => undefined,
    };

    const controller = new LiveSubtitlesController({
      modelsCacheDir: dir,
      acquireSpeakerEars: (on) => {
        if (on) ears.start();
        else ears.stop();
        return on ? ears : null;
      },
      getTranscriber: () => transcriber,
      overlay,
      vad,
      translateLine: translator,
      isBrainTurnActive: () => true, // Brain is busy the whole time!
      preferExternalDualLineTranslation: true,
    });
    cleanups.push(() => controller.dispose());

    controller.syncGate({
      config: { ...DEFAULT_LIVE_SUBTITLES_CONFIG, enabled: true, mode: "ja-en", dualLine: true },
      handsOff: false,
      screenLocked: false,
    });

    // Feed voiced speech + trailing silence to trigger final utterance commit.
    controller.feedSpeakerSamples(makeSpeechSamples(14, 0.15));
    controller.feedSpeakerSamples(new Float32Array(22 * SUBTITLE_VAD_FRAME));
    await controller.drainForTests();

    // Whisper ran single fast transcribe pass; CPU NMT produced dual-line translation with 0 LLM contention!
    expect(processCalls[0]?.task).toBe("transcribe");
    const telemetry = controller.getTelemetry();
    expect(telemetry.activeCaptions).toHaveLength(1);
    expect(telemetry.activeCaptions[0]?.text).toBe("The boss is charging an attack!");
    expect(telemetry.activeCaptions[0]?.originalText).toBe("ボスが攻撃してくる！");
    expect(telemetry.activeCaptions[0]?.translated).toBe(true);
    expect(controller.getTranslationStats()).toMatchObject({
      translatedLinesCount: 1,
      lastTranslationBackend: "cpu-nmt",
    });

    // Hands-Off instantly wipes captions & hides overlay!
    controller.syncGate({
      config: { ...DEFAULT_LIVE_SUBTITLES_CONFIG, enabled: true, mode: "ja-en", dualLine: true },
      handsOff: true,
      screenLocked: false,
    });
    expect(controller.getTelemetry().activeCaptions).toEqual([]);
    expect(overlay.visible).toBe(false);
  });

  it("aborts an in-flight translateLine immediately on Hands-Off/lock and skips contending translators when isBrainTurnActive() is true", async () => {
    const dir = await makeTempDir();
    const overlay = new FakeOverlay();
    const ears = new ShipEars({
      source: "default",
      spawn: () => new FakeRecorder() as never,
    });

    let brainActive = true;
    let directCalls = 0;
    let observedAbort = false;
    const releaseHold: { resolve: (() => void) | null } = { resolve: null };

    const transcriber: SubtitleTranscriberLike = {
      modelMissing: () => false,
      isLoaded: () => true,
      warm: async () => undefined,
      process: async (): Promise<ClipProcessResult> => ({
        text: "こんにちは、作戦を開始します",
        originalText: null,
        language: "ja",
        task: "transcribe",
        translated: false,
        latencyMs: 25,
      }),
    };
    const vad: SubtitleVadScorer = {
      scoreFrame: async (frame) => (Math.abs(frame[10] ?? 0) > 0.02 ? 0.95 : 0.01),
      reset: () => undefined,
    };

    const controller = new LiveSubtitlesController({
      modelsCacheDir: dir,
      acquireSpeakerEars: (on) => (on ? (ears.start(), ears) : (ears.stop(), null)),
      getTranscriber: () => transcriber,
      overlay,
      vad,
      isBrainTurnActive: () => brainActive,
      translationContendsWithBrain: true,
      preferExternalDualLineTranslation: true,
      translateLine: async (req) => {
        directCalls += 1;
        await new Promise<void>((resolve) => {
          releaseHold.resolve = resolve;
          req.signal?.addEventListener("abort", () => {
            observedAbort = true;
            resolve();
          });
        });
        return { translatedText: "Stale translation", backend: "idle-llm" };
      },
    });
    cleanups.push(() => controller.dispose());

    controller.syncGate({
      config: { ...DEFAULT_LIVE_SUBTITLES_CONFIG, enabled: true, mode: "ja-en", dualLine: true },
      handsOff: false,
      screenLocked: false,
    });

    // 1. While brainActive=true, contending translator is skipped completely!
    controller.feedSpeakerSamples(makeSpeechSamples(14, 0.15));
    controller.feedSpeakerSamples(new Float32Array(22 * SUBTITLE_VAD_FRAME));
    await controller.drainForTests();
    expect(directCalls).toBe(0);
    expect(controller.getTranslationStats().skippedContendingCount).toBe(1);

    // 2. When brain is idle, translator starts -> Hands-Off aborts it mid-flight & wipes captions!
    brainActive = false;
    controller.feedSpeakerSamples(makeSpeechSamples(14, 0.15));
    controller.feedSpeakerSamples(new Float32Array(22 * SUBTITLE_VAD_FRAME));
    // Wait until slow translator begins.
    for (let i = 0; i < 40 && directCalls === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(directCalls).toBe(1);

    controller.syncGate({
      config: { ...DEFAULT_LIVE_SUBTITLES_CONFIG, enabled: true, mode: "ja-en", dualLine: true },
      handsOff: true,
      screenLocked: false,
    });
    releaseHold.resolve?.();
    await controller.drainForTests();

    expect(observedAbort).toBe(true);
    expect(controller.getTelemetry().activeCaptions).toEqual([]);
    expect(overlay.visible).toBe(false);
  });
});
