import { z } from "zod";
import { ALL_OPENAI_SERVER_PRESET_IDS } from "../../shared/openaiPresets.ts";
import { isReservedCalendarName, MAX_CALENDARS, whyNotThisCalendar } from "../agenda.ts";
import { MACHINE_HOST, MACHINE_NAME, MACHINE_USER } from "../fleet.ts";
import { MAX_MCP_SERVERS, McpServerConfigSchema } from "../mcpClient.ts";
import { MAX_VOCABULARY_ENTRIES, VocabularyEntrySchema } from "../vocabulary.ts";

export const CalendarSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    // Counted in characters as a person counts them, the way a name is cut when it is taken.
    .refine((name) => Array.from(name).length <= 40)
    // Her own list's name is hers alone.
    .refine((name) => !isReservedCalendarName(name)),
  source: z
    .string()
    .max(500)
    .refine((source) => whyNotThisCalendar(source) === null),
});

export const ConnectorConfigEntrySchema = z
  .object({
    enabled: z.boolean().default(false),
    scopeConfirmed: z.boolean().default(false),
    scopeConfirmedAt: z.string().nullable().default(null),
    sources: z.array(z.string().max(500)).max(64).default([]),
  })
  .prefault({});

/**
 * Schema for optional `>= 16 GB` local / pinned-LAN Expressive GPU TTS (`V-4b` / `VO-3A`).
 * Strictly default-OFF (`enabled: false`) and `R-2` consent-gated (`userConsented: false`)
 * so default installs run zero-Python `kokoro-js` ONNX with zero network requests.
 */
export const ExpressiveGpuTtsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  userConsented: z.boolean().default(false),
  mode: z.enum(["off", "local-gpu", "lan-pinned"]).default("off"),
  engine: z
    .enum(["qwen3-tts", "kokoro-gpu", "chatterbox-turbo", "openai-audio-wav"])
    .default("qwen3-tts"),
  provider: z.string().max(80).default("qwen3-tts"),
  endpointUrl: z.string().max(300).default(""),
  endpointPath: z.string().max(160).optional(),
  model: z.string().max(120).default("qwen3-tts-0.6b"),
  voice: z.string().max(80).default("astra"),
  sampleRate: z.number().int().min(8_000).max(48_000).default(24_000),
  responseFormat: z.enum(["pcm_s16le", "wav"]).default("pcm_s16le"),
  pinnedCertSha256: z.string().max(96).default(""),
  caCertPem: z.string().max(16_384).optional(),
  timeoutMs: z.number().int().min(500).max(60_000).default(12_000),
  minVramGb: z.number().int().min(8).max(192).default(16),
  minFreeVramGb: z.number().min(0).max(192).default(2.0),
  allowBelow16GbOverride: z.boolean().default(false),
  authTokenEnv: z.string().max(128).optional(),
  authToken: z.string().max(512).default(""),
});

