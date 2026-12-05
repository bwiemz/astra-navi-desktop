import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { isReservedCalendarName, MAX_CALENDARS, whyNotThisCalendar } from "./agenda.ts";
import { MACHINE_HOST, MACHINE_NAME, MACHINE_USER } from "./fleet.ts";
import {
  collectConfigSecrets,
  CONFIG_SECRETS_FILE,
  mergeConfigSecrets,
  withoutConfigSecrets,
  type ConfigSecretVault,
} from "./configSecrets.ts";
import { LANGUAGE_CODES } from "./languages.ts";
import { isStrictLoopbackHost, validateListenerBindHost } from "./listenerSecurity.ts";
import { MAX_MCP_SERVERS, McpServerConfigSchema, type McpServerConfig } from "./mcpClient.ts";
import { extractSafeLegacyFirstWordAlias, sanitizeLegacyWakeAliases } from "./wakeName.ts";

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
      preset: z.enum(["ollama", "lm-studio", "llama-server", "custom"]).default("ollama"),
      baseUrl: z.string().max(300).default(""),
      model: z.string().max(200).default(""),
      apiKey: z.string().max(400).default(""),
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
      /** With the microphone on, only answer speech that starts with her name. */
      needsName: z.boolean().default(false),
      /** When she speaks her replies: only when you spoke to her, always, or never. */
      speak: z.enum(["when-spoken-to", "always", "never"]).default("when-spoken-to"),
    })
    .prefault({}),
  /** Her hands are off the controls: she can look things up and talk, and change nothing. */
  handsOff: z.boolean().default(false),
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
      /** Reminders are also sent to the paired phone (KDE Connect) when one is in reach. */
      pingPhone: z.boolean().default(false),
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
  /** Optional global desktop shortcuts (Electron Accelerator format, empty = unbound). */
  hotkeys: z
    .object({
      pushToTalk: z.string().max(40).default(""),
      summonHide: z.string().max(40).default(""),
      clickThrough: z.string().max(40).default(""),
    })
    .prefault({}),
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
            preset: z.enum(["ollama", "lm-studio", "llama-server", "custom"]).optional(),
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
          model: z.string().max(200).default("claude-sonnet-4-5"),
          apiKey: z.string().max(400).default(""),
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
});

export type Config = z.infer<typeof ConfigSchema>;

/** The settings of a new install: those of this version, with nothing to migrate. */
function newConfig(): Config {
  const defaults = ConfigSchema.parse({});
  return { ...defaults, offline: { ...defaults.offline, autoDetectDefaultOff: true } };
}

/** Shown in Settings when a token is changed while the sealed settings cannot be read. */
export const SECRET_CHANGE_WHILE_VAULT_UNREADABLE = `Tokens are kept sealed in ${CONFIG_SECRETS_FILE}, and it could not be read at start, so a token changed now would be lost. Nothing was saved. Restart once her data can be unlocked, then set it again.`;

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

export class ConfigStore {
  private readonly file: string;
  private current: Config = newConfig();
  private writeChain: Promise<void> = Promise.resolve();
  /** Called whenever a setting changes, so whatever shows the settings can be brought up to date. */
  onChange: (() => void) | null = null;
  /** Where secret settings (listener tokens) are sealed instead of config.json. */
  private vault: ConfigSecretVault | null = null;
  /** True once the vault was read on load: only then may a write replace its contents. */
  private vaultLoaded = false;
  /** Secrets config.json held in plain text when loaded; kept there if the vault is unreadable. */
  private plaintextOnDisk: Record<string, string> = {};

  constructor(file: string) {
    this.file = file;
  }

  /**
   * Keeps secret settings out of config.json: they are written to the vault and blanked
   * on disk, and merged back in memory on load. Plain-text ones found on load are sealed.
   */
  useSecretVault(vault: ConfigSecretVault | null): void {
    this.vault = vault;
    this.vaultLoaded = false;
    this.plaintextOnDisk = {};
  }

