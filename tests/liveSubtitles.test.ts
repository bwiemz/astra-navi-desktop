import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { HelperModelNotDownloadedError } from "../src/core/helperModels.ts";
import { Reach } from "../src/core/reach.ts";
import { ShipEars, SHIP_EARS_RATE, type EarsProcess } from "../src/core/shipEars.ts";
import { ClipTranscriber, type ClipProcessOptions, type ClipProcessResult } from "../src/core/transcriber.ts";
import { subtitlesOverlayHelperScript } from "../src/main/kwin.ts";
import {
  LiveSubtitlesController,
  type SubtitleTranscriberLike,
  type SubtitleVadScorer,
} from "../src/main/liveSubtitles.ts";
import type { SubtitlesOverlayTarget } from "../src/main/subtitlesOverlay.ts";
import { buildAppPageCspHeader } from "../src/main/windowSecurity.ts";
import {
  computeSubtitleOverlayBounds,
  dedupeSubtitleOverlap,
  DEFAULT_LIVE_SUBTITLES_CONFIG,
  DEFAULT_LIVE_SUBTITLES_OFF_DETAIL,
  isCrossTrackEchoDuplicate,
  isHallucinatedSubtitle,
  normalizeSubtitleText,
  resolveLiveSubtitlesPauseReason,
  SUBTITLE_VAD_FRAME,
  SubtitleCaptionBuffer,
  UtteranceChunker,
  type LiveSubtitlesOverlayPayload,
  type LiveSubtitlesRect,
  type LiveSubtitlesStatus,
  type LiveSubtitlesTelemetry,
} from "../src/shared/liveSubtitles.ts";
import { POSTURE_PRESETS } from "../src/shared/settings.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const ROOT = join(import.meta.dirname, "..");

class FakeRecorder extends EventEmitter {
  readonly stdout = new EventEmitter();
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }

  emitFloatSamples(samples: Float32Array): void {
    const buf = Buffer.alloc(samples.length * 4);
    for (let i = 0; i < samples.length; i += 1) {
      buf.writeFloatLE(samples[i] ?? 0, i * 4);
    }
    this.stdout.emit("data", buf);
  }
}

class FakeOverlay implements SubtitlesOverlayTarget {
  readonly backend = "kwin-wayland" as const;
  visible = false;
  rect: LiveSubtitlesRect | null = null;
  readonly payloads: LiveSubtitlesOverlayPayload[] = [];
  ensureVisibleCalls = 0;
  hideCalls = 0;
  disposeCalls = 0;
  repositionCalls = 0;

  async ensureVisible(payload: LiveSubtitlesOverlayPayload): Promise<void> {
    this.ensureVisibleCalls += 1;
    this.visible = true;
    this.rect = computeSubtitleOverlayBounds({ x: 0, y: 0, width: 2560, height: 1400 });
    this.payloads.push(structuredClone(payload));
  }

  push(payload: LiveSubtitlesOverlayPayload): void {
    this.payloads.push(structuredClone(payload));
  }

  reposition(): void {
    this.repositionCalls += 1;
  }

  async hideAndClear(): Promise<void> {
    this.hideCalls += 1;
    this.visible = false;
    this.payloads.push({
      visible: false,
      mode: "ja-en",
      dualLine: true,
      state: "off",
      micMuted: false,
      captions: [],
      updatedAtMs: Date.now(),
    });
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
    this.visible = false;
  }
}

function makeToneSamples(count: number, amplitude = 0.12): Float32Array {
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = Math.sin((2 * Math.PI * 440 * i) / SHIP_EARS_RATE) * amplitude;
  }
  return out;
}

function makeSilenceSamples(count: number): Float32Array {
  return new Float32Array(count);
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (cur: string): Promise<void> => {
    for (const entry of await readdir(cur, { withFileTypes: true }).catch(() => [])) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(relative(dir, full));
    }
  };
  await walk(dir);
  return out;
}

