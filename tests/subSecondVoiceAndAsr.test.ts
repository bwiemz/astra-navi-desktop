import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DuplexSpeechToSpeechPipeline } from "../src/core/multimodal.ts";
import { ShipEars, SHIP_EARS_RATE, type EarsProcess } from "../src/core/shipEars.ts";
import type { SpokenAudio, VoiceBackend } from "../src/core/voice/backend.ts";
import {
  buildQwenTtsCppArgs,
  DEFAULT_VOICE_SESSION_MODE,
  FullDuplexHangoutSidecarClient,
  QWEN3_TTS_CHECKPOINT_ROLES,
  Qwen3AsrMultilingualClient,
  Qwen3StreamingTtsBackend,
  resolveVoiceSessionMode,
  validateQwen3CheckpointConfig,
} from "../src/core/voice/experimentalMultilingualVoice.ts";
import {
  MOONSHINE_V2_STT_MODELS,
  MoonshineV2StreamingGate,
  type MoonshineStreamingEvent,
} from "../src/core/voice/listener.ts";
import {
  LIGHTWEIGHT_CPU_TTS_CATALOG,
  PhononStreamingTtsBackend,
  PocketTtsStreamingBackend,
} from "../src/core/voice/onnxVoice.ts";
import { Speaker } from "../src/core/voice/speaker.ts";
import {
  buildDualLanguagePromptDirective,
  DualLanguageSegmenter,
  parseDualLanguageReply,
  type DualLanguageSubtitlePair,
} from "../src/core/voice/speechText.ts";
import {
  DEFAULT_REFERENCE_TRAILING_SILENCE_SEC,
  packageClonedVoiceArchive,
  padTrailingSilence,
} from "../src/core/voiceCloneStudio.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function makeTone(sampleRate: number, seconds: number, freqHz = 220, amp = 0.25): Float32Array {
  const out = new Float32Array(Math.round(sampleRate * seconds));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