  /**
   * Merges sealed secrets into the loaded config. Returns true when config.json held
   * secrets in plain text that can now be sealed. When the vault cannot be read, nothing
   * is merged and later writes leave the vault alone, so its tokens are never wiped.
   */
  private mergeSealedSecrets(): boolean {
    if (!this.vault) return false;
    this.plaintextOnDisk = collectConfigSecrets(this.current);
    let sealed: Record<string, string> = {};
    try {
      sealed = this.vault.read();
      this.vaultLoaded = true;
    } catch (error) {
      this.vaultLoaded = false;
      console.warn("[config] could not read sealed settings; leaving them untouched:", error);
    }
    const merged = mergeConfigSecrets(this.current, sealed);
    this.current = merged.config;
    return this.vaultLoaded && merged.plaintextFound;
  }

  async load(): Promise<Config> {
    try {
      const raw = await readFile(this.file, "utf8");
      // A file written by an older version may be readable by other accounts.
      await chmod(this.file, 0o600).catch(() => undefined);
      const parsed = ConfigSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        this.current = parsed.data;
        const plaintextSecrets = this.mergeSealedSecrets();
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
          const voiceChanged =
            aliasesCleaned || nextOtherNames.length !== cleanedExisting.length;
          await this.update({
            ...(voiceChanged
              ? { voice: { ...this.current.voice, otherNames: nextOtherNames } }
              : {}),
            character: { ...this.current.character, wakeAliasMigrated: true },
          });
        }
        // Tokens an earlier version wrote in plain text: seal them and blank config.json.
        if (plaintextSecrets) await this.update({});
        // ONE-TIME: offline auto-detection probes the network every minute and was on by
        // default, so an older config's `true` was not chosen. It is turned off once; a
        // later choice to turn it on is kept.
        if (this.current.offline.autoDetectDefaultOff !== true) {
          await this.update({
            offline: { ...this.current.offline, autoDetect: false, autoDetectDefaultOff: true },
          });
        }
      } else {
        console.warn(`[config] ignoring invalid config file: ${parsed.error.message}`);
        this.current = {
          ...this.current,
          character: { ...this.current.character, wakeAliasMigrated: true },
        };
        // Keep the sealed tokens, so the next save does not replace them with nothing.
        this.mergeSealedSecrets();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn(`[config] could not read ${this.file}:`, error);
      }
      // Fresh install or unreadable config: mark migration complete in memory so it never spuriously re-runs.
      this.current = {
        ...this.current,
        character: { ...this.current.character, wakeAliasMigrated: true },
      };
      this.mergeSealedSecrets();
    }
    return this.current;
  }

  get value(): Config {
    return this.current;
  }

  update(patch: Partial<Config>): Promise<void> {
    if (patch.mcp !== undefined) {
      // The hub drops an entry it cannot use (on load too): one that would be dropped is
      // refused here instead, so Settings or the CLI can say so rather than lose it silently.
      const checked = checkMcpServers(patch.mcp.servers as unknown);
      if (!checked.ok) return Promise.reject(new Error(checked.why));
      patch = { ...patch, mcp: { ...patch.mcp, servers: checked.servers } };
    }
    const vault = this.vault;
    const next = { ...this.current, ...patch };
    // A token changed while the vault is unreadable could be kept nowhere: it is not
    // written in plain text, and the vault is never overwritten without a read. Refuse,
    // so Settings says so, instead of letting it vanish at the next start.
    if (
      vault !== null &&
      !this.vaultLoaded &&
      JSON.stringify(collectConfigSecrets(next)) !==
        JSON.stringify(collectConfigSecrets(this.current))
    ) {
      return Promise.reject(new Error(SECRET_CHANGE_WHILE_VAULT_UNREADABLE));
    }
    this.current = next;
    this.onChange?.();
    // Without a successful read the vault is never overwritten (that would wipe its tokens),
    // and plain-text values already on disk stay as they were; nothing new is written plain.
    const sealing = vault !== null && this.vaultLoaded;
    const secrets = sealing ? collectConfigSecrets(this.current) : {};
    const snapshot = JSON.stringify(
      vault
        ? withoutConfigSecrets(this.current, sealing ? {} : this.plaintextOnDisk)
        : this.current,
      null,
      2,
    );
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        // Sealed first, so a token is never blanked on disk before it is kept elsewhere.
        if (sealing) vault.write(secrets);
        await mkdir(dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
        try {
          // It can hold a search key, so only the user may read it.
          await writeFile(tmp, snapshot, { encoding: "utf8", mode: 0o600 });
          await chmod(tmp, 0o600).catch(() => undefined);
          await rename(tmp, this.file);
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => undefined);
          throw err;
        }
      });
    return this.writeChain;
  }
}