const cleanupDirs: string[] = [];
const openedSettingsPages: SettingsPage[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (openedSettingsPages.length > 0) {
    await openedSettingsPages.pop()?.close();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Live Subtitles & Translation — Pure Engine & Anti-Hallucination", () => {
  it("filters Whisper silence hallucinations and repetition loops while preserving real spoken utterances", () => {
    expect(normalizeSubtitleText("  [BLANK_AUDIO]  ")).toBe("");
    expect(normalizeSubtitleText("[Music] Hello there! ♪")).toBe("Hello there!");

    // Unconditional Whisper silence/credit hallucinations are always rejected.
    for (const bad of [
      "[BLANK_AUDIO]",
      "(silence)",
      "♪ ♪",
      "Thank you for watching.",
      "Thanks for watching my video!",
      "Please subscribe.",
      "Subtitles by Amara.org",
      "ご視聴ありがとうございました。",
      "チャンネル登録よろしくお願いします",
      "あああああああ",
      "thank you thank you thank you thank you",
      "はい、はい、はい、はい",
    ]) {
      expect(isHallucinatedSubtitle(bad, { rms: 0.05, voicedRatio: 0.8 }), bad).toBe(true);
    }

    // Borderline short phrases ("Thank you", "はい") are dropped on silence/low-voiced audio
    // but preserved when clearly spoken with real voice energy.
    expect(isHallucinatedSubtitle("Thank you.", { rms: 0.004, voicedRatio: 0.1 })).toBe(true);
    expect(isHallucinatedSubtitle("はい。", { rms: 0.005, voicedRatio: 0.15 })).toBe(true);
    expect(isHallucinatedSubtitle("Thank you.", { rms: 0.08, voicedRatio: 0.65 })).toBe(false);
    expect(isHallucinatedSubtitle("We need to push the left flank now!", { rms: 0.06, voicedRatio: 0.7 })).toBe(
      false,
    );
  });

  it("deduplicates overlapping English word boundaries and unspaced Japanese CJK character seams", () => {
    expect(
      dedupeSubtitleOverlap(
        "Watch out, the boss is charging its",
        "charging its laser beam right now!",
      ),
    ).toBe("laser beam right now!");

    expect(
      dedupeSubtitleOverlap(
        "Watch out, the boss is charging",
        "Watch out, the boss is charging",
      ),
    ).toBe("");

    expect(
      dedupeSubtitleOverlap("今日はいい天気ですね", "天気ですね、散歩しましょう"),
    ).toBe("散歩しましょう");

    expect(isCrossTrackEchoDuplicate("Can you hear me clearly?", "Can you hear me clearly")).toBe(
      true,
    );
    expect(isCrossTrackEchoDuplicate("Can you hear me clearly?", "Yes, loud and clear!")).toBe(
      false,
    );
  });

  it("chunks 16 kHz audio with VAD pre-roll, rolling partials, natural pause commits, and overlap carry on forced splits", () => {
    const chunker = new UtteranceChunker({
      preRollFrames: 4,
      minSpeechMs: 256,
      endSilenceMs: 320,
      partialIntervalMs: 640,
      maxSegmentMs: 2500,
      overlapMs: 320,
    });
    const speechFrame = makeToneSamples(SUBTITLE_VAD_FRAME, 0.15);
    const quietFrame = makeSilenceSamples(SUBTITLE_VAD_FRAME);

    // Pre-roll frames before speech do not trigger emission.
    for (let i = 0; i < 6; i += 1) {
      expect(chunker.pushScoredFrame(quietFrame, 0.02)).toBeNull();
    }

    // Continuous speech emits at least one rolling partial and then a forced split with overlap carry.
    const events = [];
    for (let i = 0; i < 85; i += 1) {
      const ev = chunker.pushScoredFrame(speechFrame, 0.9);
      if (ev) events.push(ev);
    }
    expect(events.some((e) => e.kind === "partial")).toBe(true);
    const forced = events.find((e) => e.kind === "final" && e.isForcedSplit);
    expect(forced).toBeDefined();
    expect(forced?.voicedRatio ?? 0).toBeGreaterThan(0.7);
    expect(chunker.isSpeaking).toBe(true); // overlap tail keeps next segment alive

    // Trailing silence commits final naturally and resets active state.
    let naturalFinal: { isForcedSplit: boolean } | null = null;
    for (let i = 0; i < 20; i += 1) {
      const ev = chunker.pushScoredFrame(quietFrame, 0.05);
      if (ev?.kind === "final") {
        naturalFinal = ev;
        break;
      }
    }
    expect(naturalFinal).not.toBeNull();
    expect(naturalFinal?.isForcedSplit).toBe(false);
    expect(chunker.isSpeaking).toBe(false);
  });
});