export const InferenceConfigSchema = z
  .object({
    provider: z.enum(["local", "openai-compatible"]).default("local"),
    preset: z.enum(ALL_OPENAI_SERVER_PRESET_IDS).default("ollama"),
    baseUrl: z.string().max(300).default(""),
    model: z.string().max(200).default(""),
    apiKey: z.string().max(400).default(""),
    /**
     * Local GGUF inference engine preference (`"auto"` promotes managed loopback `llama-server`
     * when both a verified `llama-server` binary and local GGUF exist on disk, falling back to
     * built-in `node-llama-cpp` otherwise; backed by §24 live 212-case `PROMOTE` gate).
     */
    localEngine: z.enum(["auto", "llama-server", "node-llama-cpp"]).optional(),
    /** v8.2 / v9.2 Execution Engine profile (gated; falls back to speculative-ar-default) + opt-in RWKV-7 GGUF. */
    executionEngineProfile: z
      .enum([
        "speculative-ar-default",
        "lumine2-streaming",
        "rwkv7-o1-recurrent",
        "block-diffusion-optin",
        "mamba3-mimo-optin",
        "titans-shadow-optin",
        "huginn-looped-optin",
      ])
      .optional(),
    rwkvModelPath: z.string().max(400).optional(),
    /**
     * Managed local loopback `llama-server` backend (`R-7`).
     * Binds strictly to `127.0.0.1` with a per-launch random bearer token and optional `--mmproj`.
     */
    managedLlamaServer: z
      .object({
        enabled: z.boolean().default(false),
        modelPath: z.string().max(400).default(""),
        modelId: z.string().max(200).default(""),
        mmprojPath: z.string().max(400).default(""),
        binaryPath: z.string().max(300).default(""),
        port: z.number().int().min(0).max(65535).default(0),
        enableMtp: z.boolean().default(false),
        speculativeMode: z
          .enum([
            "auto",
            "none",
            "mtp",
            "eagle3",
            "external_draft",
            "ngram-mod",
            "ngram-map-k4v",
            "draft-simple",
            "draft-dflash",
            "draft-dflash2",
            "draft-mtp,ngram-mod",
          ])
          .optional(),
        draftModelPath: z.string().max(400).optional(),
        preferTurboQuant: z.boolean().optional(),
        preferExpectedAttention: z.boolean().optional(),
        asymmetricKv: z.boolean().optional(),
        kvCacheKeyPrecision: z.enum(["f16", "f8_e4m3", "q8_0", "q4_0"]).optional(),
        kvCacheValuePrecision: z.enum(["f16", "f8_e4m3", "q8_0", "q4_0"]).optional(),
        enableHiddenStateProbe: z.boolean().optional(),
        cpuMoeLayers: z.number().int().min(1).max(256).nullable().default(null),
        /** The same as with nothing saved (`DEFAULT_PARALLEL_SLOTS`). */
        parallelSlots: z.number().int().min(1).max(8).default(2),
        /** One-time marker: an older version wrote one slot by itself; from here on a one is chosen. */
        singleSlotChosen: z.boolean().optional(),
        rpcTunnels: z
          .array(
            z.discriminatedUnion("mode", [
              z.object({
                id: z.string().max(80).optional(),
                mode: z.literal("mtls"),
                fullMirrorTrusted: z.boolean(),
                remoteHost: z.string().min(1).max(255),
                remotePort: z.number().int().min(1).max(65535),
                localEndpoint: z.string().max(120).optional(),
                expectedServerCertSha256: z.string().min(1).max(128),
                clientCertPem: z.string().min(1).max(16_384),
                clientKeyPem: z.string().min(1).max(16_384),
                caCertPem: z.string().max(16_384).optional(),
                connectTimeoutMs: z.number().int().min(100).max(60_000).optional(),
              }),
              z.object({
                id: z.string().max(80).optional(),
                mode: z.literal("ssh"),
                fullMirrorTrusted: z.boolean(),
                remoteHost: z.string().min(1).max(255),
                sshPort: z.number().int().min(1).max(65535).optional(),
                localEndpoint: z.string().min(1).max(120),
                remoteLoopbackTarget: z.string().min(1).max(120),
                strictHostKeyChecking: z.boolean(),
                expectedHostKeyFingerprint: z.string().max(160).optional(),
                sshUser: z.string().max(120).optional(),
              }),
            ]),
          )
          .max(8)
          .optional(),
      })
      .optional(),
  })
  .prefault({});

