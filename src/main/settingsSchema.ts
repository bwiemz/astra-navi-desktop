import { isAbsolute } from "node:path";
import { z } from "zod";
import { isLoopbackProbeUrl } from "../core/llamaHiddenStateProbe.ts";
import { LANGUAGE_CODES } from "../core/languages.ts";
import { isStrictLoopbackHost, validateListenerBindHost } from "../core/listenerSecurity.ts";
import { BRAIN_MODELS, findCatalogEntry } from "../core/models.ts";
import { APPEARANCES, TEXT_SIZES } from "../shared/appearance.ts";
import { lazySchema } from "../shared/lazySchema.ts";
import { ALL_OPENAI_SERVER_PRESET_IDS } from "../shared/openaiPresets.ts";

/**
 * What the settings page may send. The page is her own, but what arrives from it is
 * checked all the same before anything is changed: every field has a kind and a limit,
 * and a field nobody here knows is refused.
 */

/** A name and password for the station, as the settings page sends them. What they may be is checked by the account itself. */
export const StationAccountSchema = lazySchema(() => z.object({
  username: z.string().max(64),
  password: z.string().max(200),
}));

const ConnectorSinglePatchSchema = lazySchema(() => z
  .strictObject({
    enabled: z.boolean().optional(),
    scopeConfirmed: z.boolean().optional(),
    sources: z.array(z.string().max(500)).max(64).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.enabled === true && val.scopeConfirmed !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["scopeConfirmed"],
        message: "Explicit scopeConfirmed: true is required before enabling a connector.",
      });
    }
  }));

const FilesConnectorPatchSchema = lazySchema(() => z
  .strictObject({
    enabled: z.boolean().optional(),
    scopeConfirmed: z.boolean().optional(),
    sources: z.array(z.string().max(500)).max(64).optional(),
    approvedRoots: z.array(z.string().max(500)).max(16).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.enabled === true && val.scopeConfirmed !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["scopeConfirmed"],
        message: "Explicit scopeConfirmed: true is required before enabling a connector.",
      });
    }
  }));

export const EnableConnectorIpcSchema = lazySchema(() => z.strictObject({
  kind: z.string().min(1).max(40),
  scopePromptConfirmed: z.literal(true),
  sources: z.array(z.string().max(500)).max(64).optional(),
  approvedRoots: z.array(z.string().max(500)).max(16).optional(),
}));

export const MigrationIpcSchema = lazySchema(() => z.strictObject({
  from: z.enum(["openclaw", "hermes"]),
  sourceDir: z.string().max(500).optional(),
  applySoul: z.boolean().optional(),
  applyMemories: z.boolean().optional(),
  applyMcpServers: z.boolean().optional(),
}));