describe("Live Subtitles — Shared ShipEars RAM Tap & Whisper Translation Pipeline", () => {
  it("shares ShipEars RAM ring via onSamples tap and reason-keyed Reach leases without leaking pcAudio to desktop tools", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-subs-reach-"));
    cleanupDirs.push(dir);
    const recorders: FakeRecorder[] = [];
    const adapter = {
      platform: "linux" as const,
      audioLoopback: {
        isAvailable: async () => true,
        listStreams: async () => [],
        spawnCapture: () => {
          const rec = new FakeRecorder();
          recorders.push(rec);
          return rec as unknown as EarsProcess;
        },
      },
    };
    const config = new ConfigStore(join(dir, "config.json"));
    const reach = new Reach({
      config,
      adapter: adapter as never,
      handsScript: join(dir, "hands.py"),
      sight: {} as never,
      scriptDir: dir,
      stationDir: join(dir, "station"),
      modelsCacheDir: join(dir, "models"),
      ownApps: ["astra-navi"],
      onNotice: () => undefined,
      onProblem: () => undefined,
      onAwayMessage: () => false,
      onAwayStop: () => undefined,
    });

    // Live Subtitles acquires ShipEars independently while hearing.pcAudio stays false.
    const earsFromSubs = reach.setHearingReason("liveSubtitles", true);
    expect(earsFromSubs).not.toBeNull();
    expect(recorders).toHaveLength(1);
    expect(reach.desktopExtras.ears?.()).toBeNull(); // pcAudio is OFF -> LLM tool cannot read audio!

    const tapped: number[] = [];
    if (!earsFromSubs) throw new Error("Expected ShipEars instance");
    const firstRec = recorders[0];
    if (!firstRec) throw new Error("Expected first recorder");
    const unsub = earsFromSubs.onSamples((chunk) => tapped.push(chunk.length));
    firstRec.emitFloatSamples(makeToneSamples(1024));
    expect(tapped).toEqual([1024]);
    expect(earsFromSubs.heldSeconds).toBeCloseTo(1024 / SHIP_EARS_RATE);

    // Turning pcAudio ON reuses the EXACT same ShipEars recorder (no duplicate parec!).
    reach.setHearing(true);
    expect(recorders).toHaveLength(1);
    expect(reach.desktopExtras.ears?.()?.heard).toBe(earsFromSubs);

    // Turning liveSubtitles OFF keeps ShipEars running for pcAudio.
    unsub();
    reach.setHearingReason("liveSubtitles", false);
    expect(firstRec.killed).toBe(false);
    expect(reach.liveAudioEars?.running).toBe(true);

    // Turning pcAudio OFF stops parec and zeroes the RAM ring immediately.
    reach.setHearing(false);
    expect(firstRec.killed).toBe(true);
    expect(reach.liveAudioEars).toBeNull();
    await reach.dispose();
  });

  it("translates Japanese to English, auto-detects language, emits dual-line original text, and fails closed when Whisper is missing", async () => {
    const emptyCache = await mkdtemp(join(tmpdir(), "astra-subs-whisper-missing-"));
    cleanupDirs.push(emptyCache);

    // Fail-closed when whisper model is not on disk and download is not allowed.
    const missingTranscriber = new ClipTranscriber(emptyCache);
    expect(missingTranscriber.modelMissing()).toBe(true);
    await expect(
      missingTranscriber.process(makeToneSamples(16_000), { task: "translate", language: "ja" }),
    ).rejects.toBeInstanceOf(HelperModelNotDownloadedError);

    // Verify dual-line JP->EN translate + auto-detect language routing on ClipTranscriber.process.
    const calls: Array<{ task: string; language?: string; no_repeat_ngram_size?: number }> = [];
    const fakeRecogniser = Object.assign(
      async (
        _audio: Float32Array,
        opts: { task: "transcribe" | "translate"; language?: string; no_repeat_ngram_size?: number },
      ) => {
        calls.push({
          task: opts.task,
          language: opts.language,
          no_repeat_ngram_size: opts.no_repeat_ngram_size,
        });
        if (opts.task === "translate") return { text: "Good morning, everyone!" };
        if (opts.language === "ja") return { text: "おはようございます！" };
        return { text: "Hello from English." };
      },
      {
        processor: async () => ({ input_features: {} }),
        tokenizer: {
          model: {
            convert_tokens_to_ids: (tokens: string[]) => tokens.map((_, idx) => idx),
          },
        },
        model: async () => ({
          // Index 1 in LANGUAGES_BY_EAR is "ja", index 0 is "en".
          logits: { dims: [1, 1, 20], data: Float32Array.from([0.1, 9.5, ...new Array(18).fill(0)]) },
        }),
      },
    );

    const transcriber = new ClipTranscriber(emptyCache);
    // Inject stand-in recogniser into private `model` promise to test real `process()` logic deterministically.
    (transcriber as unknown as { model: Promise<unknown>; modelLoaded: boolean }).model =
      Promise.resolve(fakeRecogniser);
    (transcriber as unknown as { modelLoaded: boolean }).modelLoaded = true;

    const jpDual = await transcriber.process(makeToneSamples(16_000), {
      task: "translate",
      language: "ja",
      includeOriginal: true,
      noRepeatNgramSize: 4,
      maxNewTokens: 128,
    });
    expect(jpDual.language).toBe("ja");
    expect(jpDual.translated).toBe(true);
    expect(jpDual.text).toBe("Good morning, everyone!");
    expect(jpDual.originalText).toBe("おはようございます！");
    expect(calls[0]).toMatchObject({ task: "translate", language: "ja", no_repeat_ngram_size: 4 });
    expect(calls[1]).toMatchObject({ task: "transcribe", language: "ja", no_repeat_ngram_size: 4 });

    // Auto-detect picks "ja" from logits and translates to English.
    const autoRes = await transcriber.process(makeToneSamples(16_000), {
      task: "translate",
      language: "auto",
      includeOriginal: false,
    });
    expect(autoRes.language).toBe("ja");
    expect(autoRes.translated).toBe(true);
    expect(autoRes.text).toBe("Good morning, everyone!");
    expect(autoRes.originalText).toBeNull();

    // Explicit English with task: "translate" stays straight "transcribe" (no translation distortion).
    const enRes = await transcriber.process(makeToneSamples(16_000), {
      task: "translate",
      language: "en",
      includeOriginal: true,
    });
    expect(enRes.task).toBe("transcribe");
    expect(enRes.translated).toBe(false);
    expect(enRes.text).toBe("Hello from English.");
    expect(enRes.originalText).toBeNull();
  });
});