describe("Phase 3.2: faster-qwen3-tts / qwentts.cpp streaming, checkpoint roles, 0.5s silence pad & x-vector-only", () => {
  it("exposes explicit Base / VoiceDesign / CustomVoice checkpoint-role descriptors and validates invalid configs", () => {
    expect(Object.keys(QWEN3_TTS_CHECKPOINT_ROLES).sort()).toEqual([
      "base",
      "custom-voice",
      "voice-design",
    ]);
    expect(QWEN3_TTS_CHECKPOINT_ROLES.base.requiresReferenceClip).toBe(true);
    expect(QWEN3_TTS_CHECKPOINT_ROLES.base.supportsXVectorOnly).toBe(true);
    expect(QWEN3_TTS_CHECKPOINT_ROLES["voice-design"].supportedTiers).toEqual(["qwen3-tts-1.7b"]);
    expect(QWEN3_TTS_CHECKPOINT_ROLES["custom-voice"].description).toMatch(/curated|preset/i);

    // VoiceDesign on 0.6B must fail validation
    const badTier = validateQwen3CheckpointConfig({
      tier: "qwen3-tts-0.6b",
      checkpointRole: "voice-design",
      voiceDesignPrompt: "Warm cheerful navigator",
    });
    expect(badTier.ok).toBe(false);
    expect(badTier.errors[0]).toMatch(/qwen3-tts-1\.7b/i);

    // VoiceDesign missing prompt fails validation
    const noPrompt = validateQwen3CheckpointConfig({
      tier: "qwen3-tts-1.7b",
      checkpointRole: "voice-design",
    });
    expect(noPrompt.ok).toBe(false);

    // x-vector-only on custom-voice fails validation
    const badXvec = validateQwen3CheckpointConfig({
      tier: "qwen3-tts-0.6b",
      checkpointRole: "custom-voice",
      xVectorOnly: true,
    });
    expect(badXvec.ok).toBe(false);

    expect(
      () =>
        new Qwen3StreamingTtsBackend({
          endpointUrl: "http://127.0.0.1:9090",
          tier: "qwen3-tts-0.6b",
          checkpointRole: "voice-design",
          voiceDesignPrompt: "Bright voice",
        }),
    ).toThrow(/Invalid Qwen3-TTS checkpoint configuration/i);
  });

  it("pads reference clips with 0.5 s trailing silence by default and supports x-vector-only mode & step-by-step streaming", async () => {
    const sr = 24_000;
    const rawClip = makeTone(sr, 1.0, 210);
    const padded = padTrailingSilence(rawClip, sr);
    expect(padded.length).toBe(rawClip.length + Math.round(sr * DEFAULT_REFERENCE_TRAILING_SILENCE_SEC));
    // Verify trailing 0.5 s is exact digital silence
    for (let i = rawClip.length; i < padded.length; i += 1) {
      expect(padded[i]).toBe(0);
    }

    const capturedRequests: Record<string, unknown>[] = [];
    const pcmChunk = Buffer.alloc(16);
    pcmChunk.writeInt16LE(8000, 0);
    pcmChunk.writeInt16LE(-8000, 2);

    const backend = new Qwen3StreamingTtsBackend({
      endpointUrl: "http://127.0.0.1:9191",
      engine: "faster-qwen3-tts",
      tier: "qwen3-tts-1.7b",
      checkpointRole: "base",
      xVectorOnly: true,
      fetchImpl: async (_url, init) => {
        capturedRequests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(pcmChunk, { status: 200 });
      },
    });

    backend.setReferenceVoice(rawClip, sr, "Ignored transcript when x-vector-only is enabled");
    const ref = backend.getReferenceVoice();
    expect(ref).not.toBeNull();
    expect(ref?.trailingSilenceSec).toBe(0.5);
    expect(ref?.xVectorOnly).toBe(true);
    expect(ref?.transcript).toBe("");
    // Encoded PCM16 bytes = padded samples * 2
    const decodedBytes = Buffer.from(ref?.audioPcm16Base64 ?? "", "base64").byteLength;
    expect(decodedBytes).toBe(padded.length * 2);

    async function* tokenStream(): AsyncGenerator<string> {
      yield "Systems nominal, ";
      yield "all checks passed! ";
      yield "Standing by.";
    }

    const emitted = [];
    for await (const chunk of backend.synthesizeTextStream(tokenStream(), "en")) {
      emitted.push(chunk);
    }
    expect(emitted.length).toBe(3);
    expect(capturedRequests.length).toBe(3);
    expect(capturedRequests[0]?.["engine"]).toBe("faster-qwen3-tts");
    expect(capturedRequests[0]?.["checkpoint_role"]).toBe("base");
    expect(capturedRequests[0]?.["stream_mode"]).toBe("step-by-step");
    expect(capturedRequests[0]?.["x_vector_only"]).toBe(true);
    expect(capturedRequests[2]?.["is_final_step"]).toBe(true);

    // qwentts.cpp argv builder enforces safe LAN bind + explicit flags
    const cppArgs = buildQwenTtsCppArgs({
      modelPath: "/models/Qwen3-TTS-12Hz-1.7B-Base.gguf",
      checkpointRole: "base",
      referenceAudioPath: "/voices/ref.wav",
      xVectorOnly: true,
      port: 9192,
    });
    expect(cppArgs).toContain("--checkpoint-role");
    expect(cppArgs).toContain("base");
    expect(cppArgs).toContain("--x-vector-only");
    expect(cppArgs).toContain("--step-stream");
    expect(() =>
      buildQwenTtsCppArgs({
        modelPath: "/models/m.gguf",
        checkpointRole: "base",
        host: "8.8.8.8",
      }),
    ).toThrow(/non-LAN/i);
  });

  it("pads 0.5 s trailing silence into packaged voice-ref.wav inside voiceCloneStudio", async () => {
    const sr = 24_000;
    const len = sr * 5;
    const cleanClip = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const sec = i / sr;
      cleanClip[i] =
        sec >= 1 && sec <= 4.2
          ? 0.25 * Math.sin(2 * Math.PI * 210 * sec)
          : 0.0005 * Math.sin(2 * Math.PI * 60 * sec);
    }

    const dir = await makeTempDir("astra-vc-pad-");
    const srcDir = join(dir, "src");
    await mkdir(srcDir, { recursive: true });
    await writeFile(join(srcDir, "avatar.vrm"), Buffer.from("glTF\x02\x00\x00\x00\x00\x00\x00\x00"));
    const outBundle = join(dir, "padded.bundle");

    const res = await packageClonedVoiceArchive({
      samples: cleanClip,
      sampleRate: sr,
      transcript: "Hello Captain",
      bundleDir: srcDir,
      outBundleFile: outBundle,
      manifest: {
        version: "1.0.0",
        id: "pad-test",
        name: "Pad Test",
        author: "Tester",
        license: "MIT",
        modelEntry: "avatar.vrm",
        modelFormat: "vrm",
      },
    });
    expect(res.trailingSilenceSec).toBe(0.5);
    expect(res.paddedSampleCount).toBe(len + Math.round(sr * 0.5));
    const wavBytes = await readFile(join(srcDir, "voice-ref.wav"));
    expect(wavBytes.byteLength).toBe(44 + res.paddedSampleCount * 2);
  });
});