export const VoiceConfigSchema = z
  .object({
    /**
     * "full": the designed voice (every language; needs a graphics card and a one-time
     * set-up). "light": a small built-in voice (English only; runs anywhere).
     * "auto": full when it has been set up, light otherwise.
     */
    engine: z.enum(["auto", "full", "light"]).default("auto"),
    /** Which designed voice the full engine uses: a file name in assets/voice, without ".wav". */
    design: z.string().default("perky"),
    /** Which built-in voice the light engine uses. */
    name: z.string().default("af_heart"),
    speed: z.number().min(0.5).max(2).default(1.05),
    /**
     * Keep the microphone on from the moment she starts, and wake when her name is said,
     * the way a smart speaker does. Speech that does not start with her name is ignored.
     */
    alwaysListening: z.boolean().default(false),
    /**
     * Other names she answers to besides "AI-chan", for example "Computer". Worth
     * setting when speech recognition keeps mishearing her name in your voice.
     */
    otherNames: z.array(z.string().max(40)).max(5).default([]),
    /**
     * Words he taught her in Settings: how they are spelled, misheard and said. One entry
     * that will not do is left out by itself; it must not cost the other voice settings.
     */
    vocabulary: z
      .preprocess(
        (given) =>
          Array.isArray(given)
            ? given
                .flatMap((entry) => {
                  const taken = VocabularyEntrySchema.safeParse(entry);
                  return taken.success ? [taken.data] : [];
                })
                .slice(0, MAX_VOCABULARY_ENTRIES)
            : [],
        z.array(VocabularyEntrySchema).max(MAX_VOCABULARY_ENTRIES),
      )
      .default([]),
    /** With the microphone on, only answer speech that starts with her name. */
    needsName: z.boolean().default(false),
    /** When she speaks her replies: only when you spoke to her, always, or never. */
    speak: z.enum(["when-spoken-to", "always", "never"]).default("when-spoken-to"),
    /** Optional `>= 16 GB` local / pinned-LAN Expressive GPU TTS (default-OFF, R-2 consent-gated). */
    expressiveGpuTts: ExpressiveGpuTtsConfigSchema.optional(),
    /** Opt-in streaming voice cascade (`MoonshineV2StreamingGate` + software AEC3 + read-only prefetch; off by default). */
    streamingCascade: z.boolean().optional(),
    /** Opt-in taint-guarded local Omni Audio Ear routing (`omniAudioInput.ts`, WhisperInject-defended; off by default). */
    omniAudioEar: z.boolean().optional(),
    /** Opt-in full-duplex Talker-Reasoner spoken turn orchestrator (preserves MCP10 & OutcomeLedger; off by default). */
    talkerReasoner: z.boolean().optional(),
    /** Smart Turn v3 semantic endpointing completion threshold (`0.35..0.95`, default `0.65`). */
    smartTurnThreshold: z.number().min(0.35).max(0.95).optional(),
    /** Emit subtle non-interrupting avatar backchannel nods on Smart Turn v3 hesitation holds (`> 600 ms`, default `true`). */
    smartTurnHoldNod: z.boolean().optional(),
    /** Phase v8.1 Policy-Split Thinker-Talker full-duplex voice settings (Hibiki/Mimi BYO opt-in default OFF). */
    duplexVoice: z
      .object({
        enabled: z.boolean().default(true),
        bargeIn: z.boolean().default(true),
        speechEndpointUrl: z.string().max(240).default(""),
        hibikiMimiByoOptIn: z.boolean().default(false),
        noisyRoomAutoFallback: z.boolean().default(true),
        preferredTalkerMode: z.enum(["auto", "http-audio-speech", "apache2-pcm-cascade"]).default("auto"),
      })
      .optional(),
  })
  .prefault({});

export const SightConfigSchema = z
  .object({
    /** She may look at the screen whenever it helps, without asking each time. */
    withoutAsking: z.boolean().default(false),
    /**
     * She keeps an eye on the screen all the time: which program is in front and what
     * it shows. Nothing she sees this way is written to disk.
     */
    watch: z.boolean().default(false),
    /** Programs she never reads while watching, besides the built-in list (password managers and the like). */
    watchSkip: z.array(z.string().max(60)).max(30).default([]),
    /** Prefer local `llama-server` + `mmproj` native multimodal vision over Florence-2 when installed. */
    nativeVision: z.boolean().default(true),
    /** Optional explicit path to `llama-server` executable (empty = auto-detect on PATH). */
    llamaServerPath: z.string().max(300).default(""),
    /** Optional user-run loopback multimodal server (http://127.0.0.1:<port>) instead of managed spawn. */
    visionEndpoint: z.string().max(240).default(""),
    /**
     * Phase v7.2 visual grounding sidecar tier:
     * - `"brain-mmproj-2pass"` (default, +0 GB VRAM): active multimodal brain + 2-pass native-DPI crop.
     * - `"gta1-7b"`: SPDX-verified Apache-2.0 GTA1-7B GGUF opt-in specialist (~4.5 GB VRAM).
     * - `"ui-tars-1.5-7b"`: SPDX-verified Apache-2.0 UI-TARS-1.5-7B GGUF opt-in specialist (~4.7 GB VRAM).
     */
    groundingTier: z
      .enum(["brain-mmproj-2pass", "gta1-7b", "ui-tars-1.5-7b"])
      .default("brain-mmproj-2pass"),
  })
  .prefault({});

export const HandsConfigSchema = z
  .object({
    /**
     * She may work inside other programs: press their buttons and menus, fill in their
     * fields, click and type. Each program is still asked about before she starts.
     */
    inPrograms: z.boolean().default(false),
  })
  .prefault({});