describe("Live Subtitles Controller — Lifecycle, Calls Mode, Hands-Off & Zero Disk Writes", () => {
  it("stays default-off, handles live JP->EN streaming, auto-fades, pauses and wipes RAM captions on Hands-Off and screen lock, and writes zero files to disk", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "astra-subs-nodisk-"));
    cleanupDirs.push(dataDir);

    let nowMs = 10_000;
    const overlay = new FakeOverlay();
    const statuses: LiveSubtitlesStatus[] = [];
    const telemetries: LiveSubtitlesTelemetry[] = [];
    let speakerRecorder: FakeRecorder | null = null;
    const speakerHolder: { ears: ShipEars | null } = { ears: null };
    let acquireCalls = 0;

    const fakeVad: SubtitleVadScorer = {
      scoreFrame: async (frame) => {
        let peak = 0;
        for (let i = 0; i < frame.length; i += 1) peak = Math.max(peak, Math.abs(frame[i] ?? 0));
        return peak > 0.05 ? 0.92 : 0.02;
      },
      reset: () => undefined,
    };

    const responses: ClipProcessResult[] = [
      {
        text: "[BLANK_AUDIO]",
        originalText: null,
        language: "ja",
        task: "translate",
        translated: true,
        latencyMs: 90,
      },
      {
        text: "Let's head to the bridge right now!",
        originalText: "今すぐブリッジに向かおう！",
        language: "ja",
        task: "translate",
        translated: true,
        latencyMs: 310,
      },
      {
        text: "All systems are green for launch.",
        originalText: "全システム正常、発進準備完了。",
        language: "ja",
        task: "translate",
        translated: true,
        latencyMs: 295,
      },
    ];
    let respIdx = 0;
    const fakeTranscriber: SubtitleTranscriberLike = {
      modelMissing: () => false,
      isLoaded: () => true,
      warm: async () => undefined,
      process: async (_samples, opts) => {
        expect(opts?.task).toBe("translate");
        expect(opts?.language).toBe("ja");
        const next = responses[Math.min(respIdx, responses.length - 1)] ?? responses[0];
        if (!next) throw new Error("Missing fake response");
        respIdx += 1;
        return next;
      },
    };

    const controller = new LiveSubtitlesController({
      modelsCacheDir: join(dataDir, "models"),
      acquireSpeakerEars: (on) => {
        acquireCalls += 1;
        if (!on) {
          speakerHolder.ears?.stop();
          speakerHolder.ears = null;
          return null;
        }
        speakerHolder.ears ??= new ShipEars({
          seconds: 5,
          spawn: () => {
            speakerRecorder = new FakeRecorder();
            return speakerRecorder as unknown as EarsProcess;
          },
        });
        speakerHolder.ears.start();
        return speakerHolder.ears;
      },
      getTranscriber: () => fakeTranscriber,
      overlay,
      vad: fakeVad,
      now: () => nowMs,
      onStatusChange: (s) => statuses.push(s),
      onTelemetryChange: (t) => telemetries.push(t),
    });

    // Default-off: zero capture, zero overlay window.
    controller.syncGate({
      config: { ...DEFAULT_LIVE_SUBTITLES_CONFIG, enabled: false },
      handsOff: false,
      screenLocked: false,
    });
    expect(acquireCalls).toBe(0);
    expect(overlay.visible).toBe(false);
    expect(controller.getStatus().state).toBe("off");

    // Enable Japanese -> English dual-line mode.
    controller.syncGate({
      config: { ...DEFAULT_LIVE_SUBTITLES_CONFIG, enabled: true, mode: "ja-en", dualLine: true, fadeSeconds: 4 },
      handsOff: false,
      screenLocked: false,
    });
    await Promise.resolve();
    expect(overlay.visible).toBe(true);
    expect(speakerHolder.ears?.running).toBe(true);

    const emitSpeaker = (samples: Float32Array): void => {
      if (!speakerRecorder) throw new Error("Expected speaker recorder");
      speakerRecorder.emitFloatSamples(samples);
    };

    // Feed 1st utterance -> Whisper returns [BLANK_AUDIO] -> dropped as hallucination.
    emitSpeaker(makeToneSamples(SUBTITLE_VAD_FRAME * 14, 0.14));
    emitSpeaker(makeSilenceSamples(SUBTITLE_VAD_FRAME * 22));
    await controller.drainForTests();
    expect(controller.getTelemetry().droppedHallucinations).toBe(1);
    expect(controller.getTelemetry().activeCaptions).toHaveLength(0);

    // Feed 2nd utterance -> real JP->EN dual-line caption emitted!
    nowMs += 1000;
    emitSpeaker(makeToneSamples(SUBTITLE_VAD_FRAME * 16, 0.16));
    emitSpeaker(makeSilenceSamples(SUBTITLE_VAD_FRAME * 22));
    await controller.drainForTests();

    const liveTel = controller.getTelemetry();
    expect(liveTel.captionCount).toBe(1);
    expect(liveTel.lastLatencyMs).toBe(310);
    expect(liveTel.lastLanguage).toBe("ja");
    expect(liveTel.activeCaptions).toHaveLength(1);
    expect(liveTel.activeCaptions[0]).toMatchObject({
      speaker: "media",
      text: "Let's head to the bridge right now!",
      originalText: "今すぐブリッジに向かおう！",
      translated: true,
      isFinal: true,
    });

    // Auto-fade removes caption after fadeSeconds elapses.
    nowMs += 4500;
    expect(controller.getTelemetry().activeCaptions).toHaveLength(0);

    // Emit another distinct caption, then trigger Hands-Off -> immediate pause, RAM wipe, capture stop, overlay hidden!
    nowMs += 500;
    respIdx = 2;
    emitSpeaker(makeToneSamples(SUBTITLE_VAD_FRAME * 16, 0.16));
    emitSpeaker(makeSilenceSamples(SUBTITLE_VAD_FRAME * 22));
    await controller.drainForTests();
    expect(controller.getTelemetry().activeCaptions).toHaveLength(1);

    controller.syncGate({
      config: { ...DEFAULT_LIVE_SUBTITLES_CONFIG, enabled: true, mode: "ja-en", dualLine: true },
      handsOff: true,
      screenLocked: false,
    });
    expect(controller.getStatus().state).toBe("paused");
    expect(controller.getStatus().pauseReason).toBe("hands-off");
    expect(controller.getTelemetry().activeCaptions).toHaveLength(0);
    expect(overlay.visible).toBe(false);
    expect(speakerHolder.ears).toBeNull();

    // Screen lock also pauses cleanly.
    expect(resolveLiveSubtitlesPauseReason({ handsOff: false, screenLocked: true })).toBe(
      "screen-locked",
    );
    controller.syncGate({
      config: { ...DEFAULT_LIVE_SUBTITLES_CONFIG, enabled: true, mode: "ja-en", dualLine: true },
      handsOff: false,
      screenLocked: true,
    });
    expect(controller.getStatus().state).toBe("paused");
    expect(controller.getStatus().pauseReason).toBe("screen-locked");

    // Zero audio or transcript files written anywhere in dataDir.
    expect(await listFilesRecursive(dataDir)).toEqual([]);
    await controller.dispose();
    expect(overlay.disposeCalls).toBe(1);
    expect(statuses.length).toBeGreaterThan(0);
    expect(telemetries.length).toBeGreaterThan(0);
  });

  it("runs Calls mode with Remote/You speaker distinction, fail-closed local mic gating, echo duplicate suppression, and instant mute wipe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-subs-calls-"));
    cleanupDirs.push(dir);

    let nowMs = 50_000;
    const overlay = new FakeOverlay();
    const micRecorders: FakeRecorder[] = [];
    let speakerRecorder: FakeRecorder | null = null;
    let speakerEars: ShipEars | null = null;

    const fakeVad: SubtitleVadScorer = {
      scoreFrame: async (frame) => {
        let peak = 0;
        for (let i = 0; i < frame.length; i += 1) peak = Math.max(peak, Math.abs(frame[i] ?? 0));
        return peak > 0.05 ? 0.9 : 0.02;
      },
      reset: () => undefined,
    };

    const transcriptQueue: string[] = [
      "Hey, can we move the standup to 3 PM?",
      "Hey, can we move the standup to 3 PM?", // simulated speaker-bleed echo on local mic
      "Sure, 3 PM works great for me.",
    ];
    const fakeTranscriber: SubtitleTranscriberLike = {
      modelMissing: () => false,
      isLoaded: () => true,
      warm: async () => undefined,
      process: async (_samples, opts?: ClipProcessOptions) => ({
        text: transcriptQueue.shift() ?? "",
        originalText: null,
        language: "en",
        task: opts?.task ?? "transcribe",
        translated: false,
        latencyMs: 140,
      }),
    };

    const controller = new LiveSubtitlesController({
      modelsCacheDir: join(dir, "models"),
      platform: "linux",
      acquireSpeakerEars: (on) => {
        if (!on) {
          speakerEars?.stop();
          speakerEars = null;
          return null;
        }
        speakerEars ??= new ShipEars({
          seconds: 5,
          spawn: () => {
            speakerRecorder = new FakeRecorder();
            return speakerRecorder as unknown as EarsProcess;
          },
        });
        speakerEars.start();
        return speakerEars;
      },
      spawnLocalMic: () => {
        const rec = new FakeRecorder();
        micRecorders.push(rec);
        return rec as unknown as EarsProcess;
      },
      getTranscriber: () => fakeTranscriber,
      overlay,
      vad: fakeVad,
      now: () => nowMs,
    });

    // Calls mode with includeMicInCalls: false -> strictly fail-closed (0 local mic recorders!).
    controller.syncGate({
      config: {
        ...DEFAULT_LIVE_SUBTITLES_CONFIG,
        enabled: true,
        mode: "calls",
        includeMicInCalls: false,
      },
      handsOff: false,
      screenLocked: false,
    });
    expect(micRecorders).toHaveLength(0);
    expect(controller.getStatus().micActive).toBe(false);
    // Feeding local samples while disabled must be ignored (fail-closed).
    controller.feedLocalMicSamples(makeToneSamples(SUBTITLE_VAD_FRAME * 14, 0.16));
    controller.feedLocalMicSamples(makeSilenceSamples(SUBTITLE_VAD_FRAME * 20));
    await controller.drainForTests();
    expect(controller.getTelemetry().captionCount).toBe(0);

    // Opt in to includeMicInCalls -> local mic recorder starts cleanly.
    controller.syncGate({
      config: {
        ...DEFAULT_LIVE_SUBTITLES_CONFIG,
        enabled: true,
        mode: "calls",
        includeMicInCalls: true,
      },
      handsOff: false,
      screenLocked: false,
    });
    expect(micRecorders).toHaveLength(1);
    expect(controller.getStatus().micActive).toBe(true);

    const activeMic = micRecorders[0];
    if (!activeMic) throw new Error("Expected local mic recorder");
    const emitCallSpeaker = (samples: Float32Array): void => {
      if (!speakerRecorder) throw new Error("Expected call speaker recorder");
      speakerRecorder.emitFloatSamples(samples);
    };

    // 1. Remote caller speaks through ShipEars.
    emitCallSpeaker(makeToneSamples(SUBTITLE_VAD_FRAME * 14, 0.15));
    emitCallSpeaker(makeSilenceSamples(SUBTITLE_VAD_FRAME * 18));
    await controller.drainForTests();

    // 2. Echo bleed on local mic within 3s is suppressed cleanly.
    nowMs += 600;
    activeMic.emitFloatSamples(makeToneSamples(SUBTITLE_VAD_FRAME * 14, 0.15));
    activeMic.emitFloatSamples(makeSilenceSamples(SUBTITLE_VAD_FRAME * 18));
    await controller.drainForTests();
    expect(controller.getTelemetry().droppedEchoDuplicates).toBe(1);

    // 3. Genuine local reply appears labeled "You" alongside "Remote".
    nowMs += 800;
    activeMic.emitFloatSamples(makeToneSamples(SUBTITLE_VAD_FRAME * 14, 0.16));
    activeMic.emitFloatSamples(makeSilenceSamples(SUBTITLE_VAD_FRAME * 18));
    await controller.drainForTests();

    const active = controller.getTelemetry().activeCaptions;
    expect(active).toHaveLength(2);
    expect(active[0]).toMatchObject({
      speaker: "remote",
      speakerLabel: "Remote",
      text: "Hey, can we move the standup to 3 PM?",
    });
    expect(active[1]).toMatchObject({
      speaker: "local",
      speakerLabel: "You",
      text: "Sure, 3 PM works great for me.",
    });

    // 4. Mute local mic -> recorder killed immediately and micActive flips false.
    controller.setMicMuted(true);
    expect(activeMic.killed).toBe(true);
    expect(controller.getStatus().micActive).toBe(false);
    expect(controller.getStatus().micMuted).toBe(true);

    await controller.dispose();
  });
});