export const SettingsPatchSchema = lazySchema(() => z
  .object({
    // "auto", a built-in tier, a rolling catalog preset, or a model file of the user's own.
    brain: z
      .string()
      .max(300)
      .refine(
        (value) =>
          value === "auto" ||
          Object.hasOwn(BRAIN_MODELS, value) ||
          findCatalogEntry(value) !== null ||
          (isAbsolute(value) && /\.gguf$/i.test(value)),
      ),
    language: z.enum(LANGUAGE_CODES),
    voice: z.object({ engine: z.enum(["full", "light"]), design: z.string().max(60) }),
    speed: z.number().min(0.5).max(2),
    speak: z.enum(["when-spoken-to", "always", "never"]),
    alwaysListening: z.boolean(),
    needsName: z.boolean(),
    otherNames: z.array(z.string().max(40)).max(5),
    lookWithoutAsking: z.boolean(),
    nativeVision: z.boolean(),
    groundingTier: z.enum(["brain-mmproj-2pass", "gta1-7b", "ui-tars-1.5-7b"]),
    llamaServerPath: z.string().max(300),
    visionEndpoint: z.string().max(240),
    handsOff: z.boolean(),
    keepConversations: z.boolean(),
    doNotDisturb: z.boolean(),
    presenceLockOnAway: z.boolean(),
    morningBriefing: z.boolean(),
    startAtLogin: z.boolean(),
    idleUnloadMinutes: z.number().min(0).max(1440),
    thinkingTokens: z.number().int().min(0).max(2048),
    yieldToGames: z.boolean(),
    quietInGames: z.boolean(),
    leanMemory: z.boolean(),
    fittingTools: z.boolean(),
    keepTraces: z.boolean(),
    searxngUrl: z.string().max(300),
    braveApiKey: z.string().max(200),
    braveMonthlyLimit: z.number().int().min(0).max(1_000_000),
    workInPrograms: z.boolean(),
    watch: z.boolean(),
    watchSkip: z.array(z.string().max(60)).max(30),
    hearPc: z.boolean(),
    readNotices: z.boolean(),
    noticesSkip: z.array(z.string().max(60)).max(30),
    headsUpMinutes: z.number().int().min(0).max(120),
    station: z.boolean(),
    pingPhone: z.boolean(),
    onboardingComplete: z.boolean(),
    advancedSettings: z.boolean(),
    appearance: z.enum(APPEARANCES),
    textSize: z.literal(TEXT_SIZES),
    windowMode: z.enum(["floating", "solid-docked"]),
    lowPowerStage: z.boolean(),
    stageFullFrameRate: z.boolean(),
    webcamPresence: z.boolean(),
    hologramMode: z.boolean(),
    windowPerching: z.boolean(),
    goWhereSheWorks: z.boolean(),
    liveSubtitles: z
      .object({
        enabled: z.boolean(),
        mode: z.enum(["ja-en", "auto-en", "transcribe", "calls"]),
        dualLine: z.boolean(),
        includeMicInCalls: z.boolean(),
        callsTranslateToEnglish: z.boolean(),
        fadeSeconds: z.number().min(2).max(20),
      })
      .partial()
      .strict(),
    selfRepair: z
      .object({
        enabled: z.boolean(),
        maxAttempts: z.number().int().min(3).max(20),
      })
      .partial()
      .strict(),
    tacticalOfficer: z
      .object({
        enabled: z.boolean(),
        eliteDangerous: z
          .object({
            enabled: z.boolean(),
            journalDir: z.string().max(400),
            pollMs: z.number().int().min(200).max(10_000),
          })
          .partial()
          .strict(),
        valveGsi: z
          .object({
            enabled: z.boolean(),
            port: z.number().int().min(1024).max(65535),
          })
          .partial()
          .strict(),
        simRacing: z
          .object({
            enabled: z.boolean(),
            port: z.number().int().min(1024).max(65535),
            format: z.enum(["auto", "forza", "f1", "json"]),
          })
          .partial()
          .strict(),
        calloutCooldownSeconds: z.number().int().min(3).max(120),
        maxCalloutsPerFiveMinutes: z.number().int().min(1).max(30),
      })
      .partial()
      .strict(),
    windowsAgentPlatform: z
      .object({
        enabled: z.boolean(),
        registerOutboundMcp: z.boolean(),
        outboundServerId: z
          .string()
          .trim()
          .regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
        useBuiltinConnectors: z.boolean(),
        approvedConnectorIds: z.array(z.string().trim().min(1).max(120)).max(32),
        preferStructuredRoute: z.boolean(),
        agentWorkspaceOptIn: z.boolean(),
        fallbackConstrainedWorkspace: z.boolean(),
      })
      .partial()
      .strict(),
    hotkeys: z
      .object({
        pushToTalk: z.string().max(40),
        summonHide: z.string().max(40),
        clickThrough: z.string().max(40),
        markSelection: z.string().max(40),
        dismissMarks: z.string().max(40),
      })
      .partial()
      .strict(),
    theseTwo: z.object({ keepAccessibilityOn: z.boolean() }).partial().strict(),
    character: z
      .object({
        userAddress: z.string().max(40),
        displayName: z.string().max(40),
        greetingStyle: z.string().max(160),
        traits: z.array(z.string().max(160)).max(8),
        speakInThirdPerson: z.boolean(),
        bio: z.string().max(800),
      })
      .partial()
      .strict(),
    /** Throws away a SOUL.md persona held from an import. */
    discardImportedPersona: z.literal(true),
    inference: z
      .object({
        provider: z.enum(["local", "openai-compatible"]),
        preset: z.enum(ALL_OPENAI_SERVER_PRESET_IDS),
        localEngine: z.enum(["auto", "llama-server", "node-llama-cpp"]),
        executionEngineProfile: z.enum([
          "speculative-ar-default",
          "lumine2-streaming",
          "rwkv7-o1-recurrent",
          "block-diffusion-optin",
          "mamba3-mimo-optin",
          "titans-shadow-optin",
          "huginn-looped-optin",
        ]),
        baseUrl: z.string().max(300),
        model: z.string().max(200),
        apiKey: z.string().max(400),
      })
      .partial()
      .strict(),
    voiceStreamingCascade: z.boolean(),
    voiceOmniAudioEar: z.boolean(),
    voiceTalkerReasoner: z.boolean(),
    stageOculesicsGaze: z.boolean(),
    stageNeuralFaceGesture: z.boolean(),
    stageAudio2FaceEndpoint: z
      .string()
      .max(300)
      .refine((val) => val.trim() === "" || isLoopbackProbeUrl(val.trim()), {
        message:
          "Audio2Face-3D endpoint must be empty or a loopback http(s) URL (127.0.0.1, ::1, localhost) without credentials.",
      }),
    stageGestureLsmEndpoint: z
      .string()
      .max(300)
      .refine((val) => val.trim() === "" || isLoopbackProbeUrl(val.trim()), {
        message:
          "GestureLSM endpoint must be empty or a loopback http(s) URL (127.0.0.1, ::1, localhost) without credentials.",
      }),
    strictVerifiedMode: z
      .object({
        enabled: z.boolean(),
        conformalAlpha: z.number().min(0.01).max(0.5),
        enableHiddenStateProbe: z.boolean(),
        calibrationPath: z.string().max(400),
        hiddenStateProbeUrl: z
          .string()
          .max(240)
          .refine((val) => val.trim() === "" || isLoopbackProbeUrl(val.trim()), {
            message:
              "Hidden-state probe URL must be empty or a loopback http(s) URL without credentials.",
          }),
      })
      .partial()
      .strict(),
    sdft: z
      .object({
        enabled: z.boolean(),
        minSamples: z.number().int().min(10).max(5000),
        minIdleMinutes: z.number().int().min(5).max(720),
        maxGpuTempC: z.number().int().min(40).max(95),
      })
      .partial()
      .strict(),
    tier10: z
      .object({
        workerMesh: z.boolean(),
        modelCascade: z.boolean(),
        loraSubAgents: z.boolean(),
        predictivePrewarm: z.boolean(),
        pushEvents: z.boolean(),
        hardwareTelemetry: z.boolean(),
        sessionContinuity: z.boolean(),
        causalDryRun: z.boolean(),
        skillCompiler: z.boolean(),
        microSandbox: z.boolean(),
        episodicCalibration: z.boolean(),
        attentionArbiter: z.boolean(),
        nightlyHygiene: z.boolean(),
        fullDuplexVoice: z.boolean(),
        phonemeVisemes: z.boolean(),
        selfDistillation: z.boolean(),
        signedPlugins: z.boolean(),
        nativeMultimodal: z.boolean(),
        householdIsolation: z.boolean(),
        stationFederation: z.boolean(),
      })
      .partial()
      .strict(),
    listeners: z
      .object({
        localApi: z
          .object({
            enabled: z.boolean(),
            host: z
              .string()
              .trim()
              .max(120)
              .refine((h) => isStrictLoopbackHost(h), {
                message: "Local API host must be strict loopback (127.0.0.1, ::1, or localhost).",
              }),
            port: z.number().int().min(0).max(65535),
            allowedNamespaces: z.array(z.string().max(64)).max(16),
            allowedVisibilities: z.array(z.enum(["public", "shared", "private"])).max(3),
          })
          .partial()
          .strict(),
        mcpServer: z
          .object({
            enabled: z.boolean(),
            transport: z.enum(["http", "stdio"]),
            host: z
              .string()
              .trim()
              .max(120)
              .refine((h) => isStrictLoopbackHost(h), {
                message: "MCP Server host must be strict loopback (127.0.0.1, ::1, or localhost).",
              }),
            port: z.number().int().min(0).max(65535),
            allowedNamespaces: z.array(z.string().max(64)).max(16),
            allowedVisibilities: z.array(z.enum(["public", "shared", "private"])).max(3),
          })
          .partial()
          .strict(),
        a2a: z
          .object({
            enabled: z.boolean(),
            lanOptIn: z.boolean(),
            host: z
              .string()
              .trim()
              .max(120)
              .refine((h) => validateListenerBindHost("a2a", h, { lanOptIn: true }).ok, {
                message: "A2A bind host must be loopback or a private LAN IP.",
              }),
            port: z.number().int().min(0).max(65535),
          })
          .partial()
          .strict(),
        wyoming: z
          .object({
            enabled: z.boolean(),
            lanOptIn: z.boolean(),
            host: z
              .string()
              .trim()
              .max(120)
              .refine((h) => validateListenerBindHost("wyoming", h, { lanOptIn: true }).ok, {
                message: "Wyoming bind host must be loopback or a private LAN IP.",
              }),
            port: z.number().int().min(0).max(65535),
          })
          .partial()
          .strict(),
        sync: z
          .object({
            enabled: z.boolean(),
            lanOptIn: z.boolean(),
            host: z
              .string()
              .trim()
              .max(120)
              .refine((h) => validateListenerBindHost("sync", h, { lanOptIn: true }).ok, {
                message: "Sync bind host must be loopback or a private LAN IP.",
              }),
            port: z.number().int().min(0).max(65535),
          })
          .partial()
          .strict(),
      })
      .partial()
      .strict(),
    connectors: z
      .strictObject({
        files: FilesConnectorPatchSchema.optional(),
        email: ConnectorSinglePatchSchema.optional(),
        chat: ConnectorSinglePatchSchema.optional(),
        browser: ConnectorSinglePatchSchema.optional(),
        calendar: ConnectorSinglePatchSchema.optional(),
        transcript: ConnectorSinglePatchSchema.optional(),
        screenTimeline: ConnectorSinglePatchSchema.optional(),
      })
      .superRefine((val, ctx) => {
        const enabledEntries = Object.entries(val).filter(
          ([, entry]) => entry !== undefined && entry.enabled === true,
        );
        if (enabledEntries.length > 1) {
          ctx.addIssue({
            code: "custom",
            message: "Only one connector may be enabled per explicit opt-in change.",
          });
        }
      }),
    offline: z.strictObject({
      forced: z.boolean().optional(),
      autoDetect: z.boolean().optional(),
    }),
    hardware: z.strictObject({
      vramBudgetProfile: z
        .enum(["auto", "8gb", "12gb", "16gb", "24gb", "32gb", "enterprise"])
        .optional(),
      cpuRamCapMb: z.number().int().min(0).max(262_144).optional(),
    }),
    expressiveGpuTts: z
      .strictObject({
        enabled: z.boolean().optional(),
        userConsented: z.boolean().optional(),
        mode: z.enum(["off", "local-gpu", "lan-pinned", "local_gpu", "pinned_lan_https"]).optional(),
        engine: z
          .enum(["qwen3-tts", "kokoro-gpu", "chatterbox-turbo", "openai-audio-wav"])
          .optional(),
        endpointUrl: z.string().max(400).optional(),
        pinnedCertSha256: z.string().max(128).optional(),
        authToken: z.string().max(512).optional(),
        clearAuthToken: z.boolean().optional(),
      }),
    ambientPresence: z
      .strictObject({
        enabled: z.boolean().optional(),
        homeAssistantUrl: z.string().max(400).optional(),
        homeAssistantToken: z.string().max(1024).optional(),
        clearHomeAssistantToken: z.boolean().optional(),
        certSha256: z.string().max(96).optional(),
        scenes: z
          .strictObject({
            welcome_home: z.string().max(80).optional(),
            focus: z.string().max(80).optional(),
            gaming: z.string().max(80).optional(),
            away: z.string().max(80).optional(),
          })
          .optional(),
        debounceMs: z.number().int().min(600_000).max(86_400_000).optional(),
        hysteresisMs: z.number().int().min(0).max(600_000).optional(),
      }),
    companion: z
      .strictObject({
        agencyMode: z.enum(["delegate", "copilot", "socratic_mentor"]).optional(),
      }),
  })
  .partial()
  .strict());