export const FleetConfigSchema = z
  .object({
    /** The user's other machines she may reach over SSH, each added and let in by the user. */
    machines: z
      .array(
        z.object({
          id: z.string().regex(/^[a-f0-9]{8,40}$/),
          // The same checks as when one is added, so a hand-edited file cannot slip an
          // option or an address in another form past them.
          name: z.string().regex(MACHINE_NAME),
          host: z.string().max(253).regex(MACHINE_HOST),
          port: z.number().int().min(1).max(65535).default(22),
          user: z.string().regex(MACHINE_USER),
          /** She may run the plain status commands there without asking each time. */
          lookWithoutAsking: z.boolean().default(false),
          /** Explicit user opt-in allowing sensitive context when offloading to this host. */
          fullMirrorTrusted: z.boolean().optional(),
        }),
      )
      .max(24)
      .default([]),
  })
  .prefault({});

export const HearingConfigSchema = z
  .object({
    /**
     * She keeps the last minute and a half of what the PC played in memory, so she can
     * be asked what was just said. Never written to disk.
     */
    pcAudio: z.boolean().default(false),
    /** Narrowed V-6b RAM-only AcousticEventClassifier (match_found / alarm only, off by default). */
    acousticEvents: z.boolean().default(false),
  })
  .prefault({});

export const LiveSubtitlesConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    mode: z.enum(["ja-en", "auto-en", "transcribe", "calls"]).default("ja-en"),
    dualLine: z.boolean().default(true),
    includeMicInCalls: z.boolean().default(false),
    callsTranslateToEnglish: z.boolean().default(false),
    fadeSeconds: z.number().min(2).max(20).default(6),
  })
  .prefault({});

export const SelfRepairConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    maxAttempts: z.number().int().min(3).max(20).default(10),
  })
  .prefault({});

export const NoticesConfigSchema = z
  .object({
    /**
     * She may read the desktop's notifications, so she can be asked what one said.
     * They carry other people's words, so this is off until the user switches it on.
     * What she reads is kept in memory only, never written to disk.
     */
    read: z.boolean().default(false),
    /** Programs whose notifications she never reads, besides the built-in list (password managers and the like). */
    skip: z.array(z.string().max(60)).max(30).default([]),
  })
  .prefault({});

export const AgendaConfigSchema = z
  .object({
    /**
     * The user's calendars, which she reads and never changes: each a file on this PC
     * or the private address of a calendar feed. Only the user adds these, in Settings.
     */
    // One entry that will not do (edited by hand, or written under an older rule) is
    // left out by itself. It must not cost the user every other setting in the file.
    calendars: z
      .preprocess(
        (given) =>
          Array.isArray(given)
            ? given
                .flatMap((entry) => {
                  const taken = CalendarSchema.safeParse(entry);
                  return taken.success ? [taken.data] : [];
                })
                .slice(0, MAX_CALENDARS)
            : [],
        z.array(CalendarSchema).max(MAX_CALENDARS),
      )
      .default([]),
    /** She says so this many minutes before something on the agenda starts. 0: never. */
    headsUpMinutes: z.number().int().min(0).max(120).default(15),
  })
  .prefault({});

export const DevicesConfigSchema = z
  .object({
    /** Other devices on the home network may talk to her through a page she serves. */
    station: z.boolean().default(false),
    stationPort: z.number().int().min(1024).max(65535).default(47821),
    /** Opt-in strict X25519MLKEM768-only TLS on Station (default false for phone/browser TLS 1.3 compat). */
    stationStrictPqcOnly: z.boolean().default(false),
    /** Reminders are also sent to the paired phone (KDE Connect) when one is in reach. */
    pingPhone: z.boolean().default(false),
  })
  .prefault({});

export const SovereignRecoveryConfigSchema = z
  .object({
    slip39Backup: z
      .object({
        fingerprintSha256: z.string().regex(/^[0-9a-f]{64}$/),
        identifier: z.number().int().min(0).max(65535),
        groupThreshold: z.number().int().min(1).max(16),
        groupCount: z.number().int().min(1).max(16),
        groups: z
          .array(z.object({ label: z.string().max(64), memberThreshold: z.number().int().min(1).max(16), memberCount: z.number().int().min(1).max(16) }))
          .max(16),
        extendable: z.boolean(),
        hasPassphrase: z.boolean(),
        createdAt: z.string().max(64),
      })
      .nullable()
      .default(null),
  })
  .prefault({});