describe("Live Subtitles — Click-Through Overlay, KWin Wayland Helper & Settings UI", () => {
  it("positions the click-through subtitles overlay bottom-center on KWin Wayland with keepAbove, zero focus theft, zero print calls, and strict CSP/DOM safety", () => {
    // 1. Verify bottom-center geometry calculation with headroom for 2 dual-line & 3 Calls cards.
    const bounds = computeSubtitleOverlayBounds({ x: 0, y: 0, width: 2560, height: 1400 });
    expect(bounds.width).toBe(960);
    expect(bounds.height).toBe(320);
    expect(bounds.x).toBe(800);
    expect(bounds.y + bounds.height).toBe(1400 - 44);
    const bounds1080 = computeSubtitleOverlayBounds({ x: 0, y: 0, width: 1920, height: 1040 });
    expect(bounds1080.height).toBe(320);

    // 2. Execute generated KWin script against a realistic Plasma 6 KWin stand-in.
    const script = subtitlesOverlayHelperScript({
      appId: "astra-navi-desktop",
      title: "Astra Navi Subtitles",
      bottomMarginPx: 44,
      ownPid: 4242,
    });
    expect(script).not.toMatch(/\bprint\s*\(/);
    expect(script).not.toMatch(/\bconsole\./);

    const activeTarget = {
      internalId: "win-game",
      pid: 9999,
      resourceClass: "mpv",
      caption: "Anime Episode 01",
      deleted: false,
      output: { name: "DP-2" },
      frameGeometry: { x: 2560, y: 0, width: 1920, height: 1080 },
    };
    const subtitleWin = {
      internalId: "win-subs",
      pid: 4242,
      resourceClass: "electron", // unpackaged Electron resourceClass differs from appId -> matched via OWN_PID!
      caption: "Astra Navi Subtitles",
      deleted: false,
      keepAbove: false,
      skipTaskbar: false,
      skipPager: false,
      skipSwitcher: false,
      onAllDesktops: false,
      frameGeometry: { x: 0, y: 0, width: 960, height: 320 },
      frameGeometryChanged: { connect: vi.fn() },
    };
    const stageWin = {
      internalId: "win-stage",
      pid: 4242,
      resourceClass: "electron",
      caption: "Astra Navi Desktop",
      deleted: false,
      keepAbove: false,
      frameGeometry: { x: 2200, y: 900, width: 280, height: 430 },
    };

    const windowAddedListeners: Array<(w: unknown) => void> = [];
    let activeWindowSetterCalled = false;
    const workspace = {
      currentDesktop: 1,
      activeScreen: { name: "DP-1" },
      get activeWindow() {
        return activeTarget;
      },
      set activeWindow(_v: unknown) {
        activeWindowSetterCalled = true;
      },
      windowList: () => [activeTarget, stageWin, subtitleWin],
      windowAdded: { connect: (fn: (w: unknown) => void) => windowAddedListeners.push(fn) },
      windowActivated: { connect: vi.fn() },
      screensChanged: { connect: vi.fn() },
      virtualScreenGeometryChanged: { connect: vi.fn() },
      clientArea: (_area: number, screenOrWin: { name?: string }) =>
        screenOrWin?.name === "DP-2"
          ? { x: 2560, y: 0, width: 1920, height: 1040 }
          : { x: 0, y: 0, width: 2560, height: 1400 },
    };

    vm.runInNewContext(script, { workspace, KWin: { PlacementArea: 0 } });

    expect(activeWindowSetterCalled).toBe(false); // Zero focus theft!
    expect(subtitleWin.keepAbove).toBe(true);
    expect(subtitleWin.skipTaskbar).toBe(true);
    expect(subtitleWin.skipPager).toBe(true);
    expect(subtitleWin.skipSwitcher).toBe(true);
    expect(subtitleWin.onAllDesktops).toBe(true);
    // Placed bottom-center of active window's display DP-2 (2560..4480, height 1040).
    expect(subtitleWin.frameGeometry).toEqual({
      x: 2560 + (1920 - 960) / 2,
      y: 1040 - 320 - 44,
      width: 960,
      height: 320,
    });
    // Main stage window was never touched by the subtitles helper.
    expect(stageWin.keepAbove).toBe(false);
    expect(stageWin.frameGeometry).toEqual({ x: 2200, y: 900, width: 280, height: 430 });

    // 3. Verify overlay HTML/CSP/preload/windowSecurity invariants.
    const csp = buildAppPageCspHeader("subtitles");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("'unsafe-inline'");

    const overlaySrc = readFileSync(join(ROOT, "src/main/subtitlesOverlay.ts"), "utf8");
    expect(overlaySrc).toContain("focusable: false");
    expect(overlaySrc).toContain("setIgnoreMouseEvents(true, { forward: true })");
    expect(overlaySrc).toContain("showInactive()");
    expect(overlaySrc).not.toMatch(/\bwin\.focus\s*\(/);
    expect(existsSync(join(ROOT, "src/preload/subtitles.ts"))).toBe(true);
    expect(existsSync(join(ROOT, "src/renderer/subtitles.html"))).toBe(true);

    // 4. Verify SubtitleCaptionBuffer clears and expires cleanly.
    const buf = new SubtitleCaptionBuffer();
    buf.apply({
      speaker: "media",
      text: "Hello world",
      language: "en",
      translated: false,
      isFinal: true,
      nowMs: 1000,
      fadeMs: 2000,
      maxVisible: 2,
    });
    expect(buf.snapshot(1500)).toHaveLength(1);
    expect(buf.snapshot(3500)).toHaveLength(0);
  });

  it("defaults off in Settings, persists liveSubtitles switches and mode to config, enforces Companion posture off, and updates live status", async () => {
    const companionPreset = POSTURE_PRESETS.find((p) => p.id === "companion");
    expect(companionPreset?.patch.liveSubtitles).toEqual({
      enabled: false,
      includeMicInCalls: false,
    });

    const settingsPage = await openSettingsPage();
    openedSettingsPages.push(settingsPage);

    expect(settingsPage.input("liveSubtitles").checked).toBe(false);
    expect(settingsPage.config.value.liveSubtitles.enabled).toBe(false);
    expect(settingsPage.config.value.liveSubtitles.mode).toBe("ja-en");
    expect(settingsPage.config.value.liveSubtitles.dualLine).toBe(true);
    expect(settingsPage.config.value.liveSubtitles.includeMicInCalls).toBe(false);
    expect(settingsPage.byId("liveSubtitles-status").textContent).toContain(
      DEFAULT_LIVE_SUBTITLES_OFF_DETAIL,
    );
    expect(settingsPage.input("liveSubtitles-includeMicInCalls").disabled).toBe(true);

    // Toggle Live Subtitles ON and switch to Calls mode.
    settingsPage.click("liveSubtitles");
    await settingsPage.settle();
    expect(settingsPage.config.value.liveSubtitles.enabled).toBe(true);
    expect(settingsPage.input("liveSubtitles").checked).toBe(true);

    const modeSelect = settingsPage.byId("liveSubtitles-mode") as unknown as { value: string };
    modeSelect.value = "calls";
    settingsPage.fire(settingsPage.byId("liveSubtitles-mode"), "change");
    await settingsPage.settle();
    expect(settingsPage.config.value.liveSubtitles.mode).toBe("calls");
    expect(settingsPage.input("liveSubtitles-includeMicInCalls").disabled).toBe(false);

    // Opt in to Calls local mic and verify persistence.
    settingsPage.click("liveSubtitles-includeMicInCalls");
    await settingsPage.settle();
    expect(settingsPage.config.value.liveSubtitles.includeMicInCalls).toBe(true);

    const saved = await settingsPage.savedConfig();
    expect(saved["liveSubtitles"]).toMatchObject({
      enabled: true,
      mode: "calls",
      dualLine: true,
      includeMicInCalls: true,
    });
  }, testLimit(30_000));
});