describe("Phase 3.2: Lightweight CPU TTS (Pocket TTS / Phonon) & Multilingual ASR (Qwen3-ASR / Moonshine v2)", () => {
  it("streams CPU-only audio via PocketTtsStreamingBackend and PhononStreamingTtsBackend alongside Kokoro-82M", async () => {
    expect(LIGHTWEIGHT_CPU_TTS_CATALOG.map((c) => c.id)).toEqual([
      "kokoro-82m",
      "pocket-tts",
      "phonon",
    ]);
    expect(LIGHTWEIGHT_CPU_TTS_CATALOG.every((c) => c.vramMb === 0)).toBe(true);

    expect(
      () => new PocketTtsStreamingBackend({ endpointUrl: "https://evil.example.com/tts" }),
    ).toThrow(/non-LAN/i);
    expect(
      () => new PhononStreamingTtsBackend({ endpointUrl: "http://1.1.1.1:8080" }),
    ).toThrow(/non-LAN/i);

    const tone = makeTone(24_000, 0.12, 240);
    let capturedRefLen = 0;
    const pocket = new PocketTtsStreamingBackend({
      voice: "alba",
      runner: {
        async *synthesizeClause(_text, opts) {
          capturedRefLen = opts.referenceAudio?.length ?? 0;
          yield { samples: tone.subarray(0, 1440), sampleRate: 24_000 };
          yield { samples: tone.subarray(1440), sampleRate: 24_000 };
        },
      },
    });
    pocket.setReferenceClip(makeTone(24_000, 1.0, 200), 24_000);
    const pocketChunks = [];
    for await (const c of pocket.synthesizeStream("First sentence. Second sentence!", "en")) {
      pocketChunks.push(c);
    }
    expect(pocketChunks.length).toBe(4);
    expect(capturedRefLen).toBe(36_000); // 1.0 s + default 0.5 s silence pad
    expect(pocket.vramBytes).toBe(0);

    const phononPcm = Buffer.alloc(12);
    phononPcm.writeInt16LE(7000, 0);
    phononPcm.writeInt16LE(-7000, 2);
    const phonon = new PhononStreamingTtsBackend({
      endpointUrl: "http://127.0.0.1:9200",
      fetchImpl: async () => new Response(phononPcm, { status: 200 }),
    });
    expect(phonon.supports("ja")).toBe(true);
    const phononAudio = await phonon.synthesize("おはよう！", "ja");
    expect(phononAudio.samples.length).toBe(6);
  });

  it("streams multilingual Qwen3-ASR-0.6B/1.7B (native SSE & vLLM OpenAI) and gates Moonshine v2 streaming partials", async () => {
    // 1. Native SSE streaming Qwen3-ASR-1.7B
    const sseBody = [
      `data: ${JSON.stringify({ delta: "Hello ", text: "Hello", language: "en", is_final: false })}\n`,
      `data: ${JSON.stringify({ delta: "艦長", text: "Hello 艦長", language: "ja", is_final: true })}\n`,
      `data: [DONE]\n`,
    ].join("\n");

    const asrNative = new Qwen3AsrMultilingualClient({
      endpointUrl: "http://127.0.0.1:9300",
      model: "Qwen3-ASR-1.7B",
      apiStyle: "native",
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sseBody));
              controller.close();
            },
          }),
          { status: 200 },
        ),
    });

    async function* audioChunks(): AsyncGenerator<Float32Array> {
      yield makeTone(16_000, 0.25, 220);
      yield makeTone(16_000, 0.25, 240);
    }

    const events = [];
    for await (const ev of asrNative.transcribeStream(audioChunks())) {
      events.push(ev);
    }
    expect(events).toHaveLength(2);
    expect(events[1]?.isFinal).toBe(true);
    expect(events[1]?.text).toBe("Hello 艦長");

    // 2. vLLM OpenAI /v1/audio/transcriptions mode
    let seenVllmPath = "";
    const asrVllm = new Qwen3AsrMultilingualClient({
      endpointUrl: "http://192.168.1.40:8000",
      model: "Qwen3-ASR-0.6B",
      apiStyle: "vllm-openai",
      fetchImpl: async (url) => {
        seenVllmPath = new URL(String(url)).pathname;
        return new Response(JSON.stringify({ text: "チェック完了", language: "ja" }), { status: 200 });
      },
    });
    const vllmRes = await asrVllm.transcribePcm(makeTone(16_000, 0.5, 220), 16_000, ["ja"]);
    expect(seenVllmPath).toBe("/v1/audio/transcriptions");
    expect(vllmRes.text).toBe("チェック完了");

    // 3. ShipEars.transcribeRecentWithAsr
    const fakeStdout = new EventEmitter();
    const fakeProc = Object.assign(new EventEmitter(), {
      stdout: fakeStdout,
      kill: () => true,
    }) as unknown as EarsProcess;
    const ears = new ShipEars({ seconds: 2, spawn: () => fakeProc });
    ears.start();
    const sampleBuf = Buffer.alloc(16_000 * 4);
    for (let i = 0; i < 16_000; i += 1) {
      sampleBuf.writeFloatLE(0.25 * Math.sin((2 * Math.PI * 220 * i) / SHIP_EARS_RATE), i * 4);
    }
    fakeStdout.emit("data", sampleBuf);
    const earsRes = await ears.transcribeRecentWithAsr(1, asrVllm);
    expect(earsRes.text).toBe("チェック完了");
    ears.stop();

    // 4. Moonshine v2 Streaming Gate stability window + finalization + reset
    expect(MOONSHINE_V2_STT_MODELS.small).toContain("moonshine-streaming");
    const hypotheses = [
      "open the",
      "open the terminal",
      "open the terminal now",
      "open the terminal now",
    ];
    let decodeStep = 0;
    const partials: MoonshineStreamingEvent[] = [];
    const finals: MoonshineStreamingEvent[] = [];
    const gate = new MoonshineV2StreamingGate({
      tier: "small",
      hopMs: 160,
      endSilenceMs: 320,
      stabilityWindow: 2,
      decodeWindow: async () => hypotheses[Math.min(decodeStep++, hypotheses.length - 1)] ?? "",
      onPartial: (ev) => partials.push(ev),
      onFinal: (ev) => finals.push(ev),
    });

    const voicedFrame = makeTone(16_000, 0.16, 220, 0.2);
    const silentFrame = new Float32Array(Math.round(16_000 * 0.16));

    // Leading silence stays gated off
    expect(await gate.pushFrame(silentFrame, 0.05)).toBeNull();
    expect(gate.isSpeaking).toBe(false);

    // Voiced frames emit partials with stabilized common word prefix
    await gate.pushFrame(voicedFrame, 0.9);
    await gate.pushFrame(voicedFrame, 0.9);
    await gate.pushFrame(voicedFrame, 0.9);
    expect(partials.length).toBe(3);
    expect(partials[1]?.stablePrefix).toBe("open the");
    expect(partials[2]?.stablePrefix).toBe("open the terminal");

    // Trailing silence commits final transcript
    await gate.pushFrame(silentFrame, 0.05);
    const committed = await gate.pushFrame(silentFrame, 0.05);
    expect(committed?.isFinal).toBe(true);
    expect(committed?.text).toBe("open the terminal now");
    expect(finals).toHaveLength(1);
    expect(gate.isSpeaking).toBe(false);
  });
});

