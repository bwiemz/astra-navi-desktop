import { constants as fsConstants, existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { isReservedCalendarName, MAX_CALENDARS, whyNotThisCalendar } from "./agenda.ts";
import { assertDataDirWritable } from "./dataDirFreeze.ts";
import { writeFileDurably } from "./durableFile.ts";
import { MACHINE_HOST, MACHINE_NAME, MACHINE_USER } from "./fleet.ts";
import { collectConfigSecrets, mergeConfigSecrets } from "./configSecrets.ts";
import { CustomBrainRegistrySchema } from "./customBrainModel.ts";
import { LANGUAGE_CODES } from "./languages.ts";
import { isStrictLoopbackHost, validateListenerBindHost } from "./listenerSecurity.ts";
import { MAX_MCP_SERVERS, McpServerConfigSchema, type McpServerConfig } from "./mcpClient.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { privacyChoicesSchema } from "./privacyLifecycle.ts";
import {
  MAX_VOCABULARY_ENTRIES,
  VocabularyEntrySchema,
  type VocabularyEntry,
} from "./vocabulary.ts";
import {
  CONFIG_REJECTED_FILE,
  CONFIG_SEALED_FILE,
  getAtConfigPath,
  MAX_PLAIN_CONFIG_BYTES,
  mergeOverConfig,
  setAtConfigPath,
  splitConfigPath,
  type RejectedConfig,
  type SealedConfigStorage,
} from "./sealedConfig.ts";
import { ALL_OPENAI_SERVER_PRESET_IDS } from "../shared/openaiPresets.ts";
import { extractSafeLegacyFirstWordAlias, sanitizeLegacyWakeAliases } from "./wakeName.ts";
import { IFC_ENFORCEMENT_MODES, type IfcEnforcementMode } from "./shadowIfc.ts";

const CalendarSchema = z.object({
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

const ConnectorConfigEntrySchema = z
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

export const ConfigSchema = z.object({
  /**
   * Which language model she thinks with: "auto" (picked for this computer), "small",
   * "standard", "large", "xl", or the full path of any GGUF model file.
   */
  brain: z.string().default("auto"),
  /** How much conversation she can hold in mind at once, in tokens. More uses more memory. */
  contextSize: z.number().int().min(4096).max(131072).default(16384),
  /** How long she may think to herself before answering, in tokens. 0 answers at once. */
  thinkingTokens: z.number().int().min(0).max(4096).default(256),
  /** Free the model's memory after this many minutes without a message. 0 keeps it loaded. */
  idleUnloadMinutes: z.number().min(0).max(1440).default(10),
  /**
   * While a game is running, give the graphics card's memory back a minute after each
   * reply instead of after the usual wait; and with the brain on "auto", take the small
   * brain when the standard one no longer fits beside what is on the card.
   */
  yieldToGames: z.boolean().default(true),
  /**
   * While a game is running, hold back what she would bring up by herself and tell it
   * as one thing when the game ends; and show reminders and the like at once as plain
   * notices, without waking her and loading her model onto the card the game is using.
   */
  quietInGames: z.boolean().default(true),
  /**
   * Hold the conversation in less graphics memory. Only for the built-in brains: the
   * setting has not been tried with other model files, and is ignored for them.
   */
  leanMemory: z.boolean().default(false),
  /**
   * Offer her, for each message, a core of everyday tools and the ones the message looks
   * to be about, in place of every tool every time: about 3,000 tokens less to hold in
   * mind. Off until asked for. Measured on the small brain: neither better nor worse at
   * choosing, with a router that always guessed right (see `toolRouter.ts`).
   */
  fittingTools: z.boolean().default(false),
  /**
   * Phase v7.0 2-tier immutable deferred tool scaling (`tool_search` + `invoke_tool` in `< 2,200`
   * Tier-0 prefix tokens): `"auto"` engages automatically at `>= 100` tools, `"on"` engages at
   * `> 45` tools, `"off"` keeps legacy flat routing.
   */
  deferredToolCatalog: z.enum(["auto", "on", "off"]).default("auto"),
  /**
   * Write the record of each reply (what was asked, the tools on offer, each call and its
   * answer, what she said, which checks stepped in) to a file in her data folder. The
   * last few are always kept in memory for the page that shows them; this keeps them
   * across restarts, for `npm run export-pairs`. Off until asked for: the file is as
   * private as the conversation itself.
   */
  keepTraces: z.boolean().default(false),
  /** The language she speaks and listens in. */
  language: z.enum(LANGUAGE_CODES).default("en"),
  /**
   * Optional OpenAI-compatible inference backend (Ollama, LM Studio, llama-server,
   * or another workstation on the local network). Built-in local GGUF remains the default.
   */
  inference: z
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
          parallelSlots: z.number().int().min(1).max(8).default(1),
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
    .prefault({}),
  voice: z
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
    .prefault({}),
  /** Her hands are off the controls: she can look things up and talk, and change nothing. */
  handsOff: z.boolean().default(false),
  /** Explicit user privacy choices persisted across vault lock/unlock, Game Mode, Hands-Off, and daemon restarts. */
  privacyChoices: privacyChoicesSchema.optional(),
  /**
   * Phase v5.1 Value-Level Information Flow Control (`CaMeL`/`FIDES`) enforcement mode.
   * - `"enforced"` (default): active dual-lattice control-flow integrity + confidentiality enforcement.
   * - `"shadow"`: strictly non-enforcing observation alongside v4 turn-level taint lock.
   * - `"legacy_turn_lock"`: instant kill-switch fallback to v4 coarse turn-level taint lock.
   */
  ifcEnforcementMode: z.enum(IFC_ENFORCEMENT_MODES).default("enforced"),
  /** When the app was first started: the day the two of them met. */
  firstMetAt: z.string().nullable().default(null),
  /** Keep past conversations on this computer so she can look back at what was said. */
  keepConversations: z.boolean().default(true),
  sight: z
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
    .prefault({}),
  hands: z
    .object({
      /**
       * She may work inside other programs: press their buttons and menus, fill in their
       * fields, click and type. Each program is still asked about before she starts.
       */
      inPrograms: z.boolean().default(false),
    })
    .prefault({}),
  fleet: z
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
    .prefault({}),
  hearing: z
    .object({
      /**
       * She keeps the last minute and a half of what the PC played in memory, so she can
       * be asked what was just said. Never written to disk.
       */
      pcAudio: z.boolean().default(false),
      /** Narrowed V-6b RAM-only AcousticEventClassifier (match_found / alarm only, off by default). */
      acousticEvents: z.boolean().default(false),
    })
    .prefault({}),
  /**
   * Opt-in click-through live subtitles & translation overlay (RAM-only, off by default).
   * Reuses ShipEars speaker loopback audio and local multilingual Whisper Small; optional
   * Calls mode local mic captioning is strictly opt-in and fail-closed.
   */
  liveSubtitles: z
    .object({
      enabled: z.boolean().default(false),
      mode: z.enum(["ja-en", "auto-en", "transcribe", "calls"]).default("ja-en"),
      dualLine: z.boolean().default(true),
      includeMicInCalls: z.boolean().default(false),
      callsTranslateToEnglish: z.boolean().default(false),
      fadeSeconds: z.number().min(2).max(20).default(6),
    })
    .prefault({}),
  /**
   * Self-repair: the supervisor repairs one of her own parts when it breaks, and tells the
   * user only after `maxAttempts` tries have failed.
   */
  selfRepair: z
    .object({
      enabled: z.boolean().default(true),
      maxAttempts: z.number().int().min(3).max(20).default(10),
    })
    .prefault({}),
  notices: z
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
    .prefault({}),
  agenda: z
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
    .prefault({}),
  devices: z
    .object({
      /** Other devices on the home network may talk to her through a page she serves. */
      station: z.boolean().default(false),
      stationPort: z.number().int().min(1024).max(65535).default(47821),
      /** Opt-in strict X25519MLKEM768-only TLS on Station (default false for phone/browser TLS 1.3 compat). */
      stationStrictPqcOnly: z.boolean().default(false),
      /** Reminders are also sent to the paired phone (KDE Connect) when one is in reach. */
      pingPhone: z.boolean().default(false),
    })
    .prefault({}),
  /** Non-secret metadata tracking active sovereign recovery shard backups (ZERO secret bytes). */
  sovereignRecovery: z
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
    .prefault({}),
  /**
   * Optional: a search engine of the user's own. Without either she still looks things up
   * in open sources (Wikipedia and others) and, failing that, in her own browser.
   */
  search: z
    .object({
      /** Base address of a SearXNG the user runs, for example "http://localhost:8888". */
      searxngUrl: z.string().nullable().default(null),
      /** A Brave Search API key the user obtained themselves. */
      braveApiKey: z.string().nullable().default(null),
      /** The most searches she may send to Brave in one calendar month. 0 means no limit. */
      braveMonthlyLimit: z.number().int().min(0).max(1_000_000).default(1000),
    })
    .prefault({}),
  /**
   * Helper models fetched from Hugging Face the first time they are needed. Each stays off
   * until the user says yes, so none is downloaded unasked; one already on disk is used.
   * Turning on the feature that uses a model is not that yes. The keys are the ones in
   * `helperModels.ts`, which says what each model is for and what it weighs.
   */
  helperModels: z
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
    .prefault({}),
  /** While on, she only speaks first about things you asked for (reminders, jobs you started). */
  doNotDisturb: z.boolean().default(false),
  /** A short status briefing the first time she is started each day. */
  morningBriefing: z.boolean().default(true),
  /** When each kind of problem was last raised, so a restart does not announce it again. */
  alertsRaised: z.record(z.string(), z.number()).default({}),
  /** The day (YYYY-MM-DD) the last briefing was given. */
  lastBriefingDay: z.string().nullable().default(null),
  /** Whether the user has completed the initial 60-second setup wizard. */
  onboardingComplete: z.boolean().default(false),
  /** Whether power-user controls and diagnostics are expanded in Settings. */
  advancedSettings: z.boolean().default(false),
  /** Whether the startup/model notice has been shown at least once. */
  noticeShown: z.boolean().default(false),
  /**
   * Set once her sealed record of imported skills (`ImportedSkillRecord`) has been written
   * here: from then on a missing record was lost, not never made, and every skill present
   * is taken for an imported one. Kept in her sealed settings, apart from the record.
   */
  importedSkillRecordKept: z.boolean().default(false),
  /** Optional selected custom character bundle directory name or path. */
  characterBundle: z.string().max(300).nullable().default(null),
  /** Active character/persona layer (user address, companion identity, traits, imported card or bundle). */
  character: z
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
    .prefault({}),
  /** Adaptive anti-deskilling & collaboration controls (v9.1 Track 2). */
  companion: z
    .object({
      /** Agency Slider: "delegate" | "copilot" (default) | "socratic_mentor". */
      agencyMode: z.enum(["delegate", "copilot", "socratic_mentor"]).default("copilot"),
    })
    .prefault({}),
  /**
   * A persona read from another agent's SOUL.md during an import, held for the owner to read.
   * Nothing here is ever put into her instructions: the owner adopts any of it only by typing
   * it into the character fields themselves.
   */
  importedPersona: z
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
    .default(null),
  /** Desktop presentation mode: transparent always-on-top overlay or solid opaque docked window. */
  windowMode: z.enum(["floating", "solid-docked"]).default("floating"),
  /** Caps 3D stage FPS and resolution scaling for battery-conscious laptops. */
  lowPowerStage: z.boolean().default(false),
  /**
   * "Full frame rate on any refresh rate" (G28): average frame pacing for the stage, so a 144 or
   * 165 Hz display gets the full rate instead of 48 or 55. Off by default; low power wins.
   */
  stageFullFrameRate: z.boolean().default(false),
  /**
   * Opt-in local webcam presence & gentle head-parallax tracking on the real stage.
   * Strictly off by default; frames stay in volatile renderer RAM only (zero disk writes, zero network egress).
   */
  webcamPresence: z.boolean().default(false),
  /**
   * Opt-in Hologram Mode: off-axis 3D projection camera driven by RAM-only webcam head tracking
   * plus natural eye contact and active-window glancing (geometry-only, zero titles/frames saved).
   * Strictly off by default.
   */
  hologramMode: z.boolean().default(false),
  /**
   * Opt-in Window Perching: sits Astra's floating stage on the active desktop window's title bar,
   * follows drags/resizes across monitors, and steps out of the cursor's way without stealing focus.
   * Strictly off by default; pauses & restores on Hands-Off, Game Mode, fullscreen, lock, or private windows.
   */
  windowPerching: z.boolean().default(false),
  /** She flies to the window her tools are working in, and reaches for the control. On by default; off keeps her where she is. */
  goWhereSheWorks: z.boolean().default(true),
  /** Per-model camera zoom/offset and lighting/outline framing keyed by model hash. */
  avatarFraming: z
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
    .default({}),
  /** "These two" (8A): marking two things he selected. Nothing here is ever turned on by her. */
  theseTwo: z
    .object({
      /** Keep the accessibility switch on while she runs, so Firefox selections can be read. Off by default. */
      keepAccessibilityOn: z.boolean().default(false),
      /** The one-time line about Chrome's accessibility flag has been said. */
      chromeNoteShown: z.boolean().default(false),
    })
    .prefault({}),
  /** Global desktop shortcuts (Electron Accelerator format, empty = unbound). */
  hotkeys: z
    .object({
      pushToTalk: z.string().max(40).default("CommandOrControl+Shift+Space"),
      summonHide: z.string().max(40).default("Alt+Shift+A"),
      clickThrough: z.string().max(40).default(""),
      /** "These two" (8A): marks what he selected, A then B. */
      markSelection: z.string().max(40).default("Alt+Shift+M"),
      /** "These two": forgets both marks. Unbound unless he picks one. */
      dismissMarks: z.string().max(40).default(""),
    })
    .prefault({}),
  /** Hardware VRAM budget tier override & host CPU RAM RSS cap tuning (`ResourceGovernor`). */
  hardware: z
    .object({
      vramBudgetProfile: z
        .enum(["auto", "8gb", "12gb", "16gb", "24gb", "32gb", "enterprise"])
        .default("auto"),
      /** Optional host CPU RAM cap in MiB (0 = automatic, <= 8192 MiB on 16 GB hosts). */
      cpuRamCapMb: z.number().int().min(0).max(262_144).default(0),
    })
    .prefault({}),
  /** Enterprise / BYO custom Hugging Face GGUF, local GGUF, and LAN OpenAI-compatible brain registry. */
  customBrain: CustomBrainRegistrySchema.prefault({}),
  /** External MCP servers configured explicitly by the user in Settings (never added by the model). */
  mcp: z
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
    .prefault({}),
  /**
   * Tier 10 experimental capabilities: strictly default-off until opted in. An older config may
   * still hold `semanticBridges`, a switch that changed nothing; it is dropped on load.
   */
  tier10: z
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
    .prefault({}),
  /** One-time migration marker for checking pre-existing `tier10.microSandbox` availability. */
  microSandboxChecked: z.boolean().default(false),
  /** Wave 2 (`v1.2`) opt-in management settings: empty & disabled by default for v1.0/v1.1 parity. */
  wave2: z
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
    .prefault({}),
  /** Per-task model bindings, privacy data-routing rules, and speculative cascade preferences. */
  routing: z
    .object({
      bindings: z
        .record(
          z.string().max(80),
          z.object({
            provider: z.enum(["local-llama", "mlx", "openai", "anthropic", "gemini"]),
            modelId: z.string().max(200),
            baseUrl: z.string().max(300).optional(),
            preset: z.enum(ALL_OPENAI_SERVER_PRESET_IDS).optional(),
          }),
        )
        .default({}),
      rules: z
        .array(
          z.object({
            id: z.string().max(80),
            priority: z.number().int().min(0).max(10_000).default(100),
            pathGlobs: z.array(z.string().max(300)).max(20).optional(),
            appNames: z.array(z.string().max(80)).max(64).optional(),
            dataKinds: z.array(z.string().max(80)).max(20).optional(),
            mode: z.enum(["local-only", "local-or-lan", "cloud-redacted", "cloud-allowed"]),
            reason: z.string().max(240).optional(),
          }),
        )
        .max(64)
        .default([]),
      cascadeEnabled: z.boolean().default(false),
      /** Optional escalation target for Small->Large cascades (`R-7`, null = none). */
      cascadeTarget: z
        .object({
          provider: z.enum(["local-llama", "mlx", "openai", "anthropic", "gemini"]),
          modelId: z.string().max(200),
          baseUrl: z.string().max(300).optional(),
          preset: z.enum(ALL_OPENAI_SERVER_PRESET_IDS).optional(),
          tlsCertSha256: z.string().max(96).optional(),
          apiKey: z.string().max(400).optional(),
          estimatedVramBytes: z.number().nonnegative().optional(),
        })
        .nullable()
        .optional(),
      /**
       * Optional Game-Mode LAN GPU Failover (`R-7`, strictly OFF by default).
       * Requires `https://` on a verified private LAN host plus a 64-hex DER SHA-256 TLS pin.
       */
      gameModeLanFailover: z
        .object({
          enabled: z.boolean().default(false),
          baseUrl: z.string().max(300).default(""),
          modelId: z.string().max(200).default(""),
          tlsCertSha256: z.string().max(96).default(""),
          apiKey: z.string().max(400).default(""),
          preset: z.enum(ALL_OPENAI_SERVER_PRESET_IDS).default("llama-server"),
          clientCertPem: z.string().max(16_384).optional(),
          clientKeyPem: z.string().max(16_384).optional(),
          caCertPem: z.string().max(16_384).optional(),
        })
        .optional(),
    })
    .prefault({}),
  /** Optional cloud/remote model provider credentials and endpoints (write-only API keys). */
  providers: z
    .object({
      openai: z
        .object({
          enabled: z.boolean().default(false),
          baseUrl: z.string().max(300).default("https://api.openai.com/v1"),
          model: z.string().max(200).default("gpt-4.1"),
          apiKey: z.string().max(400).default(""),
        })
        .prefault({}),
      anthropic: z
        .object({
          enabled: z.boolean().default(false),
          baseUrl: z.string().max(300).default("https://api.anthropic.com"),
          model: z.string().max(200).default("claude-sonnet-4-6"),
          apiKey: z.string().max(400).default(""),
          claude45Migrated: z.boolean().optional(),
        })
        .prefault({}),
      gemini: z
        .object({
          enabled: z.boolean().default(false),
          baseUrl: z.string().max(300).default("https://generativelanguage.googleapis.com"),
          model: z.string().max(200).default("gemini-2.5-flash"),
          apiKey: z.string().max(400).default(""),
        })
        .prefault({}),
    })
    .prefault({}),
  /** Offline reduced mode settings. */
  offline: z
    .object({
      forced: z.boolean().default(false),
      /**
       * Off unless the user turns it on: it reads the network interfaces and sends a HEAD
       * request to a configured provider every minute to learn whether it is online.
       */
      autoDetect: z.boolean().default(false),
      /**
       * Set once a config has had auto-detection turned off by the change of default: in a
       * config written before it, `autoDetect: true` was the old default, not a choice.
       */
      autoDetectDefaultOff: z.boolean().optional(),
    })
    .prefault({}),
  /** Optional local & LAN listener servers: ALL Off by default until explicitly enabled in Settings. */
  listeners: z
    .object({
      localApi: z
        .object({
          enabled: z.boolean().default(false),
          host: z
            .string()
            .trim()
            .max(120)
            .default("127.0.0.1")
            .refine((h) => isStrictLoopbackHost(h), {
              message: "localApi.host must be a strict loopback address (127.0.0.1, ::1, localhost).",
            }),
          port: z.number().int().min(0).max(65535).default(47822),
          bearerToken: z.string().max(512).default(""),
          allowedNamespaces: z.array(z.string().max(64)).max(16).default([""]),
          allowedVisibilities: z
            .array(z.enum(["public", "shared", "private"]))
            .max(3)
            .default(["public", "shared"]),
        })
        .prefault({}),
      mcpServer: z
        .object({
          enabled: z.boolean().default(false),
          transport: z.enum(["http", "stdio"]).default("http"),
          host: z
            .string()
            .trim()
            .max(120)
            .default("127.0.0.1")
            .refine((h) => isStrictLoopbackHost(h), {
              message: "mcpServer.host must be a strict loopback address (127.0.0.1, ::1, localhost).",
            }),
          port: z.number().int().min(0).max(65535).default(47823),
          bearerToken: z.string().max(512).default(""),
          allowedNamespaces: z.array(z.string().max(64)).max(16).default([""]),
          allowedVisibilities: z
            .array(z.enum(["public", "shared", "private"]))
            .max(3)
            .default(["public", "shared"]),
        })
        .prefault({}),
      a2a: z
        .object({
          enabled: z.boolean().default(false),
          lanOptIn: z.boolean().default(false),
          host: z.string().trim().max(120).default("127.0.0.1"),
          port: z.number().int().min(0).max(65535).default(47824),
          bearerToken: z.string().max(512).default(""),
          allowPublicRelay: z.boolean().default(false),
          caPem: z.string().max(16_384).optional(),
          certPem: z.string().max(16_384).optional(),
          keyPem: z.string().max(16_384).optional(),
          allowedClientCertSha256: z
            .array(z.string().regex(/^[0-9a-fA-F]{64}$/))
            .max(32)
            .optional(),
        })
        .prefault({})
        .superRefine((val, ctx) => {
          const check = validateListenerBindHost("a2a", val.host, {
            lanOptIn: val.lanOptIn,
            allowPublicHostPolicy: val.allowPublicRelay,
          });
          if (!check.ok) {
            ctx.addIssue({ code: "custom", path: ["host"], message: check.reason });
          }
        }),
      wyoming: z
        .object({
          enabled: z.boolean().default(false),
          lanOptIn: z.boolean().default(false),
          host: z.string().trim().max(120).default("127.0.0.1"),
          port: z.number().int().min(0).max(65535).default(10700),
          authToken: z.string().max(512).default(""),
        })
        .prefault({})
        .superRefine((val, ctx) => {
          const check = validateListenerBindHost("wyoming", val.host, {
            lanOptIn: val.lanOptIn,
          });
          if (!check.ok) {
            ctx.addIssue({ code: "custom", path: ["host"], message: check.reason });
          }
        }),
      sync: z
        .object({
          enabled: z.boolean().default(false),
          lanOptIn: z.boolean().default(false),
          host: z.string().trim().max(120).default("127.0.0.1"),
          port: z.number().int().min(0).max(65535).default(47825),
        })
        .prefault({})
        .superRefine((val, ctx) => {
          const check = validateListenerBindHost("sync", val.host, {
            lanOptIn: val.lanOptIn,
          });
          if (!check.ok) {
            ctx.addIssue({ code: "custom", path: ["host"], message: check.reason });
          }
        }),
    })
    .prefault({}),
  /** Opt-in local memory connectors: ALL Off by default and enabled individually after an explicit scope prompt. */
  connectors: z
    .object({
      files: z
        .object({
          enabled: z.boolean().default(false),
          scopeConfirmed: z.boolean().default(false),
          scopeConfirmedAt: z.string().nullable().default(null),
          sources: z.array(z.string().max(500)).max(64).default([]),
          approvedRoots: z.array(z.string().max(500)).max(16).default([]),
        })
        .prefault({}),
      email: ConnectorConfigEntrySchema,
      chat: ConnectorConfigEntrySchema,
      browser: ConnectorConfigEntrySchema,
      calendar: ConnectorConfigEntrySchema,
      transcript: ConnectorConfigEntrySchema,
      screenTimeline: ConnectorConfigEntrySchema,
    })
    .prefault({}),
  /**
   * Phase v7.1 Track 2: Opt-In Privacy-Safe Visual Episodic Memory (`screenTimeline.ts` v2).
   * Strictly Default OFF (`enabled: false`, `visualThumbnailsEnabled: false`), zero cold-boot writes.
   */
  visualEpisodic: z
    .object({
      enabled: z.boolean().default(false),
      visualThumbnailsEnabled: z.boolean().default(false),
      visualRetentionDays: z.number().int().min(7).max(30).default(7),
      maxThumbnailRingMiB: z.number().int().min(1).max(256).default(256),
    })
    .prefault({}),
  /**
   * Opt-in SA-8 Read-Only-First Live Personal Connectors (Draft-Only IMAP/JMAP Email,
   * Read-Only CalDAV Calendar, Pinned Read-Only GitHub Triage, Local Obsidian/Markdown VaultRagIndex).
   * Strictly OFF by default (`enabled: false`), local-only, and credentials sealed write-only.
   */
  liveConnectors: z
    .object({
      email: z
        .object({
          enabled: z.boolean().default(false),
          protocol: z.enum(["jmap", "imap"]).default("jmap"),
          sessionUrl: z.string().max(400).default(""),
          imapHost: z.string().max(255).default(""),
          imapPort: z.number().int().min(1).max(65535).default(993),
          username: z.string().max(255).default(""),
          password: z.string().max(512).default(""),
          bearerToken: z.string().max(1024).default(""),
          allowPrivateLanPinned: z.boolean().default(false),
          pinnedCertSha256: z.string().max(96).default(""),
        })
        .prefault({}),
      caldav: z
        .object({
          enabled: z.boolean().default(false),
          calendarUrl: z.string().max(400).default(""),
          calendarName: z.string().max(80).default("CalDAV"),
          username: z.string().max(255).default(""),
          password: z.string().max(512).default(""),
          bearerToken: z.string().max(1024).default(""),
          allowPrivateLanPinned: z.boolean().default(false),
          pinnedCertSha256: z.string().max(96).default(""),
        })
        .prefault({}),
      github: z
        .object({
          enabled: z.boolean().default(false),
          apiBaseUrl: z.string().max(400).default("https://api.github.com"),
          defaultOwner: z.string().max(100).default(""),
          defaultRepo: z.string().max(100).default(""),
          token: z.string().max(512).default(""),
          allowPrivateLanPinned: z.boolean().default(false),
          pinnedCertSha256: z.string().max(96).default(""),
        })
        .prefault({}),
      vaultRag: z
        .object({
          enabled: z.boolean().default(false),
          vaultPath: z.string().max(500).default(""),
          maxFiles: z.number().int().min(1).max(10_000).default(2000),
        })
        .prefault({}),
    })
    .prefault({}),
  /**
   * Opt-in anti-cheat-safe Tactical Officer game telemetry bridges (Elite Dangerous journal +
   * Status.json, loopback-only Valve GSI for CS2/Dota 2, loopback-only Sim-racing UDP, and
   * combat-lull callout gating through `Initiative`). Strictly Off by default.
   */
  tacticalOfficer: z
    .object({
      enabled: z.boolean().default(false),
      eliteDangerous: z
        .object({
          enabled: z.boolean().default(true),
          journalDir: z.string().max(400).default(""),
          pollMs: z.number().int().min(200).max(10_000).default(1000),
        })
        .prefault({}),
      valveGsi: z
        .object({
          enabled: z.boolean().default(false),
          port: z.number().int().min(1024).max(65535).default(47826),
          authToken: z.string().max(256).default(""),
        })
        .prefault({}),
      simRacing: z
        .object({
          enabled: z.boolean().default(false),
          port: z.number().int().min(1024).max(65535).default(47827),
          format: z.enum(["auto", "forza", "f1", "json"]).default("auto"),
        })
        .prefault({}),
      calloutCooldownSeconds: z.number().int().min(3).max(120).default(15),
      maxCalloutsPerFiveMinutes: z.number().int().min(1).max(30).default(8),
    })
    .prefault({}),
  /**
   * Opt-in Windows Agent Platform integration: Windows On-Device Registry (`odr.exe`) outbound
   * MCP registration, Microsoft built-in Agent Connectors (File Explorer, Windows Settings, etc.)
   * routed through Astra's MCP10/lockfile/Hands-Off gates, and Windows 11 Agent Workspace preview
   * / constrained Job-Object isolated workspace backend options. Strictly Off by default.
   */
  windowsAgentPlatform: z
    .object({
      enabled: z.boolean().default(false),
      registerOutboundMcp: z.boolean().default(false),
      outboundServerId: z
        .string()
        .trim()
        .regex(/^[a-z0-9][a-z0-9._-]{1,63}$/)
        .default("astra-navi-mcp"),
      useBuiltinConnectors: z.boolean().default(false),
      approvedConnectorIds: z
        .array(z.string().trim().min(1).max(120))
        .max(32)
        .default([]),
      preferStructuredRoute: z.boolean().default(true),
      agentWorkspaceOptIn: z.boolean().default(false),
      fallbackConstrainedWorkspace: z.boolean().default(false),
    })
    .prefault({}),
  /** Opt-in passive OS context episodes (`S-2b`): strictly local-only and OFF by default. */
  passiveEpisodes: z.boolean().default(false),
  /** Opt-in auto-lock when paired phone presence transitions to `away` (OFF by default). */
  presenceLockOnAway: z.boolean().default(false),
  /** Optional local quiet hours suppressing proactive nudges (`S-3`). */
  quietHours: z
    .object({
      enabled: z.boolean().default(false),
      startHour: z.number().int().min(0).max(23).default(23),
      endHour: z.number().int().min(0).max(23).default(7),
    })
    .prefault({}),
  /** Opt-in Daily Rituals & headset-only game-lull banter (`S-4`): ALL OFF by default. */
  dailyRituals: z
    .object({
      morningHelloEnabled: z.boolean().default(false),
      eodWrapUpEnabled: z.boolean().default(false),
      milestoneCallbacksEnabled: z.boolean().default(false),
      gameLullBanterEnabled: z.boolean().default(false),
      morningStartHour: z.number().int().min(0).max(23).default(6),
      morningEndHour: z.number().int().min(0).max(23).default(12),
      eodStartHour: z.number().int().min(0).max(23).default(17),
      eodEndHour: z.number().int().min(0).max(23).default(23),
    })
    .prefault({}),
  /** Opt-in Cortana-inspired translucent Fresnel hologram visual shader (`A-4`). */
  hologramShader: z.boolean().default(false),
  /** Opt-in music-reactive co-listening avatar sway (`A-5`). */
  musicReactive: z.boolean().default(false),
  /** Opt-in passive event-driven Semantic Context Pulse (`O-4`, strictly OFF by default). */
  contextPulse: z
    .object({
      enabled: z.boolean().default(false),
    })
    .prefault({}),
  /**
   * Opt-in Browser DOM / Background Browser Hands settings (`O-1b`, `O-6`).
   * Interactive browser writes (`click`/`fill`/`navigate`) are strictly OFF by default;
   * `userCdpUrl` empty = off.
   */
  browser: z
    .object({
      userCdpUrl: z.string().max(240).default(""),
      interactiveBrowserActionsEnabled: z.boolean().default(false),
      allowlist: z.array(z.string().max(300)).max(64).default([]),
    })
    .prefault({}),
  /**
   * Opt-in macro-transition Ambient Home Assistant presence (`C-7`).
   * Strictly OFF by default (`enabled: false`), owner-only, macro transitions ONLY
   * (`welcome_home` | `focus` | `gaming` | `away`), and token sealed write-only via `configSecrets.ts`.
   */
  ambientPresence: z
    .object({
      enabled: z.boolean().default(false),
      homeAssistantUrl: z.string().max(400).default(""),
      homeAssistantToken: z.string().max(1024).default(""),
      certSha256: z.string().max(96).default(""),
      scenes: z
        .object({
          welcome_home: z.string().max(80).optional(),
          focus: z.string().max(80).optional(),
          gaming: z.string().max(80).optional(),
          away: z.string().max(80).optional(),
        })
        .prefault({}),
      debounceMs: z.number().int().min(600_000).max(86_400_000).default(600_000),
      hysteresisMs: z.number().int().min(0).max(600_000).default(30_000),
    })
    .prefault({}),
  /** Opt-in Multi-IDE Bridge remote workspace mappings (`C-8`, Remote-SSH / WSL). Default `[]` (fail-closed). */
  ideBridge: z
    .object({
      remoteWorkspaceMap: z
        .array(
          z.object({
            remoteAuthority: z.string().min(1).max(200),
            remoteRoot: z.string().min(1).max(400),
            localRoot: z.string().min(1).max(500),
          }),
        )
        .max(32)
        .default([]),
    })
    .prefault({}),
  /** Persisted AIRI-style magnetic chat drawer snap/detach state (`R-4b`). */
  magneticChat: z
    .object({
      version: z.literal(1),
      mode: z.enum(["snapped", "detached"]),
      snappedEdge: z.enum(["left", "right", "top", "bottom"]).nullable(),
      cornerAlign: z.enum(["start", "center", "end"]),
      offsetAlongEdge: z.number().finite(),
      drawerBounds: z.object({
        x: z.number().finite(),
        y: z.number().finite(),
        width: z.number().positive().finite(),
        height: z.number().positive().finite(),
      }),
      displayId: z.string().max(64).nullable(),
    })
    .nullable()
    .default(null),
  /**
   * Opt-in Strict Verified Mode & Conformal Abstention (`H2.4`):
   * Strictly OFF by default (`enabled: false`) so default inference has 0 extra latency or VRAM overhead.
   */
  strictVerifiedMode: z
    .object({
      enabled: z.boolean().default(false),
      conformalAlpha: z.number().min(0.01).max(0.5).default(0.1),
      enableHiddenStateProbe: z.boolean().default(false),
      calibrationPath: z.string().max(400).default(""),
      hiddenStateProbeUrl: z.string().max(240).default(""),
    })
    .prefault({}),
  /**
   * Phase v7.3 Truthfulness, Single-Pass Conformal Calibration, Non-Receipt Anti-Sycophancy &
   * Prefix GBNF Mood-Tag Grammar controls (`CLM-180`).
   */
  truthfulness: z
    .object({
      onnxSpanVerifierEnabled: z.boolean().default(true),
      singlePassAbstentionEnabled: z.boolean().default(true),
      conformalAlpha: z.number().min(0.01).max(0.25).default(0.05),
      abstentionInflationCeiling: z.number().min(0.01).max(0.1).default(0.03),
      antiSycophancyMode: z.enum(["off", "balanced", "strict"]).default("balanced"),
      prefixMoodGbnfEnabled: z.boolean().default(true),
    })
    .prefault({}),
  /**
   * Phase v9.0 Track 2 safety oversight settings:
   * White-box quantized linear probes & JumpReLU top-k SAE advisory escalation sensors.
   * Strictly advisory — NEVER unilaterally blocks or censors chat.
   */
  safety: z
    .object({
      whiteBoxProbeEscalation: z
        .enum(["advisory_escalate", "diagnostic_only", "off"])
        .default("advisory_escalate"),
    })
    .prefault({}),
  /**
   * Opt-in Overnight Self-Distillation Fine-Tuning (SDFT) QLoRA adaptation (`H2.2`):
   * Strictly OFF by default (`enabled: false`); runs ONLY when away, on AC power, idle, no game active,
   * GPU cool, and SA-4 taint-clean, with Ed25519 signing and 1-click atomic rollback.
   */
  sdft: z
    .object({
      enabled: z.boolean().default(false),
      minSamples: z.number().int().min(10).max(5000).default(50),
      minIdleMinutes: z.number().int().min(5).max(720).default(30),
      maxGpuTempC: z.number().int().min(40).max(95).default(72),
      pythonPath: z.string().max(300).default(""),
      trainerScriptPath: z.string().max(300).default(""),
    })
    .prefault({}),
  /**
   * Embodied 3D stage settings (`H1.4c` / `H2.3b`):
   * - `oculesicsGaze`: 0-VRAM procedural eye/head/blink oculesics with 0 Hz idle settle (default on).
   * - `neuralFaceGesture`: opt-in GPU Audio2Face-3D / StreamingCoSpeechGesture adapters (default off).
   * - `audio2faceEndpoint` / `gestureLsmEndpoint`: optional strictly loopback-only (`127.0.0.1`, `::1`, `localhost`) URLs.
   */
  stage: z
    .object({
      oculesicsGaze: z.boolean().default(true),
      prosodyChoreographyEnabled: z.boolean().default(true),
      neuralFaceGesture: z.boolean().default(false),
      byoGestureBeat2Ack: z.boolean().default(false),
      xrHudEnabled: z.boolean().default(true),
      xrAmbientGesturesEnabled: z.boolean().default(true),
      xrAmbientMinDwellMs: z.number().int().min(250).max(5_000).default(250),
      xrAmbientMinConfidence: z.number().min(0.5).max(0.99).default(0.75),
      spatialObjectMemoryEnabled: z.boolean().default(false),
      roomDigitalTwinEnabled: z.boolean().default(false),
      spatialLmOptIn: z.boolean().default(false),
      ambientRelightingEnabled: z.boolean().default(true),
      stereoArEnabled: z.boolean().default(false),
      roomTwinEndpoint: z
        .string()
        .max(300)
        .transform((val) => val.trim())
        .refine(
          (val) => {
            if (!val) return true;
            try {
              const u = new URL(val);
              if (u.protocol !== "http:" && u.protocol !== "https:") return false;
              if (u.username || u.password) return false;
              const h = u.hostname.toLowerCase();
              const bare = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
              return bare === "127.0.0.1" || bare === "localhost" || bare === "::1";
            } catch {
              return false;
            }
          },
          {
            message:
              "stage.roomTwinEndpoint must be empty or a loopback http(s) URL (127.0.0.1, ::1, localhost) without credentials.",
          },
        )
        .default(""),
      audio2faceEndpoint: z
        .string()
        .max(300)
        .transform((val) => val.trim())
        .refine(
          (val) => {
            if (!val) return true;
            try {
              const u = new URL(val);
              if (u.protocol !== "http:" && u.protocol !== "https:") return false;
              if (u.username || u.password) return false;
              const h = u.hostname.toLowerCase();
              return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
            } catch {
              return false;
            }
          },
          {
            message:
              "stage.audio2faceEndpoint must be empty or a loopback http(s) URL (127.0.0.1, ::1, localhost) without credentials.",
          },
        )
        .default(""),
      gestureLsmEndpoint: z
        .string()
        .max(300)
        .transform((val) => val.trim())
        .refine(
          (val) => {
            if (!val) return true;
            try {
              const u = new URL(val);
              if (u.protocol !== "http:" && u.protocol !== "https:") return false;
              if (u.username || u.password) return false;
              const h = u.hostname.toLowerCase();
              return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
            } catch {
              return false;
            }
          },
          {
            message:
              "stage.gestureLsmEndpoint must be empty or a loopback http(s) URL (127.0.0.1, ::1, localhost) without credentials.",
          },
        )
        .default(""),
    })
    .prefault({}),
  /** Phase v7.5 Real-Time Reflex & Input settings (Wayland dual-tier takeover, HUD overlay, live TunableParams). */
  realtimeReflex: z
    .object({
      waylandTakeoverTier: z.enum(["zero_priv", "evdev_opt_in"]).default("zero_priv"),
      hudOverlayEnabled: z.boolean().default(true),
      s0ReflexEnabled: z.boolean().default(true),
      s1ActionDslEnabled: z.boolean().default(true),
      nightWatchEnabled: z.boolean().default(true),
      coinBias: z.number().finite().min(0).max(1).default(0.15),
      safetyMarginPx: z.number().finite().min(4).max(160).default(18),
      pauseOnPopup: z.boolean().default(true),
      leadTimeMs: z.number().finite().min(0).max(80).default(16),
      dodgeThresholdTtcMs: z.number().finite().min(30).max(500).default(240),
    })
    .prefault({}),
  /** Persisted Compute & Sentinel quant profile, audio runtime tier, BYO endpoints, and license consents. */
  computeAudio: z
    .object({
      preferredQuant: z.enum(["Q4_K_M", "MXFP4", "NVFP4"]).default("Q4_K_M"),
      experimentalFp4OptIn: z.boolean().default(false),
      audioTier: z
        .enum([
          "apache2_mit_default",
          "kyutai_unmute_moshi",
          "vllm_omni_lan",
          "sglang_llada_lan",
          "audio2face_3d_byo",
        ])
        .default("apache2_mit_default"),
      byoEndpoints: z
        .object({
          kyutaiMoshiUrl: z.string().max(300).default(""),
          vllmOmniUrl: z.string().max(300).default(""),
          sglangLladaUrl: z.string().max(300).default(""),
          audio2Face3dUrl: z.string().max(300).default(""),
        })
        .prefault({}),
      consents: z
        .object({
          ccBy40Accepted: z.boolean().default(false),
          ccBy40AcceptedAtIso: z.string().nullable().default(null),
          nvidiaOpenModelAccepted: z.boolean().default(false),
          nvidiaOpenModelAcceptedAtIso: z.string().nullable().default(null),
        })
        .prefault({}),
    })
    .prefault({}),
});

export type Config = z.infer<typeof ConfigSchema>;

/** The settings of a new install: those of this version, with nothing to migrate. */
function newConfig(): Config {
  const defaults = ConfigSchema.parse({});
  return {
    ...defaults,
    offline: { ...defaults.offline, autoDetectDefaultOff: true },
    providers: {
      ...defaults.providers,
      anthropic: { ...defaults.providers.anthropic, claude45Migrated: true },
    },
  };
}

/** A new install's settings in memory: `newConfig()`, with nothing left for a later load to migrate. */
function freshConfig(): Config {
  const config = newConfig();
  return { ...config, character: { ...config.character, wakeAliasMigrated: true } };
}

/** Shown in Settings when a setting is changed while her data is locked. */
export const SETTINGS_LOCKED_NOTHING_SAVED = `Her settings are kept sealed in ${CONFIG_SEALED_FILE}, and her data is locked, so they could not be opened. What is shown are the built-in defaults; saving them would replace her settings. Nothing was saved. Unlock or recover her data, then change it again.`;

/** Why a plain settings file is neither read nor written beside sealed settings. */
function sealedBesideMessage(file: string): string {
  return `The settings in ${dirname(file)} are sealed (${CONFIG_SEALED_FILE}). This tool keeps plain files and cannot open them: reading would show the built-in defaults, and saving would replace her settings at the next start. Nothing was read or saved. Use "astra config show" and "astra config set", or point ASTRA_NAVI_DATA_DIR at a folder of this tool's own.`;
}

/** Which settings failed, by name only: what a log may say of a file that is the owner's. */
function issuePaths(error: z.ZodError): string {
  const paths = [
    ...new Set(error.issues.map((issue) => issue.path.join(".") || "(the whole file)")),
  ];
  return `not valid at ${paths.slice(0, 8).join(", ")}${paths.length > 8 ? ", ..." : ""}`;
}

/**
 * Which settings failed and why, in the schema's words. Those name types and limits, and at
 * most a listener's host; it is shown to the owner and sealed with the file, never logged.
 */
function issueText(error: z.ZodError): string {
  return error.issues
    .slice(0, 8)
    .map((issue) => `${issue.path.join(".") || "(the whole file)"}: ${issue.message}`)
    .join("; ");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Settings read from a file's text: sealed ones (`base` null), or a config.json laid over the
 * sealed ones. A token the text leaves blank is filled from `secrets` (those of `base`, then
 * those an older version sealed apart), never cleared: that is how a config.json with its
 * tokens blanked has always been read. `why` is in the schema's words; `brief` names the
 * settings only.
 */
function checkConfigText(
  base: Config | null,
  text: string,
  legacySecrets: Record<string, string> = {},
): { ok: true; config: Config } | { ok: false; why: string; brief: string } {
  let given: unknown;
  try {
    given = JSON.parse(text);
  } catch (error) {
    // The parser's own message quotes the text around the fault, which can be part of a
    // token. Only where the fault is gets kept.
    const at = /position \d+(?: \(line \d+ column \d+\))?/.exec(
      error instanceof Error ? error.message : "",
    );
    const where = at ? ` (at ${at[0]})` : "";
    return { ok: false, why: `It is not JSON${where}.`, brief: `it is not JSON${where}` };
  }
  if (!isPlainObject(given)) {
    return {
      ok: false,
      why: "It is not a JSON object of settings.",
      brief: "it is not a JSON object of settings",
    };
  }
  const parsed = ConfigSchema.safeParse(base ? mergeOverConfig(base, given) : given);
  if (!parsed.success) {
    return { ok: false, why: issueText(parsed.error), brief: issuePaths(parsed.error) };
  }
  const secrets = { ...(base ? collectConfigSecrets(base) : {}), ...legacySecrets };
  return { ok: true, config: mergeConfigSecrets(parsed.data, secrets).config };
}

/** How many entries of the lists in `given` are missing from `kept`, the same value once checked. */
function droppedEntries(given: unknown, kept: unknown): number {
  if (Array.isArray(given)) {
    if (!Array.isArray(kept)) return 0;
    return (
      Math.max(0, given.length - kept.length) +
      given.reduce<number>((sum, entry, index) => sum + droppedEntries(entry, kept[index]), 0)
    );
  }
  if (isPlainObject(given) && isPlainObject(kept)) {
    return Object.entries(given).reduce(
      (sum, [key, entry]) => sum + droppedEntries(entry, kept[key]),
      0,
    );
  }
  return 0;
}

/** The words of a character the owner can type, at their built-in values. */
export function characterFreeTextDefaults(): Pick<
  Config["character"],
  "userAddress" | "displayName" | "greetingStyle" | "traits" | "bio"
> {
  const { userAddress, displayName, greetingStyle, traits, bio } =
    ConfigSchema.shape.character.parse(undefined);
  return { userAddress, displayName, greetingStyle, traits, bio };
}

/**
 * Moves a persona an older version applied from a SOUL.md (`character.untrusted`) back to
 * `importedPersona`, where it is shown to the owner and never used, and returns her character
 * to its defaults. A persona already held is kept as it is.
 */
export function holdLegacyAppliedPersona(
  config: Config,
  at: Date = new Date(),
): Pick<Config, "character" | "importedPersona"> {
  const legacy = config.character;
  return {
    character: {
      ...ConfigSchema.shape.character.parse(undefined),
      ...(legacy.wakeAliasMigrated !== undefined
        ? { wakeAliasMigrated: legacy.wakeAliasMigrated }
        : {}),
    },
    importedPersona: config.importedPersona ?? {
      from: legacy.sourceName.toLowerCase().startsWith("hermes") ? "hermes" : "openclaw",
      importedAt: at.toISOString(),
      sourceName: legacy.sourceName,
      displayName: legacy.displayName,
      userAddress: legacy.userAddress,
      greetingStyle: legacy.greetingStyle,
      traits: [...legacy.traits],
      speakInThirdPerson: legacy.speakInThirdPerson,
      bio: legacy.bio,
    },
  };
}

/**
 * MCP server entries as the hub takes them (`McpServerConfigSchema`, at most
 * `MAX_MCP_SERVERS`, ids unique), or why they will not do.
 */
function checkMcpServers(
  given: unknown,
): { ok: true; servers: McpServerConfig[] } | { ok: false; why: string } {
  if (!Array.isArray(given)) return { ok: false, why: "MCP servers must be a list." };
  if (given.length > MAX_MCP_SERVERS) {
    return { ok: false, why: `At most ${MAX_MCP_SERVERS} MCP servers may be configured.` };
  }
  const servers: McpServerConfig[] = [];
  const ids = new Set<string>();
  for (const [index, entry] of given.entries()) {
    const parsed = McpServerConfigSchema.safeParse(entry);
    if (!parsed.success) {
      const given = (entry as { id?: unknown } | null)?.id;
      const id = typeof given === "string" ? `"${given}"` : `#${index + 1}`;
      return {
        ok: false,
        why: `MCP server ${id} is not valid: ${parsed.error.issues[0]?.message ?? "unknown problem"}`,
      };
    }
    if (ids.has(parsed.data.id)) {
      return { ok: false, why: `Two MCP servers share the id "${parsed.data.id}".` };
    }
    ids.add(parsed.data.id);
    servers.push(parsed.data);
  }
  return { ok: true, servers };
}

/** Said when a config path or call tries to change the words she knows. */
export const VOCABULARY_SETTINGS_ONLY = "The words she knows are changed only from Settings.";

export interface RemoteConfigBacking {
  update(patch: Partial<Config>): Promise<void>;
}

export class ConfigStore {
  private readonly file: string;
  private current: Config = newConfig();
  private writeChain: Promise<void> = Promise.resolve();
  /** Called whenever a setting changes, so whatever shows the settings can be brought up to date. */
  onChange: (() => void) | null = null;
  /**
   * Where her settings are kept sealed (`config.enc`). Without it (her test rigs, the
   * developer scripts) they are the plain file this store was made with.
   */
  private sealed: SealedConfigStorage | null = null;
  /** True once the sealed settings were read on load: only then may a write replace them. */
  private sealedLoaded = false;
  /** Optional remote daemon backing when Electron attaches to an existing headless AstraDaemon. */
  private remoteBacking: RemoteConfigBacking | null = null;
  /** Most recent reason recorded by `rollbackIfcToLegacyTurnLock()`, if triggered on this store. */
  private lastIfcRollbackReason: string | null = null;

  constructor(file: string) {
    this.file = file;
  }

  /**
   * Routes config updates through an attached headless AstraDaemon over authenticated IPC
   * instead of writing files directly from a secondary desktop UI process.
   */
  setRemoteBacking(backing: RemoteConfigBacking | null): void {
    this.remoteBacking = backing;
  }

  /**
   * Replaces the in-memory view from a daemon config snapshot without writing to disk.
   */
  applyRemoteSnapshot(snapshot: unknown): boolean {
    const parsed = ConfigSchema.safeParse(snapshot);
    if (!parsed.success) return false;
    this.current = parsed.data;
    this.onChange?.();
    return true;
  }

  /**
   * Keeps every setting sealed instead of in config.json. `load()` then reads the sealed
   * settings, takes in a config.json found beside them (an older version's, or one put there
   * by hand) and removes it; `update()` writes the sealed settings only.
   */
  useSealedStorage(storage: SealedConfigStorage | null): void {
    this.sealed = storage;
    this.sealedLoaded = false;
  }

  /**
   * True when her settings are sealed and could not be opened at load (her data is locked).
   * The built-in defaults are in effect, and every change is refused, so that they are never
   * saved over the sealed settings.
   */
  get locked(): boolean {
    return this.sealed !== null && !this.sealedLoaded;
  }

  /** The config.json files (and sealed settings) that failed validation and were set aside. */
  async rejected(): Promise<RejectedConfig[]> {
    return this.sealed && this.sealedLoaded ? this.sealed.listRejected() : [];
  }

  /** A plain store beside sealed settings would show defaults and, saved, replace them. */
  private sealedSettingsBeside(): boolean {
    return this.sealed === null && existsSync(join(dirname(this.file), CONFIG_SEALED_FILE));
  }

  /**
   * The changes an older version's settings get once, each behind its own marker. Run on
   * settings that were read, never on a new install's defaults.
   */
  private async runOneTimeChanges(): Promise<void> {
    // An older version applied an imported SOUL.md straight into her character. It goes
    // back to being held for the owner, so none of its words (not even the name she goes
    // by or what she calls the owner) reach her instructions unless the owner types them.
    if (this.current.character.untrusted) {
      await this.update(holdLegacyAppliedPersona(this.current));
    }
    // Genuine ONE-TIME migration gated behind `wakeAliasMigrated`: clean any bad punctuated
    // aliases from earlier releases ("Dr.", "Lyra,"), preserve safe first-word alias for
    // pre-existing multi-word custom character names ("Lyra Vance" -> "Lyra"), and mark
    // `wakeAliasMigrated: true`. Once migrated, user-configured aliases are NEVER rewritten on load.
    if (this.current.character.wakeAliasMigrated !== true) {
      const cleanedExisting = sanitizeLegacyWakeAliases(this.current.voice.otherNames);
      const aliasesCleaned =
        cleanedExisting.length !== this.current.voice.otherNames.length ||
        cleanedExisting.some((v, idx) => v !== this.current.voice.otherNames[idx]);
      const legacyFirst = extractSafeLegacyFirstWordAlias(this.current.character.displayName);
      const hasAlready =
        legacyFirst !== null &&
        cleanedExisting.some((name) => name.trim().toLowerCase() === legacyFirst.toLowerCase());
      const nextOtherNames =
        legacyFirst !== null && !hasAlready && cleanedExisting.length < 5
          ? [...cleanedExisting, legacyFirst]
          : cleanedExisting;
      const voiceChanged = aliasesCleaned || nextOtherNames.length !== cleanedExisting.length;
      await this.update({
        ...(voiceChanged ? { voice: { ...this.current.voice, otherNames: nextOtherNames } } : {}),
        character: { ...this.current.character, wakeAliasMigrated: true },
      });
    }
    // ONE-TIME: offline auto-detection probes the network every minute and was on by
    // default, so an older config's `true` was not chosen. It is turned off once; a
    // later choice to turn it on is kept.
    if (this.current.offline.autoDetectDefaultOff !== true) {
      await this.update({
        offline: { ...this.current.offline, autoDetect: false, autoDetectDefaultOff: true },
      });
    }
    // ONE-TIME: turn off previously enabled microSandbox on non-Linux hosts or Linux hosts
    // lacking rootless bubblewrap (bwrap) so existing configs do not block every command.
    if (
      this.current.tier10.microSandbox === true &&
      this.current.microSandboxChecked !== true
    ) {
      const bwrapOk =
        process.platform === "linux" &&
        (await (await import("./dryRun.ts")).defaultProbeBwrapIsolation());
      await this.update({
        microSandboxChecked: true,
        ...(bwrapOk ? {} : { tier10: { ...this.current.tier10, microSandbox: false } }),
      });
    }
    // ONE-TIME: retired Claude 4.5 model IDs in pre-existing configs upgrade once to 4.6.
    // A subsequent explicit edit by the user is preserved untouched.
    const anthropicCfg = this.current.providers.anthropic;
    if (anthropicCfg.claude45Migrated !== true) {
      const migrateClaude45 = (modelId: string): string => {
        const trimmed = modelId.trim();
        if (/^claude-sonnet-4-5(?:$|[-.])/i.test(trimmed)) return "claude-sonnet-4-6";
        if (/^claude-opus-4-5(?:$|[-.])/i.test(trimmed)) return "claude-opus-4-6";
        return modelId;
      };
      const nextModel = migrateClaude45(anthropicCfg.model);
      let bindingsChanged = false;
      const nextBindings = Object.fromEntries(
        Object.entries(this.current.routing.bindings).map(([k, b]) => {
          if (b.provider !== "anthropic") return [k, b];
          const upgraded = migrateClaude45(b.modelId);
          if (upgraded !== b.modelId) bindingsChanged = true;
          return [k, upgraded !== b.modelId ? { ...b, modelId: upgraded } : b];
        }),
      );
      const prevCascade = this.current.routing.cascadeTarget;
      const nextCascade =
        prevCascade && prevCascade.provider === "anthropic"
          ? (() => {
              const upgraded = migrateClaude45(prevCascade.modelId);
              return upgraded !== prevCascade.modelId
                ? { ...prevCascade, modelId: upgraded }
                : prevCascade;
            })()
          : prevCascade;
      await this.update({
        ...(bindingsChanged || nextCascade !== prevCascade
          ? {
              routing: {
                ...this.current.routing,
                ...(bindingsChanged ? { bindings: nextBindings } : {}),
                ...(nextCascade !== prevCascade ? { cascadeTarget: nextCascade } : {}),
              },
            }
          : {}),
        providers: {
          ...this.current.providers,
          anthropic: {
            ...anthropicCfg,
            model: nextModel,
            claude45Migrated: true,
          },
        },
      });
    }
  }

  /**
   * The config.json beside the sealed settings, when there is one to take in: an ordinary
   * file of a settings file's size. Anything else (a link, a folder, something huge) is left
   * exactly where it is and said so; it is never followed and never read.
   */
  private async readPlainFile(): Promise<Buffer | null> {
    const leftAlone = (): null => {
      console.warn(
        `[config] ${basename(this.file)} is not an ordinary settings file (a link, a folder, or larger than ${MAX_PLAIN_CONFIG_BYTES} bytes). It was not read and is left where it is.`,
      );
      return null;
    };
    try {
      if (!(await lstat(this.file)).isFile()) return leftAlone();
      // Opened without following a link put there since, and measured on the open file.
      const handle = await openNoFollow(
        this.file,
        fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0),
      );
      try {
        const st = await handle.stat();
        if (!st.isFile() || st.size > MAX_PLAIN_CONFIG_BYTES) return leftAlone();
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      if (code === "ELOOP") return leftAlone();
      throw error;
    }
  }

  /**
   * Removes config.json once what it said is sealed, and the temporary copies an older
   * version wrote beside it (`config.json.<pid>.<id>.tmp`): a crash between writing one and
   * renaming it left a full readable copy that nothing else would ever remove.
   */
  private async removePlainFiles(removeConfig: boolean): Promise<void> {
    if (removeConfig) await rm(this.file, { force: true });
    const folder = dirname(this.file);
    const stem = `${basename(this.file)}.`;
    const names = await readdir(folder).catch(() => [] as string[]);
    for (const name of names) {
      if (name.startsWith(stem) && name.endsWith(".tmp")) {
        await rm(join(folder, name), { force: true }).catch(() => undefined);
      }
    }
  }

  /**
   * Loads the sealed settings, taking in whatever an older version left beside them when her
   * data was first sealed:
   *
   * - Any other `config.json` (written by an older version after a downgrade, or put there by
   *   hand or by someone else) is not read: it is left where it is and named (`sealedSince.ts`).
   * - That `config.json` is checked and laid over the sealed settings (`mergeOverConfig`: what it
   *   names changes, the rest stays), sealed, read back, and only then removed. A token it
   *   leaves blank never clears a sealed one, as before. When it changes anything, the
   *   settings as they were are first kept in `config-rejected.enc`, so nothing is lost. With no sealed settings yet it is
   *   read exactly as an older version read it, with `config-secrets.enc` filling its blanks.
   * - A config.json that is not valid is not used, which is the rule there has always been.
   *   It is no longer left readable or written over: it is kept in `config-rejected.enc`
   *   with the reason, and the readable file removed.
   * - When the sealed settings cannot be opened (her data is locked) nothing is read, taken
   *   in, written or removed: the built-in defaults are in effect until they can be.
   */
  private async loadSealed(sealed: SealedConfigStorage): Promise<Config> {
    this.sealedLoaded = false;
    let base: Config | null = null;
    let baseText: string | null = null;
    let sealedRejected: RejectedConfig | null = null;
    try {
      const text = await sealed.read();
      if (text !== null) {
        const checked = checkConfigText(null, text);
        if (checked.ok) {
          base = checked.config;
          baseText = text;
        }
        else {
          sealedRejected = {
            at: new Date().toISOString(),
            from: CONFIG_SEALED_FILE,
            why: checked.why,
            text,
          };
        }
      }
    } catch (error) {
      console.warn(
        "[config] her sealed settings could not be opened; running on the built-in defaults and saving nothing:",
        error instanceof Error ? error.message : error,
      );
      this.current = freshConfig();
      return this.current;
    }
    // From here to the end a failure leaves the store locked, on the defaults: what is in
    // memory is her settings only once every step below is done, and only then may a change
    // be saved over the sealed ones.
    this.current = freshConfig();
    if (sealedRejected) {
      // Sealed settings this version cannot use (written by a newer one, say). They are set
      // aside before anything replaces them.
      await sealed.keepRejected(sealedRejected);
      console.warn(
        `[config] the sealed settings are not valid for this version and were not used. They are kept sealed in ${CONFIG_REJECTED_FILE}; see "astra config rejected".`,
      );
    }

    let legacy: Record<string, string> | null = null;
    let legacyUnreadable = false;
    try {
      legacy = await sealed.readLegacySecrets();
    } catch (error) {
      // Left where it is, to be tried again at the next start.
      legacyUnreadable = true;
      console.warn(
        "[config] could not read the tokens an older version sealed; leaving them untouched:",
        error instanceof Error ? error.message : error,
      );
    }

    // Only the config.json an older version left when her data was first sealed is hers. Any
    // other (an older version's after a downgrade, or one put there by hand or by anyone who
    // can write to the folder) would change what she runs and where her words go: it is not
    // read, and is left where it is, named (`sealedSince.ts`).
    const plainBytes = await this.readPlainFile();
    let plain: string | null = null;
    if (plainBytes !== null) {
      if (sealed.plainCopyIsHers?.(this.file, plainBytes) === true) {
        plain = plainBytes.toString("utf8");
      } else {
        sealed.notePlainCopy?.(this.file, "left");
      }
    }
    let next: Config | null = base;
    // Whether the readable file's settings are the ones being taken in (it was valid).
    let tookInPlain = false;
    if (plain !== null) {
      const taken = checkConfigText(base, plain, legacy ?? {});
      if (taken.ok) {
        next = taken.config;
        tookInPlain = true;
      } else {
        await sealed.keepRejected({
          at: new Date().toISOString(),
          from: basename(this.file),
          why: taken.why,
          text: plain,
        });
        console.warn(
          `[config] ${basename(this.file)} was not used: ${taken.brief}. It is kept sealed in ${CONFIG_REJECTED_FILE} and the readable file is removed; see "astra config rejected".`,
        );
        if (legacy !== null) next = mergeConfigSecrets(base ?? freshConfig(), legacy).config;
      }
    } else if (legacy !== null) {
      next = mergeConfigSecrets(base ?? freshConfig(), legacy).config;
    }

    const loaded = next ?? freshConfig();
    if (plain !== null || legacy !== null || sealedRejected !== null) {
      const text = JSON.stringify(loaded);
      if (tookInPlain && base !== null && baseText !== null && text !== JSON.stringify(base)) {
        // A readable file is about to change settings that were sealed. They are kept as
        // they were first: an older version, run once after a downgrade, leaves a config.json
        // of its defaults, and taking that in must not lose hers without a trace.
        await sealed.keepRejected({
          at: new Date().toISOString(),
          from: CONFIG_SEALED_FILE,
          why: `Replaced by the settings in ${basename(this.file)}, taken in at this start. These are her settings as they were before; nothing in them was invalid.`,
          text: baseText,
        });
      }
      await sealed.write(text);
      // The readable copy goes only once the sealed one is known to open and to say the same.
      if ((await sealed.read()) !== text) {
        throw new Error(
          `Could not verify the sealed settings (${CONFIG_SEALED_FILE}); nothing was removed.`,
        );
      }
      if (legacy !== null) await sealed.dropLegacySecrets();
    }
    await this.removePlainFiles(plain !== null);
    if (plain !== null) sealed.notePlainCopy?.(this.file, "brought-in");
    if (legacyUnreadable && plain !== null) {
      console.warn("[config] config.json was sealed without the tokens that could not be read.");
    }
    this.current = loaded;
    this.sealedLoaded = true;
    if (next !== null) await this.runOneTimeChanges();
    return this.current;
  }

  async load(): Promise<Config> {
    if (this.sealed) return this.loadSealed(this.sealed);
    if (this.sealedSettingsBeside()) throw new Error(sealedBesideMessage(this.file));
    try {
      const raw = await readFile(this.file, "utf8");
      // A file written by an older version may be readable by other accounts.
      await chmod(this.file, 0o600).catch(() => undefined);
      const parsed = ConfigSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        this.current = parsed.data;
        await this.runOneTimeChanges();
      } else {
        console.warn(`[config] ignoring invalid config file: ${issuePaths(parsed.error)}`);
        this.current = {
          ...this.current,
          character: { ...this.current.character, wakeAliasMigrated: true },
        };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(
          `[config] could not read ${this.file}:`,
          error instanceof Error ? error.name : "error",
        );
      }
      // Fresh install or unreadable config: mark migration complete in memory so it never spuriously re-runs.
      this.current = {
        ...this.current,
        character: { ...this.current.character, wakeAliasMigrated: true },
      };
    }
    return this.current;
  }

  get value(): Config {
    return this.current;
  }

  get ifcRollbackReason(): string | null {
    return this.lastIfcRollbackReason;
  }

  /**
   * Emergency instant kill-switch: immediately rolls back `ifcEnforcementMode` to
   * `"legacy_turn_lock"` synchronously in memory (zero restart required) and persists
   * when storage is unlocked/writable.
   */
  rollbackIfcToLegacyTurnLock(reason?: string): Promise<void> {
    const mode: IfcEnforcementMode = "legacy_turn_lock";
    this.lastIfcRollbackReason =
      typeof reason === "string" && reason.trim().length > 0 ? reason.trim() : "manual_kill_switch";
    this.current = { ...this.current, ifcEnforcementMode: mode };
    this.onChange?.();
    if (this.sealed !== null && !this.sealedLoaded) {
      return Promise.resolve();
    }
    if (this.sealedSettingsBeside()) {
      return Promise.resolve();
    }
    return this.update({ ifcEnforcementMode: mode }).catch(() => undefined);
  }

  /**
   * Sets one setting by its path ("character.userAddress", "fleet.machines.0.host"), as
   * `astra config set` does. The settings as they would then be are checked against the
   * schema first; a value it would refuse, or silently drop, is refused with the reason.
   */
  async setAtPath(path: string, value: unknown): Promise<void> {
    const parts = splitConfigPath(path);
    if (parts[0] === "voice" && parts[1] === "vocabulary") {
      throw new Error(VOCABULARY_SETTINGS_ONLY);
    }
    const top = parts[0];
    const candidate = setAtConfigPath(this.current as Record<string, unknown>, path, value);
    const parsed = ConfigSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new Error(`That is not a valid value for "${path}": ${issueText(parsed.error)}`);
    }
    const kept = getAtConfigPath(parsed.data, path);
    if (top === undefined || !kept.found || !(top in parsed.data)) {
      throw new Error(`There is no setting "${path}".`);
    }
    // The schema drops a calendar or an MCP server it cannot use; here that is said instead.
    const lost = droppedEntries(value, kept.value);
    if (lost > 0) {
      throw new Error(
        `${lost} of the entries given for "${path}" ${lost === 1 ? "is" : "are"} not valid and would be dropped. Nothing was saved.`,
      );
    }
    const key = top as keyof Config;
    await this.update({ [key]: parsed.data[key] } as Partial<Config>);
  }

  /**
   * The only way to change the words she knows: `addVocabularyEntry` and
   * `forgetVocabularyEntry` call it. `update` and `setAtPath` never change the list.
   */
  setVocabulary(entries: readonly VocabularyEntry[]): Promise<void> {
    if (this.remoteBacking !== null) {
      return Promise.reject(new Error("Change the words she knows through the daemon."));
    }
    return this.writePatch({ voice: { ...this.current.voice, vocabulary: [...entries] } });
  }

  update(patch: Partial<Config>): Promise<void> {
    // Any patch that carries `voice` keeps the stored list, whatever list it holds.
    if (patch.voice !== undefined) {
      patch = { ...patch, voice: { ...patch.voice, vocabulary: this.current.voice.vocabulary } };
    }
    return this.writePatch(patch);
  }

  private writePatch(patch: Partial<Config>): Promise<void> {
    if (patch.mcp !== undefined) {
      // The hub drops an entry it cannot use (on load too): one that would be dropped is
      // refused here instead, so Settings or the CLI can say so rather than lose it silently.
      const checked = checkMcpServers(patch.mcp.servers as unknown);
      if (!checked.ok) return Promise.reject(new Error(checked.why));
      patch = { ...patch, mcp: { ...patch.mcp, servers: checked.servers } };
    }
    if (this.remoteBacking !== null) {
      const backing = this.remoteBacking;
      const previous = this.current;
      this.current = { ...this.current, ...patch };
      this.onChange?.();
      this.writeChain = this.writeChain
        .catch(() => undefined)
        .then(async () => {
          try {
            await backing.update(patch);
          } catch (error) {
            this.current = previous;
            this.onChange?.();
            throw error;
          }
        });
      return this.writeChain;
    }
    const sealed = this.sealed;
    // Her data is locked: what is in memory is the built-in defaults, not her settings. A
    // change saved now would write those defaults over the sealed settings. Refuse, so
    // Settings says so.
    if (sealed !== null && !this.sealedLoaded) {
      return Promise.reject(new Error(SETTINGS_LOCKED_NOTHING_SAVED));
    }
    if (this.sealedSettingsBeside()) {
      return Promise.reject(new Error(sealedBesideMessage(this.file)));
    }
    this.current = { ...this.current, ...patch };
    this.onChange?.();
    if (sealed !== null) {
      const text = JSON.stringify(this.current);
      this.writeChain = this.writeChain.catch(() => undefined).then(() => sealed.write(text));
      return this.writeChain;
    }
    const snapshot = JSON.stringify(this.current, null, 2);
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        assertDataDirWritable(this.file);
        await mkdir(dirname(this.file), { recursive: true });
        // It can hold a search key, so only the user may read it (0600).
        await writeFileDurably(this.file, snapshot);
      });
    return this.writeChain;
  }

  /**
   * Resolves once every change made so far has been written down, or has failed: a failed
   * write is reported to whoever made that change, not here.
   */
  whenSaved(): Promise<void> {
    return this.writeChain.catch(() => undefined);
  }
}