export const SearchConfigSchema = z
  .object({
    /** Base address of a SearXNG the user runs, for example "http://localhost:8888". */
    searxngUrl: z.string().nullable().default(null),
    /** A Brave Search API key the user obtained themselves. */
    braveApiKey: z.string().nullable().default(null),
    /** The most searches she may send to Brave in one calendar month. 0 means no limit. */
    braveMonthlyLimit: z.number().int().min(0).max(1_000_000).default(1000),
  })
  .prefault({});

export const HelperModelsConfigSchema = z
  .object({
    /**
     * The recall model (multilingual-e5-small), which finds her notes by meaning. Without
     * it she finds them by their words. Allowed in setup, Settings or the CLI.
     */
    recall: z.boolean().default(false),
    /** Florence-2, which describes a picture of the screen. Without it she reads its text only. */
    florence2: z.boolean().default(false),
    /** Moonshine Base, which turns English speech at the microphone into words. */
    moonshine: z.boolean().default(false),
    /** Whisper Small: speech in other languages, what the PC played, a phone's voice note. */
    whisper: z.boolean().default(false),
    /** Silero VAD, which tells when someone is speaking into the microphone. */
    vad: z.boolean().default(false),
    /** Kokoro-82M, her built-in voice. Without it her replies are text only. */
    kokoro: z.boolean().default(false),
    /** Qwen3-TTS, which the optional Python voice downloads itself the first time it speaks. */
    qwenTts: z.boolean().default(false),
    /** nli-deberta-v3-xsmall-ONNX, which verifies reply spans on CPU against live turn evidence. */
    nliSpanVerifier: z.boolean().default(false),
  })
  .prefault({});

export const CharacterConfigSchema = z
  .object({
    /** How the companion addresses the user ("Captain" by default, custom name, or "" for no fixed title). */
    userAddress: z.string().max(40).default("Captain"),
    /** Companion display name (empty = default "Astra Navi"). */
    displayName: z.string().max(40).default(""),
    /** Optional short greeting style note. */
    greetingStyle: z.string().max(160).default(""),
    /** Extra personality traits layered into the persona prompt. */
    traits: z.array(z.string().max(160)).max(8).default([]),
    /** True for Astra's classic third-person style ("Astra thinks…"); false for natural first-person ("I"). */
    speakInThirdPerson: z.boolean().default(true),
    /** Optional short backstory/bio from an imported persona card or character bundle. */
    bio: z.string().max(800).default(""),
    /** Where the active character settings came from. */
    source: z.enum(["default", "custom", "bundle", "card"]).default("default"),
    /** Name of the active imported persona card or character bundle. */
    sourceName: z.string().max(80).default(""),
    /** True when the persona originated from an untrusted external import (e.g. SOUL.md). */
    untrusted: z.boolean().default(false),
    /** One-time migration marker so existing multi-word custom names preserve first-word wake alias once. */
    wakeAliasMigrated: z.boolean().optional(),
  })
  .prefault({});

export const CompanionConfigSchema = z
  .object({
    /** Agency Slider: "delegate" | "copilot" (default) | "socratic_mentor". */
    agencyMode: z.enum(["delegate", "copilot", "socratic_mentor"]).default("copilot"),
  })
  .prefault({});

export const ImportedPersonaConfigSchema = z
  .object({
    from: z.enum(["openclaw", "hermes"]),
    importedAt: z.string().max(40),
    sourceName: z.string().max(80).default(""),
    displayName: z.string().max(40).default(""),
    userAddress: z.string().max(40).optional(),
    greetingStyle: z.string().max(160).default(""),
    traits: z.array(z.string().max(160)).max(8).default([]),
    speakInThirdPerson: z.boolean().default(true),
    bio: z.string().max(800).default(""),
  })
  .nullable()
  .default(null);

export const AvatarFramingConfigSchema = z
  .record(
    z.string().regex(/^[a-f0-9]{8,64}$/),
    z
      .object({
        scale: z.number().min(0.45).max(2.2).default(1),
        offsetX: z.number().min(-0.6).max(0.6).default(0),
        offsetY: z.number().min(-0.6).max(0.6).default(0),
        rimLight: z.number().min(0.4).max(1.8).default(1),
        outlineThickness: z.number().min(0).max(2.5).default(1),
      })
      .prefault({}),
  )
  .default({});

