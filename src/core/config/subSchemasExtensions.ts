import { z } from "zod";
import { ALL_OPENAI_SERVER_PRESET_IDS } from "../../shared/openaiPresets.ts";
import { isStrictLoopbackHost, validateListenerBindHost } from "../listenerSecurity.ts";
import { ConnectorConfigEntrySchema } from "./subSchemasCore.ts";

export const RoutingConfigSchema = z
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
  .prefault({});

export const ProvidersConfigSchema = z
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
  .prefault({});

export const OfflineConfigSchema = z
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
  .prefault({});

export const ListenersConfigSchema = z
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
  .prefault({});

export const ConnectorsConfigSchema = z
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
  .prefault({});

export const VisualEpisodicConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    visualThumbnailsEnabled: z.boolean().default(false),
    visualRetentionDays: z.number().int().min(7).max(30).default(7),
    maxThumbnailRingMiB: z.number().int().min(1).max(256).default(256),
  })
  .prefault({});

export const LiveConnectorsConfigSchema = z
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
  .prefault({});

export const TacticalOfficerConfigSchema = z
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
  .prefault({});

export const WindowsAgentPlatformConfigSchema = z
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
  .prefault({});

export const QuietHoursConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    startHour: z.number().int().min(0).max(23).default(23),
    endHour: z.number().int().min(0).max(23).default(7),
  })
  .prefault({});

export const DailyRitualsConfigSchema = z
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
  .prefault({});

export const ContextPulseConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
  })
  .prefault({});

export const BrowserConfigSchema = z
  .object({
    userCdpUrl: z.string().max(240).default(""),
    interactiveBrowserActionsEnabled: z.boolean().default(false),
    allowlist: z.array(z.string().max(300)).max(64).default([]),
  })
  .prefault({});

export const AmbientPresenceConfigSchema = z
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
  .prefault({});

export const IdeBridgeConfigSchema = z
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
  .prefault({});

export const MagneticChatConfigSchema = z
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
  .default(null);

export const StrictVerifiedModeConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    conformalAlpha: z.number().min(0.01).max(0.5).default(0.1),
    enableHiddenStateProbe: z.boolean().default(false),
    calibrationPath: z.string().max(400).default(""),
    hiddenStateProbeUrl: z.string().max(240).default(""),
  })
  .prefault({});

export const TruthfulnessConfigSchema = z
  .object({
    onnxSpanVerifierEnabled: z.boolean().default(true),
    singlePassAbstentionEnabled: z.boolean().default(true),
    conformalAlpha: z.number().min(0.01).max(0.25).default(0.05),
    abstentionInflationCeiling: z.number().min(0.01).max(0.1).default(0.03),
    antiSycophancyMode: z.enum(["off", "balanced", "strict"]).default("balanced"),
    prefixMoodGbnfEnabled: z.boolean().default(true),
  })
  .prefault({});

export const SafetyConfigSchema = z
  .object({
    whiteBoxProbeEscalation: z
      .enum(["advisory_escalate", "diagnostic_only", "off"])
      .default("advisory_escalate"),
  })
  .prefault({});

export const SdftConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    minSamples: z.number().int().min(10).max(5000).default(50),
    minIdleMinutes: z.number().int().min(5).max(720).default(30),
    maxGpuTempC: z.number().int().min(40).max(95).default(72),
    pythonPath: z.string().max(300).default(""),
    trainerScriptPath: z.string().max(300).default(""),
  })
  .prefault({});

export const StageConfigSchema = z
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
  .prefault({});

export const RealtimeReflexConfigSchema = z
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
  .prefault({});

export const ComputeAudioConfigSchema = z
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
  .prefault({});