export const ListenerTargetSchema = lazySchema(() => z.enum(["localApi", "mcpServer", "a2a", "wyoming"]));

export const ProfileBackupPassphraseSchema = lazySchema(() => z
  .object({
    passphrase: z
      .string()
      .min(1)
      .max(512)
      .refine(
        (value) => value.trim().length > 0,
        "Profile backup passphrase cannot be empty or whitespace-only.",
      ),
  })
  .strict());

export const RecoverEncryptionSchema = lazySchema(() => z
  .object({
    recoveryKey: z.string().max(256).optional(),
    recoveryPassphrase: z.string().max(512).optional(),
    /** Needed when the computer has no usable keyring: it then protects the recovered key. */
    newPassphrase: z.string().max(512).optional(),
  })
  .strict()
  .refine(
    (value) =>
      (typeof value.recoveryKey === "string" && value.recoveryKey.trim().length > 0) ||
      (typeof value.recoveryPassphrase === "string" && value.recoveryPassphrase.trim().length > 0),
    "Provide a recovery key or recovery passphrase.",
  ));

export const AcknowledgeRecoveryKeySchema = lazySchema(() => z
  .object({
    recoveryKey: z.string().min(1).max(256),
  })
  .strict());

export const QuarantineLockedDataSchema = lazySchema(() => z
  .object({
    confirmText: z.string().max(32),
  })
  .strict());