describe("Phase 3.2: Dual-Language Voice Mode (Japanese voice + English subtitles) & Full-Duplex Hangout Transport", () => {
  it("pairs spoken target-language sentences with user-language subtitles in streaming DualLanguageSegmenter and Speaker", async () => {
    const directive = buildDualLanguagePromptDirective({
      enabled: true,
      spokenLanguage: "ja",
      subtitleLanguage: "en",
    });
    expect(directive).toContain("<speak>");
    expect(directive).toContain("<sub>");
    expect(directive).toContain("Japanese");
    expect(directive).toContain("English");

    const raw =
      "<speak>おはよう、艦長！</speak><sub>Good morning, Captain!</sub>" +
      "<speak>準備はばっちりだよ。</speak><sub>Everything is all set.</sub>";
    const parsed = parseDualLanguageReply(raw, {
      enabled: true,
      spokenLanguage: "ja",
      subtitleLanguage: "en",
    });
    expect(parsed).toEqual([
      {
        index: 0,
        spokenText: "おはよう、艦長！",
        spokenLanguage: "ja",
        subtitleText: "Good morning, Captain!",
        subtitleLanguage: "en",
      },
      {
        index: 1,
        spokenText: "準備はばっちりだよ。",
        spokenLanguage: "ja",
        subtitleText: "Everything is all set.",
        subtitleLanguage: "en",
      },
    ]);

    // Streaming delta check
    const segmenter = new DualLanguageSegmenter({
      enabled: true,
      spokenLanguage: "ja",
      subtitleLanguage: "en",
    });
    const streamedPairs: DualLanguageSubtitlePair[] = [];
    for (const ch of raw) {
      streamedPairs.push(...segmenter.push(ch));
    }
    streamedPairs.push(...segmenter.flush());
    expect(streamedPairs).toHaveLength(2);
    expect(streamedPairs[0]?.spokenText).toBe("おはよう、艦長！");
    expect(streamedPairs[0]?.subtitleText).toBe("Good morning, Captain!");

    // Speaker end-to-end dual-language synthesis + synchronized subtitle delivery
    const synthCalls: { text: string; language: string }[] = [];
    const stubBackend: VoiceBackend = {
      label: "stub-ja",
      supports: (lang) => lang === "ja" || lang === "en",
      warm: async () => undefined,
      synthesize: async (sentence, language): Promise<SpokenAudio> => {
        synthCalls.push({ text: sentence, language });
        return { samples: makeTone(24_000, 0.1, 240), sampleRate: 24_000 };
      },
      rest: async () => undefined,
      dispose: async () => undefined,
    };

    const audioMetas: { text: string; subtitleText?: string; spokenLanguage?: string; subtitleLanguage?: string }[] = [];
    const subtitles: DualLanguageSubtitlePair[] = [];

    const speaker = new Speaker({
      backend: stubBackend,
      language: "en",
      dualLanguage: {
        enabled: true,
        spokenLanguage: "ja",
        subtitleLanguage: "en",
        onSubtitle: (pair) => subtitles.push(pair),
      },
      onAudio: (_samples, _rate, meta) => {
        if (meta) audioMetas.push(meta);
      },
      onError: (msg) => {
        throw new Error(msg);
      },
    });

    speaker.push(raw);
    speaker.end();
    await new Promise((r) => setTimeout(r, 40));

    expect(synthCalls).toEqual([
      { text: "おはよう、艦長！", language: "ja" },
      { text: "準備はばっちりだよ。", language: "ja" },
    ]);
    expect(subtitles).toHaveLength(2);
    expect(audioMetas[0]?.text).toBe("おはよう、艦長！");
    expect(audioMetas[0]?.spokenLanguage).toBe("ja");
    expect(audioMetas[0]?.subtitleText).toBe("Good morning, Captain!");
    expect(audioMetas[0]?.subtitleLanguage).toBe("en");
  });

  it("keeps turn-based STT->LLM->TTS default for tool calling and streams opt-in Haru-4B / MiniCPM-o 4.5 Hangout sidecar", async () => {
    expect(DEFAULT_VOICE_SESSION_MODE).toBe("turn-based");
    expect(resolveVoiceSessionMode({}).mode).toBe("turn-based");
    expect(resolveVoiceSessionMode({ optInHangoutMode: true, toolCallingRequired: true })).toMatchObject({
      mode: "turn-based",
      allowsToolCalling: true,
      requiresTurnBasedHandoff: true,
    });
    expect(resolveVoiceSessionMode({ optInHangoutMode: true, sidecarReady: false }).mode).toBe("turn-based");
    expect(
      resolveVoiceSessionMode({ optInHangoutMode: true, toolCallingRequired: false, sidecarReady: true }),
    ).toMatchObject({
      mode: "hangout-duplex",
      allowsToolCalling: false,
    });

    expect(
      () =>
        new FullDuplexHangoutSidecarClient({
          endpointUrl: "https://public.example.com",
          model: "haru-4b",
        }),
    ).toThrow(/non-LAN/i);

    const pcmBuf = Buffer.alloc(8);
    pcmBuf.writeInt16LE(10_000, 0);
    pcmBuf.writeInt16LE(-10_000, 2);
    const sse = [
      `data: ${JSON.stringify({ text_delta: "Hey Captain! ", audio_pcm_s16le_base64: pcmBuf.toString("base64"), sample_rate: 24_000 })}\n`,
      `data: ${JSON.stringify({ text_delta: "Ready to hang out?", done: true })}\n`,
    ].join("\n");

    let interruptCalled = false;
    const client = new FullDuplexHangoutSidecarClient({
      endpointUrl: "http://127.0.0.1:9400",
      model: "minicpm-o-4.5",
      fetchImpl: async (url) => {
        if (String(url).endsWith("/v1/duplex/interrupt")) {
          interruptCalled = true;
          return new Response("ok", { status: 200 });
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sse));
              controller.close();
            },
          }),
          { status: 200 },
        );
      },
    });
    expect(client.supportsToolCalling).toBe(false);

    const receivedAudio: Float32Array[] = [];
    const pipeline = new DuplexSpeechToSpeechPipeline({
      enabled: true,
      transport: client,
      silenceEndpointMs: 100,
      onAudioChunk: (samples) => receivedAudio.push(samples),
    });

    await pipeline.pushAudioFrame(makeTone(16_000, 0.1, 220, 0.2), 0);
    const outcome = await pipeline.pushAudioFrame(new Float32Array(1600), 150);
    expect(outcome?.replyText).toBe("Hey Captain! Ready to hang out?");
    expect(outcome?.metrics.usedNativeS2s).toBe(true);
    expect(receivedAudio.length).toBe(1);

    await client.notifyInterrupt();
    expect(interruptCalled).toBe(true);
  });
});