export const TheseTwoConfigSchema = z
  .object({
    /** Keep the accessibility switch on while she runs, so Firefox selections can be read. Off by default. */
    keepAccessibilityOn: z.boolean().default(false),
    /** The one-time line about Chrome's accessibility flag has been said. */
    chromeNoteShown: z.boolean().default(false),
  })
  .prefault({});

export const HotkeysConfigSchema = z
  .object({
    pushToTalk: z.string().max(40).default("CommandOrControl+Shift+Space"),
    summonHide: z.string().max(40).default("Alt+Shift+A"),
    clickThrough: z.string().max(40).default(""),
    /** "These two" (8A): marks what he selected, A then B. */
    markSelection: z.string().max(40).default("Alt+Shift+M"),
    /** "These two": forgets both marks. Unbound unless he picks one. */
    dismissMarks: z.string().max(40).default(""),
  })
  .prefault({});

export const HardwareConfigSchema = z
  .object({
    vramBudgetProfile: z
      .enum(["auto", "8gb", "12gb", "16gb", "24gb", "32gb", "enterprise"])
      .default("auto"),
    /** Optional host CPU RAM cap in MiB (0 = automatic, <= 8192 MiB on 16 GB hosts). */
    cpuRamCapMb: z.number().int().min(0).max(262_144).default(0),
  })
  .prefault({});

export const McpConfigSchema = z
  .object({
    servers: z
      .preprocess(
        (given) =>
          Array.isArray(given)
            ? given
                .flatMap((entry) => {
                  const taken = McpServerConfigSchema.safeParse(entry);
                  return taken.success ? [taken.data] : [];
                })
                .slice(0, MAX_MCP_SERVERS)
            : [],
        z.array(McpServerConfigSchema).max(MAX_MCP_SERVERS),
      )
      .default([]),
  })
  .prefault({});

export const Tier10ConfigSchema = z
  .object({
    workerMesh: z.boolean().default(false),
    modelCascade: z.boolean().default(false),
    loraSubAgents: z.boolean().default(false),
    predictivePrewarm: z.boolean().default(false),
    pushEvents: z.boolean().default(false),
    hardwareTelemetry: z.boolean().default(false),
    sessionContinuity: z.boolean().default(false),
    causalDryRun: z.boolean().default(false),
    skillCompiler: z.boolean().default(false),
    microSandbox: z.boolean().default(false),
    episodicCalibration: z.boolean().default(false),
    attentionArbiter: z.boolean().default(false),
    nightlyHygiene: z.boolean().default(false),
    fullDuplexVoice: z.boolean().default(false),
    phonemeVisemes: z.boolean().default(false),
    selfDistillation: z.boolean().default(false),
    signedPlugins: z.boolean().default(false),
    nativeMultimodal: z.boolean().default(false),
    householdIsolation: z.boolean().default(false),
    stationFederation: z.boolean().default(false),
  })
  .prefault({});

export const Wave2ConfigSchema = z
  .object({
    vaultRoots: z.array(z.string().max(400)).max(16).default([]),
    lanPeers: z
      .array(
        z.object({
          id: z.string().regex(/^[a-zA-Z0-9._-]{2,64}$/),
          label: z.string().min(1).max(80),
          endpoint: z.string().max(240),
          publicKeyPem: z.string().max(2048),
          pairedAt: z.string(),
        }),
      )
      .max(24)
      .default([]),
    enabledPlugins: z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/)).max(32).default([]),
    /**
     * What the user has connected each plugin to, keyed by plugin id. `destinations` are the
     * extra host:port pairs (or http/ws URLs) the plugin may reach through the network broker,
     * on top of its manifest's mcpServer; `settings` are handed to the plugin as
     * `context.settings` (for example a Home Assistant URL and token). Empty by default.
     */
    pluginConnections: z
      .record(
        z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
        z.object({
          destinations: z.array(z.string().max(300)).max(8).default([]),
          settings: z
            .record(
              z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
              z.union([
                z.string().max(4000),
                z.number(),
                z.boolean(),
                z.array(z.string().max(400)).max(16),
              ]),
            )
            .default({}),
          /**
           * For each token or password in `settings`, the one address (`scheme://host:port`)
           * it was saved for; a secret is given to a plugin run only while its connection
           * still points there (`pluginSettingsForRun`).
           */
          secretOrigins: z
            .record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/), z.string().max(300))
            .optional(),
        }),
      )
      .default({}),
  })
  .prefault({});