export const RecoveryPassphraseSchema = lazySchema(() => z
  .object({
    passphrase: z
      .string()
      .min(1)
      .max(512)
      .refine(
        (value) => value.trim().length > 0,
        "Recovery passphrase cannot be empty or whitespace-only.",
      ),
  })
  .strict());

export const SyncPairJoinStartSchema = lazySchema(() => z
  .object({
    endpoint: z.string().trim().min(1).max(240),
    code: z.string().trim().min(1).max(40),
    label: z.string().trim().max(80).optional(),
  })
  .strict());

export const SyncPairJoinConfirmSchema = lazySchema(() => z
  .object({
    ticket: z.string().trim().min(1).max(128),
  })
  .strict());

export const SyncPairJoinCancelSchema = lazySchema(() => z
  .object({
    ticket: z.string().trim().max(128).optional(),
  })
  .strict());

export const SyncPairIncomingConfirmSchema = lazySchema(() => z
  .object({
    nodeId: z.string().trim().min(1).max(80),
  })
  .strict());

export const SyncPairIncomingRejectSchema = lazySchema(() => z
  .object({
    nodeId: z.string().trim().max(80).optional(),
  })
  .strict());

export const SyncUnpairPeerSchema = lazySchema(() => z
  .object({
    peerId: z.string().trim().min(1).max(80),
  })
  .strict());
