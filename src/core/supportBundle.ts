import { isIPv6 } from "node:net";
import { homedir } from "node:os";
import type { BootstrapStatusView, HardwareRecommendationView } from "../shared/settings.ts";
import type { RedactedCommunityKeysSupportView } from "../shared/wasmCommunityIpc.ts";
import {
  AMBIENT_HA_FORBIDDEN_BUNDLE_FIELDS,
  AMBIENT_HA_REDACTION_PATTERNS,
  redactAmbientHaSecrets,
} from "./ambientPresence.ts";
import { redactCommunityKeysForSupportBundle } from "./communityPublisherKeys.ts";
import type { CrashpadSummary } from "./crashSummary.ts";
import type { SelfCheckResult } from "./selfCheck.ts";
import {
  redactWasmKvTelemetry,
  type RedactedWasmKvTelemetry,
} from "./wasmPluginKv.ts";
import {
  findPrivateKeyBlocks,
  hidePrivateKeyBlocks,
  PRIVATE_KEY_END_TEST_RE,
  PRIVATE_KEY_HEADER_RE,
  PRIVATE_KEY_HEADER_TEST_RE,
  PRIVATE_KEY_TRUNCATED_RE,
  withoutSecrets,
} from "./secrets.ts";

export interface SupportBundleInput {
  appVersion: string;
  edition: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  electronVersion?: string;
  desktopSessionNotice?: string | null;
  selfCheck?: SelfCheckResult | null;
  hardware?: HardwareRecommendationView | null;
  bootstrapStatus?: BootstrapStatusView | null;
  recentErrors?: readonly string[];
  settingsSummary?: {
    brain: string;
    language: string;
    voiceEngine: string;
    speak: string;
    handsOff: boolean;
    lookWithoutAsking: boolean;
    yieldToGames: boolean;
    quietInGames: boolean;
    fittingTools: boolean;
    keepTraces: boolean;
    advancedSettings: boolean;
    stationOpen: boolean;
    enabledTier10Flags: readonly string[];
  };
  /** Strict credentials (API keys, tokens, passwords, PINs): redacted at any length (>= 2), never exempted by dictionary words. */
  credentialLiterals?: readonly string[];
  /** Identifiers (hostnames, usernames, machine names, MCP HOST*): whole-token case-insensitive, skipping common dictionary words left to structural scrubbers. */
  extraSecretLiterals?: readonly string[];
  /** Legacy MCP env/header values (treated as credentials excluding obvious boolean/log-level values). */
  mcpEnvLiterals?: readonly string[];
  /** Optional T-6b community publisher keyring (redacted to aggregate counts & 8-hex prefixes). */
  communityKeys?: Parameters<typeof redactCommunityKeysForSupportBundle>[0];
  /** Optional T-3 WASM plugin KV telemetry (redacted to aggregate counts & bytes only). */
  wasmKvTelemetry?: Parameters<typeof redactWasmKvTelemetry>[0];
  /** Optional local zero-PII Crashpad summaries (every field re-scrubbed before inclusion). */
  crashpadSummaries?: readonly CrashpadSummary[];
}

export interface RedactedSupportBundle {
  schemaVersion: 1;
  generatedAt: string;
  privacyNotice: string;
  app: {
    version: string;
    edition: string;
    platform: string;
    arch: string;
    nodeVersion: string;
    electronVersion: string | null;
  };
  desktopSession: {
    notice: string | null;
  };
  hardware: HardwareRecommendationView | null;
  bootstrapStatus: BootstrapStatusView | null;
  selfCheck: {
    lines: { system: string; ok: boolean; detail: string }[];
    storage: { label: string; bytes: number; inUse?: boolean; spare?: boolean }[];
    freeBytes: number | null;
  } | null;
  settingsSummary: SupportBundleInput["settingsSummary"] | null;
  recentErrors: string[];
  communityKeys?: RedactedCommunityKeysSupportView;
  wasmKvTelemetry?: RedactedWasmKvTelemetry;
  crashpadSummaries?: CrashpadSummary[];
  redactionsApplied: number;
}

export const FORBIDDEN_BUNDLE_FIELDS = [
  "conversations",
  "conversationHistory",
  "pastExchanges",
  "memory",
  "journal",
  "transcripts",
  "braveApiKey",
  "searxngUrl",
  "sshHost",
  "privateKey",
  "stationAccount",
  "password",
  "apiKey",
  "openaiApiKey",
  "anthropicApiKey",
  "geminiApiKey",
  "providers",
  "headers",
  "env",
  "credentialLiterals",
  "extraSecretLiterals",
  "mcpEnvLiterals",
  "bearerToken",
  "token",
  "tokenHash",
  "tokens",
  "tokenBindings",
  "psk",
  "wyomingPsk",
  "sharedSecret",
  "authToken",
  "keyPem",
  "privateKeyPem",
  "publicKeyPem",
  "clientKeyPem",
  "clientCertPem",
  "caCertPem",
  "caPem",
  "certPem",
  "pinnedCertSha256",
  "tlsCertSha256",
  "communityPublisherKeys",
  // Per-plugin connection settings can hold service URLs and tokens (e.g. Home Assistant).
  "pluginConnections",
  "listeners",
  "localApi",
  "mcpServer",
  // S-1 Affective Continuity & S-4 Daily Rituals / Open Loops / Scrapbook (strictly local-only, never exported in diagnostics).
  "companionState",
  "companion_state",
  "rapport",
  "runningJokes",
  "affectiveState",
  "dailyRituals",
  "daily_rituals",
  "openLoops",
  "open_loops",
  "scrapbook",
  "sharedScrapbook",
  // C1 shared stories: his words and the errors they were about, sealed in stories.enc.
  "stories",
  "stories.enc",
  // Passive episodes & episodic graph / context pulse (strictly local-only).
  "passiveEpisodes",
  "passive_episodes",
  "presenceLockOnAway",
  "episodes",
  "episodicGraph",
  "contextPulse",
  // S-6b Manual Static Cloud Profile Card (sealed at rest, never exported in diagnostics).
  "cloudProfileCard",
  "cloud_profile_card",
  "staticBio",
  "tonePreferences",
  "displayPreferences",
  // Phase 9 E1 practice lessons and their attempts (sealed at rest, never exported in diagnostics).
  "lessons",
  "lessons.enc",
  // T-3 WASM KV/WS tokens, O-1 IDE bridge tokens, T-6b publisher keys & dev pins, R-5 Tailscale/mesh identifiers.
  "wasmKv",
  "wasmPluginKv",
  "wasmWsToken",
  "wasmWsTokens",
  "wasmKvSecrets",
  "pluginKv",
  "ideBridge",
  "ideBridgeToken",
  "bridgeToken",
  "publisherKey",
  "publisherKeys",
  "trustedPublicKeysPem",
  "trustedPublisherKeys",
  "devUnsignedPins",
  "tailscaleHostname",
  "tailscaleIp",
  "tailscaleIps",
  "magicDnsHost",
  "tailnet",
  "pairingToken",
  "meshDeepLink",
  // T-4b MCP Directory secrets, pins, lockfile, and approval nonces.
  "mcpLockfile",
  "mcp_lockfile",
  "mcpToolsLock",
  "mcpPins",
  "mcp_pins",
  "mcpDirectorySecrets",
  "approvalNonce",
  "canonicalSha256",
  "toolHashesSha256",
  // Mission Inbox, hybrid recovery proposals, and mission step artifacts.
  "missionInbox",
  "mission_inbox",
  "recoveryProposals",
  "pendingRecovery",
  "missionArtifacts",
  // R-7 Managed Llama Server, V-4b LAN/Expressive GPU TTS, vision/CDP endpoints.
  "managedLlamaServer",
  "managed_llama_server",
  "llamaServerToken",
  "llamaServerUrl",
  "expressiveGpuTts",
  "expressive_gpu_tts",
  "expressiveGpuTtsToken",
  "expressiveTtsToken",
  "expressiveTtsUrl",
  "expressiveTtsHost",
  "expressiveAuthToken",
  "authTokenEnv",
  "lanTts",
  "lanTtsUrl",
  "lanTtsToken",
  "lanTtsHost",
  "ttsToken",
  "ttsAuthToken",
  "visionEndpoint",
  "userCdpUrl",
  // A-8 Loopback VMC / VTube Studio bridge credentials (in-memory only, never exported).
  "vtsAuthToken",
  "vts_auth_token",
  // VO-8a Multimodal raw audio payloads (WAV/PCM/Opus base64 or binary blobs — NEVER exported).
  "input_audio",
  "inputAudio",
  "rawAudio",
  "raw_audio",
  "audioBase64",
  "audio_base64",
  "audioBytes",
  "audio_bytes",
  "audioBlob",
  "audio_blob",
  "pcmBytes",
  "pcm_bytes",
  "pcmBase64",
  "pcm_base64",
  "wavBase64",
  "wav_base64",
  "opusBase64",
  "opus_base64",
  "audioData",
  "audio_data",
  "audioBuffer",
  "audio_buffer",
  "reference_pcm_s16le_base64",
  "audioPcm16Base64",
  "voiceReferenceWav",
  "voice_reference_wav",
  // SA-8 Read-Only-First Live Personal Connectors credentials, private endpoints & local-only content.
  "liveConnectors",
  "live_connectors",
  "imapPassword",
  "jmapToken",
  "caldavPassword",
  "caldavToken",
  "githubToken",
  "githubPat",
  "github_pat",
  "vaultPath",
  "vaultSnippets",
  "emailBodies",
  "emailDrafts",
  "calendarDescriptions",
  // C-7 Macro-transition Ambient Home Assistant credentials & private endpoint URLs.
  "ambientPresence",
  "ambient_presence",
  ...AMBIENT_HA_FORBIDDEN_BUNDLE_FIELDS,
] as const;

const RAW_AUDIO_FIELD_SET: ReadonlySet<string> = new Set([
  "input_audio",
  "inputAudio",
  "rawAudio",
  "raw_audio",
  "audioBase64",
  "audio_base64",
  "audioBytes",
  "audio_bytes",
  "audioBlob",
  "audio_blob",
  "pcmBytes",
  "pcm_bytes",
  "pcmBase64",
  "pcm_base64",
  "wavBase64",
  "wav_base64",
  "opusBase64",
  "opus_base64",
  "audioData",
  "audio_data",
  "audioBuffer",
  "audio_buffer",
  "reference_pcm_s16le_base64",
  "audioPcm16Base64",
  "voiceReferenceWav",
  "voice_reference_wav",
]);

const RAW_AUDIO_FIELD_KEY_RE =
  /^(?:input[_-]?audio|raw[_-]?audio|audio[_-]?(?:base64|bytes|blob|data|buffer|pcm16base64)|(?:pcm|wav|opus)[_-]?(?:bytes|base64)|reference_pcm_s16le_base64|voice[_-]?reference[_-]?wav)$/i;

const DATA_AUDIO_URI_RE = /data:audio\/[a-z0-9.+-]+(?:;[^,\s"'<>]+)*,[A-Za-z0-9+/=_%-]{4,}/gi;
const BASE64_AUDIO_HEADER_RE = /(?<![A-Za-z0-9+/])(?:UklGR|T2dnUw|ZkxhQw)[A-Za-z0-9+/=_-]{16,}/g;
const BINARY_WAV_BLOB_RE = /RIFF[\s\S]{4}WAVE(?:fmt |data)[^\n"'}\]]*/g;
const BINARY_OPUS_BLOB_RE = /OggS[\s\S]{2,64}OpusHead[^\n"'}\]]*/g;

/**
 * Recursively strips raw binary/base64 audio fields (`input_audio`, `audioBase64`, `pcmBytes`,
 * `Buffer`/`TypedArray` blobs, and `data:audio/...` strings) from any diagnostic object before
 * serialization into a support bundle (`VO-8a`).
 */
export function stripRawAudioFromDiagnosticValue(value: unknown, depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value
      .replace(DATA_AUDIO_URI_RE, "[redacted-audio]")
      .replace(BASE64_AUDIO_HEADER_RE, "[redacted-audio]")
      .replace(BINARY_WAV_BLOB_RE, "[redacted-audio]")
      .replace(BINARY_OPUS_BLOB_RE, "[redacted-audio]");
  }
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return "[redacted-audio]";
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripRawAudioFromDiagnosticValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (RAW_AUDIO_FIELD_SET.has(key) || RAW_AUDIO_FIELD_KEY_RE.test(key)) {
        continue;
      }
      out[key] = stripRawAudioFromDiagnosticValue(val, depth + 1);
    }
    return out;
  }
  return value;
}

const COMMON_NON_SECRET_LITERALS = new Set([
  "true",
  "false",
  "null",
  "none",
  "info",
  "debug",
  "warn",
  "warning",
  "error",
  "trace",
  "fatal",
  "verbose",
  "silent",
  "localhost",
  "default",
  "development",
  "production",
  "staging",
  "testing",
  "local",
  "public",
  "private",
  "enabled",
  "disabled",
  "utf8",
  "utf-8",
  "ascii",
  "json",
  "text",
  "plain",
  "http",
  "https",
  "stdio",
  "status",
  "server",
  "client",
  "system",
]);

/**
 * Common English dictionary words that may appear as machine nicknames or first names
 * ("Home", "Will", "May", "Work", "Main") — left to the structural path/email/IP/URL
 * pass in Pass 1 so prose ("I will check", "at home") and paths aren't mangled.
 * Never includes short host/user identifiers like `admin`, `nas`, `pve`, or `kenji`,
 * and never includes `COMMON_NON_SECRET_LITERALS` (`true`/`info` exemptions apply to MCP env only).
 */
const COMMON_IDENTIFIER_DICTIONARY_WORDS = new Set([
  "home",
  "will",
  "may",
  "mark",
  "grace",
  "hope",
  "bill",
  "grant",
  "chase",
  "work",
  "office",
  "desk",
  "main",
  "play",
  "game",
  "media",
  "host",
  "user",
  "test",
  "dev",
  "prod",
]);

/** Non-secret MCP config env key patterns (ports, timeouts, limits, retries, region/mode/logging) — NEVER skips HOST/HOSTNAME! */
const NON_SECRET_MCP_ENV_KEY_RE =
  /^(?:PORT|.*_PORT|.*TIMEOUT.*|.*_MS|.*_SEC|.*_SECONDS|MAX_.*|MIN_.*|.*_LIMIT|.*LIMIT|RETRIES|.*_RETRIES|WORKERS|.*_WORKERS|CONCURRENCY|TZ|LANG|LC_ALL|NODE_ENV|LOG_LEVEL|DEBUG|VERBOSE|COLOR|NO_COLOR|TERM|CI|REGION|.*_REGION|ZONE|.*_ZONE|ENV|ENVIRONMENT|STAGE|MODE|FORMAT|LOCALE|LANGUAGE|ENCODING|CHARSET|THEME|PLATFORM|ARCH)$/i;

/** MCP env keys that hold host/user/endpoint identifiers (including HOST and HOSTNAME). */
const IDENTIFIER_MCP_ENV_KEY_RE =
  /(?:^|_)(?:HOST|HOSTNAME|SERVER|DOMAIN|USER|USERNAME|EMAIL|URL|URI|ENDPOINT)$/i;

/** MCP env keys that hold credentials/secrets (tokens, keys, passwords, PINs, auth headers). */
const CREDENTIAL_MCP_ENV_KEY_RE =
  /(?:^|_)(?:TOKEN|SECRET|KEY|PASS|PASSWORD|PWD|AUTH|AUTHORIZATION|CRED|CREDENTIAL|CREDENTIALS|BEARER|COOKIE|SESSION|PIN|PRIVATE|SIGNING|WEBHOOK|DSN|CERT|JWT|OAUTH|PAT|API)$/i;

/** Secret-shaped value prefixes for unlisted env keys. */
const SECRET_VALUE_PREFIX_RE = /^(?:sk-|ghp_|gho_|github_pat_|xox[baprs]-|AIza|AKIA|Bearer\s|Basic\s)/i;

/** CLI flag names in MCP server `args` that carry credentials. */
const SECRET_CLI_FLAG_RE =
  /^--?(?:[a-z0-9_-]*[_-])?(?:token|secret|password|passwd|pwd|api[-_]?key|auth|bearer|credential|key|pin)$/i;

/**
 * Separates MCP server headers, CLI args, and environment variables into `credentials`
 * (headers, tokens, passwords, PINs) and `identifiers` (HOST, HOSTNAME, *_HOST, *_USER, *_URL),
 * while skipping benign numeric/config env keys (`*_PORT`, `*TIMEOUT*`, `*_MS`, `MAX_*`,
 * `*LIMIT*`, `REGION`) and never treating short unlisted config values like `REGION=us` as
 * unrestricted credentials.
 */
export function collectMcpRedactionLists(
  servers: readonly {
    headers?: Record<string, string>;
    env?: Record<string, string>;
    args?: readonly string[];
  }[],
): { credentials: string[]; identifiers: string[] } {
  const credentials: string[] = [];
  const identifiers: string[] = [];
  for (const server of servers) {
    for (const val of Object.values(server.headers ?? {})) {
      if (typeof val === "string" && val.trim().length > 0) credentials.push(val);
    }
    const args = server.args ?? [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (typeof arg !== "string") continue;
      const trimmed = arg.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx > 1 && trimmed.startsWith("-")) {
        const flagName = trimmed.slice(0, eqIdx);
        const flagVal = trimmed.slice(eqIdx + 1).trim();
        if (flagVal && SECRET_CLI_FLAG_RE.test(flagName)) {
          credentials.push(flagVal);
          continue;
        }
        if (/^(?:https?|wss?):\/\//i.test(flagVal)) {
          identifiers.push(flagVal);
          continue;
        }
      } else if (SECRET_CLI_FLAG_RE.test(trimmed)) {
        const next = args[i + 1];
        if (typeof next === "string" && next.trim() && !next.trim().startsWith("-")) {
          credentials.push(next.trim());
          i += 1;
          continue;
        }
      }
      if (/^(?:https?|wss?):\/\//i.test(trimmed)) {
        identifiers.push(trimmed);
      } else if (SECRET_VALUE_PREFIX_RE.test(trimmed)) {
        credentials.push(trimmed);
      }
    }
    for (const [rawKey, val] of Object.entries(server.env ?? {})) {
      if (typeof val !== "string") continue;
      const trimmedVal = val.trim();
      if (trimmedVal.length === 0) continue;
      const key = rawKey.trim();
      if (NON_SECRET_MCP_ENV_KEY_RE.test(key)) continue;
      if (IDENTIFIER_MCP_ENV_KEY_RE.test(key)) {
        identifiers.push(trimmedVal);
      } else if (CREDENTIAL_MCP_ENV_KEY_RE.test(key)) {
        credentials.push(trimmedVal);
      } else if (trimmedVal.length >= 12 || SECRET_VALUE_PREFIX_RE.test(trimmedVal)) {
        credentials.push(trimmedVal);
      } else if (
        trimmedVal.length >= 3 &&
        !COMMON_IDENTIFIER_DICTIONARY_WORDS.has(trimmedVal.toLowerCase())
      ) {
        identifiers.push(trimmedVal);
      }
    }
  }
  return { credentials, identifiers };
}

/** Backwards-compatible wrapper returning all MCP secrets (credentials + host/user identifiers) except non-secret config keys. */
export function collectMcpEnvSecrets(
  servers: readonly {
    headers?: Record<string, string>;
    env?: Record<string, string>;
    args?: readonly string[];
  }[],
): string[] {
  const { credentials, identifiers } = collectMcpRedactionLists(servers);
  return [...credentials, ...identifiers];
}

export interface LanTtsRedactionSource {
  endpointUrl?: string | null;
  baseUrl?: string | null;
  host?: string | null;
  authToken?: string | null;
  bearerToken?: string | null;
  apiKey?: string | null;
  pinnedCertSha256?: string | null;
  caCertPem?: string | null;
  authTokenEnv?: string | null;
}

export interface ConfigRedactionSource {
  search?: { braveApiKey?: string | null; searxngUrl?: string | null };
  inference?: {
    apiKey?: string | null;
    baseUrl?: string | null;
    managedLlamaServer?: {
      baseUrl?: string | null;
      bearerToken?: string | null;
      authToken?: string | null;
      modelPath?: string | null;
      mmprojPath?: string | null;
      binaryPath?: string | null;
      rpcTunnels?: readonly {
        remoteHost?: string | null;
        expectedServerCertSha256?: string | null;
        clientCertPem?: string | null;
        clientKeyPem?: string | null;
        caCertPem?: string | null;
        expectedHostKeyFingerprint?: string | null;
        sshUser?: string | null;
      }[];
    } | null;
  };
  sight?: {
    visionEndpoint?: string | null;
    llamaServerPath?: string | null;
  };
  voice?: {
    engine?: string;
    lanTts?: LanTtsRedactionSource | null;
    expressiveGpuTts?: LanTtsRedactionSource | null;
  };
  lanTts?: LanTtsRedactionSource | null;
  expressiveGpuTts?: LanTtsRedactionSource | null;
  providers?: {
    openai?: { apiKey?: string | null; baseUrl?: string | null };
    anthropic?: { apiKey?: string | null; baseUrl?: string | null };
    gemini?: { apiKey?: string | null; baseUrl?: string | null };
  };
  routing?: {
    bindings?: Record<string, { baseUrl?: string | null }>;
    cascadeTarget?: {
      baseUrl?: string | null;
      apiKey?: string | null;
      tlsCertSha256?: string | null;
    } | null;
    gameModeLanFailover?: {
      baseUrl?: string | null;
      apiKey?: string | null;
      tlsCertSha256?: string | null;
      clientKeyPem?: string | null;
      clientCertPem?: string | null;
      caCertPem?: string | null;
    } | null;
  };
  browser?: {
    userCdpUrl?: string | null;
  };
  agenda?: {
    calendars?: readonly { source?: string | null }[];
  };
  fleet?: {
    machines?: readonly { name?: string | null; host?: string | null; user?: string | null }[];
  };
  wave2?: {
    lanPeers?: readonly { id?: string | null; label?: string | null; endpoint?: string | null }[];
    pluginConnections?: Readonly<
      Record<
        string,
        {
          destinations?: readonly string[];
          settings?: Readonly<Record<string, string | number | boolean | readonly string[]>>;
        }
      >
    >;
  };
  mcp?: {
    servers?: readonly {
      url?: string | null;
      headers?: Record<string, string>;
      env?: Record<string, string>;
      args?: readonly string[];
    }[];
  };
  /** T-4b MCP Directory secrets and pinned digest tokens. */
  mcpDirectory?: {
    secrets?: readonly (string | null | undefined)[];
    pins?: readonly (string | null | undefined)[];
  };
  listeners?: {
    localApi?: { bearerToken?: string | null; tokens?: readonly { token?: string | null }[] };
    mcpServer?: { bearerToken?: string | null; tokens?: readonly { token?: string | null }[] };
    a2a?: {
      host?: string | null;
      bearerToken?: string | null;
      privateKeyPem?: string | null;
      keyPem?: string | null;
    };
    wyoming?: {
      host?: string | null;
      authToken?: string | null;
      psk?: string | null;
      bearerToken?: string | null;
    };
    sync?: {
      host?: string | null;
    };
  };
  tacticalOfficer?: {
    valveGsi?: { authToken?: string | null };
    eliteDangerous?: { journalDir?: string | null };
  };
  /** O-1 / C-8 IDE bridge auth token, endpoint & remote workspace mappings. */
  ideBridge?: {
    token?: string | null;
    authToken?: string | null;
    bearerToken?: string | null;
    endpoint?: string | null;
    remoteWorkspaceMap?: readonly {
      remoteAuthority?: string | null;
      remoteRoot?: string | null;
      localRoot?: string | null;
    }[];
  };
  /** T-3 WASM plugin mediated WS tokens, KV secrets, and T-6 publisher keys. */
  wasmPlugins?: {
    wsTokens?: readonly (string | null | undefined)[];
    kvSecrets?: readonly (string | null | undefined)[];
    publisherKeys?: readonly (string | null | undefined)[];
  };
  /** R-5 Station Tailscale MagicDNS / tailnet addresses & pairing token. */
  station?: {
    tailscaleHostname?: string | null;
    magicDnsHost?: string | null;
    tailscaleIp?: string | null;
    tailscaleIps?: readonly (string | null | undefined)[];
    pairingToken?: string | null;
  };
  /** S-6b Manual Static Cloud Profile Card contents (scrubbed if ever echoed in error text). */
  cloudProfileCard?: {
    displayName?: string | null;
    tonePreferences?: string | null;
    displayPreferences?: string | null;
    staticBio?: string | null;
  } | null;
  /** T-6 Enrolled community Ed25519 publisher keys. */
  publisherKeys?: readonly (string | null | undefined)[];
  /** Phase 0 BYO custom brain enterprise endpoints. */
  customBrain?: {
    models?: readonly { baseUrl?: string | null }[];
  };
  /** SA-8 Live Personal Connectors (Email, CalDAV, GitHub Triage, VaultRagIndex). */
  liveConnectors?: {
    email?: {
      sessionUrl?: string | null;
      imapHost?: string | null;
      username?: string | null;
      password?: string | null;
      bearerToken?: string | null;
      pinnedCertSha256?: string | null;
    } | null;
    caldav?: {
      calendarUrl?: string | null;
      username?: string | null;
      password?: string | null;
      bearerToken?: string | null;
      pinnedCertSha256?: string | null;
    } | null;
    github?: {
      apiBaseUrl?: string | null;
      token?: string | null;
      pinnedCertSha256?: string | null;
    } | null;
    vaultRag?: {
      vaultPath?: string | null;
    } | null;
  } | null;
  /** C-7 Opt-in Macro-Transition Ambient Home Assistant presence. */
  ambientPresence?: {
    homeAssistantUrl?: string | null;
    homeAssistantToken?: string | null;
    certSha256?: string | null;
  } | null;
}

/**
 * Collects ALL provider keys, search/inference secrets, MCP secrets, and custom endpoints/identifiers
 * from config for redaction in support bundles and AI incident reports (F05b).
 */
export function collectConfigRedactionLists(
  config: ConfigRedactionSource,
  options: { stationUsername?: string | null } = {},
): { credentials: string[]; mcpCredentials: string[]; identifiers: string[] } {
  const mcpServers = config.mcp?.servers ?? [];
  const mcpRedaction = collectMcpRedactionLists(mcpServers);

  const nonEmpty = (values: readonly (string | null | undefined)[]): string[] =>
    values
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => entry.trim());

  // What a user connected a plugin to: its settings may hold tokens and passwords (secrets)
  // and service URLs (identifiers); any of them is scrubbed wherever it appears as text.
  const pluginConnections = Object.values(config.wave2?.pluginConnections ?? {});
  const pluginSettingStrings = (key: (name: string) => boolean): string[] =>
    pluginConnections.flatMap((c) =>
      Object.entries(c?.settings ?? {}).flatMap(([name, value]) =>
        !key(name)
          ? []
          : typeof value === "string"
            ? [value]
            : Array.isArray(value)
              ? value.filter((v): v is string => typeof v === "string")
              : [],
      ),
    );
  // Only secret-named settings are strict credentials (scrubbed at any length); other text
  // settings (URLs, hosts, modes, paths) go through the identifier rules, which skip very
  // short values and common words.
  const looksLikeSecretSetting = (name: string): boolean =>
    /(token|secret|password|passwd|pass|pin|api[-_]?key|key|auth|credential|bearer)/i.test(name);

  const lanTtsSources = [
    config.voice?.lanTts,
    config.voice?.expressiveGpuTts,
    config.lanTts,
    config.expressiveGpuTts,
  ].filter((src): src is LanTtsRedactionSource => Boolean(src));

  const credentials = nonEmpty([
    ...pluginSettingStrings(looksLikeSecretSetting),
    config.search?.braveApiKey,
    config.inference?.apiKey,
    config.inference?.managedLlamaServer?.bearerToken,
    config.inference?.managedLlamaServer?.authToken,
    ...(config.inference?.managedLlamaServer?.rpcTunnels ?? []).flatMap((t) => [
      t?.clientKeyPem,
      t?.clientCertPem,
      t?.caCertPem,
      t?.expectedServerCertSha256,
      t?.expectedHostKeyFingerprint,
    ]),
    config.providers?.openai?.apiKey,
    config.providers?.anthropic?.apiKey,
    config.providers?.gemini?.apiKey,
    config.routing?.cascadeTarget?.apiKey,
    config.routing?.cascadeTarget?.tlsCertSha256,
    config.routing?.gameModeLanFailover?.apiKey,
    config.routing?.gameModeLanFailover?.tlsCertSha256,
    config.routing?.gameModeLanFailover?.clientKeyPem,
    config.routing?.gameModeLanFailover?.clientCertPem,
    config.routing?.gameModeLanFailover?.caCertPem,
    ...lanTtsSources.flatMap((src) => [
      src.authToken,
      src.bearerToken,
      src.apiKey,
      src.pinnedCertSha256,
      src.caCertPem,
    ]),
    config.listeners?.localApi?.bearerToken,
    ...(config.listeners?.localApi?.tokens ?? []).map((t) => t?.token),
    config.listeners?.mcpServer?.bearerToken,
    ...(config.listeners?.mcpServer?.tokens ?? []).map((t) => t?.token),
    config.listeners?.a2a?.bearerToken,
    config.listeners?.a2a?.privateKeyPem,
    config.listeners?.a2a?.keyPem,
    config.listeners?.wyoming?.authToken,
    config.listeners?.wyoming?.psk,
    config.listeners?.wyoming?.bearerToken,
    config.tacticalOfficer?.valveGsi?.authToken,
    config.ideBridge?.token,
    config.ideBridge?.authToken,
    config.ideBridge?.bearerToken,
    config.station?.pairingToken,
    ...(config.mcpDirectory?.secrets ?? []),
    ...(config.mcpDirectory?.pins ?? []),
    ...(config.wasmPlugins?.wsTokens ?? []),
    ...(config.wasmPlugins?.kvSecrets ?? []),
    ...(config.wasmPlugins?.publisherKeys ?? []),
    ...(config.publisherKeys ?? []),
    config.liveConnectors?.email?.password,
    config.liveConnectors?.email?.bearerToken,
    config.liveConnectors?.email?.pinnedCertSha256,
    config.liveConnectors?.caldav?.password,
    config.liveConnectors?.caldav?.bearerToken,
    config.liveConnectors?.caldav?.pinnedCertSha256,
    config.liveConnectors?.github?.token,
    config.liveConnectors?.github?.pinnedCertSha256,
    config.ambientPresence?.homeAssistantToken,
    config.ambientPresence?.certSha256,
  ]);

  const isLoopbackHostname = (host: string): boolean => {
    const h = host.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "0.0.0.0";
  };

  const nonLoopbackHost = (host: string | null | undefined): string | null => {
    if (typeof host !== "string") return null;
    const trimmed = host.trim();
    if (!trimmed || isLoopbackHostname(trimmed)) return null;
    return trimmed;
  };

  const rawIdentifiers = nonEmpty([
    config.search?.searxngUrl,
    config.inference?.baseUrl,
    config.inference?.managedLlamaServer?.baseUrl,
    config.inference?.managedLlamaServer?.modelPath,
    config.inference?.managedLlamaServer?.mmprojPath,
    config.inference?.managedLlamaServer?.binaryPath,
    ...(config.inference?.managedLlamaServer?.rpcTunnels ?? []).flatMap((t) => [
      nonLoopbackHost(t?.remoteHost),
      t?.sshUser,
    ]),
    config.sight?.visionEndpoint,
    config.sight?.llamaServerPath,
    ...lanTtsSources.flatMap((src) => [src.endpointUrl, src.baseUrl, nonLoopbackHost(src.host)]),
    config.providers?.openai?.baseUrl,
    config.providers?.anthropic?.baseUrl,
    config.providers?.gemini?.baseUrl,
    ...Object.values(config.routing?.bindings ?? {}).map((b) => b?.baseUrl),
    config.routing?.cascadeTarget?.baseUrl,
    config.routing?.gameModeLanFailover?.baseUrl,
    config.browser?.userCdpUrl,
    ...(config.customBrain?.models ?? []).map((m) => m?.baseUrl),
    ...(config.agenda?.calendars ?? []).map((c) => c?.source),
    ...mcpServers.map((s) => s?.url),
    ...(config.wave2?.lanPeers ?? []).flatMap((p) => [p?.id, p?.label, p?.endpoint]),
    ...pluginConnections.flatMap((c) => c?.destinations ?? []),
    ...pluginSettingStrings((name) => !looksLikeSecretSetting(name)),
    nonLoopbackHost(config.listeners?.a2a?.host),
    nonLoopbackHost(config.listeners?.wyoming?.host),
    nonLoopbackHost(config.listeners?.sync?.host),
    config.tacticalOfficer?.eliteDangerous?.journalDir,
    config.ideBridge?.endpoint,
    ...(config.ideBridge?.remoteWorkspaceMap ?? []).flatMap((m) => [
      m?.remoteAuthority,
      m?.remoteRoot,
      m?.localRoot,
    ]),
    config.station?.tailscaleHostname,
    config.station?.magicDnsHost,
    config.station?.tailscaleIp,
    ...(config.station?.tailscaleIps ?? []),
    config.cloudProfileCard?.displayName,
    config.cloudProfileCard?.tonePreferences,
    config.cloudProfileCard?.displayPreferences,
    config.cloudProfileCard?.staticBio,
    options.stationUsername,
    ...(config.fleet?.machines ?? []).flatMap((m) => [m?.name, m?.host, m?.user]),
    config.liveConnectors?.email?.sessionUrl,
    nonLoopbackHost(config.liveConnectors?.email?.imapHost),
    config.liveConnectors?.email?.username,
    config.liveConnectors?.caldav?.calendarUrl,
    config.liveConnectors?.caldav?.username,
    config.liveConnectors?.github?.apiBaseUrl &&
    config.liveConnectors.github.apiBaseUrl.trim().toLowerCase() !== "https://api.github.com"
      ? config.liveConnectors.github.apiBaseUrl
      : null,
    config.liveConnectors?.vaultRag?.vaultPath,
    config.ambientPresence?.homeAssistantUrl,
    ...mcpRedaction.identifiers,
  ]);

  // Also include userinfo-stripped URLs, origin+pathname, origin, and non-loopback host/path
  // variants so Pass 1 URL/userinfo/query stripping or embedded secrets cannot leave private
  // hosts or paths exposed.
  const identifiers: string[] = [];
  const seenId = new Set<string>();
  const addId = (val: string): void => {
    if (!val || seenId.has(val)) return;
    seenId.add(val);
    identifiers.push(val);
  };
  for (const item of rawIdentifiers) {
    addId(item);
    if (/^(?:https?|wss?):\/\//i.test(item)) {
      try {
        const parsed = new URL(item);
        if (parsed.password) {
          credentials.push(parsed.password);
          try {
            const decodedPw = decodeURIComponent(parsed.password);
            if (decodedPw && decodedPw !== parsed.password) credentials.push(decodedPw);
          } catch {
            // Keep raw password if percent-decoding fails.
          }
        }
        const stripped = new URL(parsed.toString());
        stripped.username = "";
        stripped.password = "";
        const strippedStr = stripped.toString();
        if (strippedStr && strippedStr !== item) addId(strippedStr);
        const withoutQuery = `${parsed.origin}${parsed.pathname}`;
        if (withoutQuery && withoutQuery !== item) addId(withoutQuery);
        if (parsed.origin && parsed.origin !== item) addId(parsed.origin);
        if (!isLoopbackHostname(parsed.hostname)) {
          if (parsed.pathname && parsed.pathname !== "/") {
            addId(`${parsed.host}${parsed.pathname}`);
          }
          if (parsed.host) addId(parsed.host);
          if (parsed.hostname && !COMMON_IDENTIFIER_DICTIONARY_WORDS.has(parsed.hostname.toLowerCase())) {
            addId(parsed.hostname);
          }
        }
      } catch {
        // Not a parseable URL; keep raw item.
      }
    }
  }

  return {
    credentials,
    mcpCredentials: nonEmpty(mcpRedaction.credentials),
    identifiers,
  };
}

function escapeRegexLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shouldRedactCredentialLiteral(secret: string): boolean {
  if (secret.length < 2) return false;
  if (COMMON_NON_SECRET_LITERALS.has(secret.toLowerCase())) return false;
  return true;
}

function shouldRedactIdentifierLiteral(secret: string): boolean {
  if (secret.length < 2) return false;
  if (COMMON_IDENTIFIER_DICTIONARY_WORDS.has(secret.toLowerCase())) return false;
  return true;
}

/** Scrubs credentials, API keys (`AIza`, `AKIA`/`ASIA`, `sk-`, etc.), and PEM private keys without altering benign paths or recipient addresses. */
export function scrubCredentialTokens(text: string): string {
  return redactAmbientHaSecrets(
    hidePrivateKeyBlocks(withoutSecrets(text))
      .replace(PRIVATE_KEY_TRUNCATED_RE, "[redacted-private-key]")
      .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted-api-key]")
      .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted-aws-key]"),
  );
}

/** A secret's name as the old name rule had it: one of these words at the start of a word. */
const OLD_SECRET_NAME_WORD =
  /\b(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth|ide[_-]?bridge[_-]?token|ide[_-]?token|bridge[_-]?token|wasm[_-]?(?:kv|ws)[_-]?token|ws[_-]?token|kv[_-]?token|publisher[_-]?key|signing[_-]?key|llama[_-]?server[_-]?token|lan[_-]?tts[_-]?token|tts[_-]?(?:auth[_-]?)?token|vts[_-]?auth[_-]?token|pairing[_-]?token|approval[_-]?nonce|pinned[_-]?cert(?:[_-]?sha256)?|tls[_-]?cert[_-]?sha256)/i;
/** The same words anywhere in a quoted JSON name. */
const OLD_SECRET_JSON_NAME_WORD =
  /(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth|ide[_-]?bridge[_-]?token|ide[_-]?token|bridge[_-]?token|wasm[_-]?(?:kv|ws)[_-]?token|ws[_-]?token|kv[_-]?token|publisher[_-]?key|signing[_-]?key|llama[_-]?server[_-]?token|lan[_-]?tts[_-]?token|tts[_-]?(?:auth[_-]?)?token|vts[_-]?auth[_-]?token|pairing[_-]?token|approval[_-]?nonce|pinned[_-]?cert(?:[_-]?sha256)?|tls[_-]?cert[_-]?sha256)/i;

/**
 * Where the values of `name=value` and `name: value` sit, for every name holding one of
 * `OLD_SECRET_NAME_WORD`: the spans `\b(word)[\w-]*\s*[=:]\s*("…"|'…'|\S+)` gives, found in one
 * pass. That pattern, tried at each word inside a long run such as `auth-auth-auth-…`, read
 * the run to its end from each, in time growing with the square of its length; here each
 * name is read once, and a value only after a secret's name.
 */
function oldNamedSecretValueSpans(text: string): { start: number; end: number }[] {
  const nameAndSeparator = /(?<![\w-])([\w-]+)(\s*[=:]\s*)/g;
  const value = /"[^"]*"|'[^']*'|\S+/y;
  const spans: { start: number; end: number }[] = [];
  for (let found = nameAndSeparator.exec(text); found; found = nameAndSeparator.exec(text)) {
    if (!OLD_SECRET_NAME_WORD.test(found[1] ?? "")) continue;
    value.lastIndex = found.index + found[0].length;
    const read = value.exec(text);
    if (!read) continue;
    spans.push({ start: read.index, end: read.index + read[0].length });
    nameAndSeparator.lastIndex = read.index + read[0].length;
  }
  return spans;
}

/**
 * The quoted values of JSON names holding one of `OLD_SECRET_JSON_NAME_WORD` (`"api_key": "…"`):
 * the spans `("[\w-]*(word)[\w-]*"\s*:\s*)("…")` gives, found in one pass. That pattern could
 * place the word anywhere in a long unclosed name, and tried every way.
 */
function oldJsonSecretValueSpans(text: string): { start: number; end: number }[] {
  const nameAndColon = /"([\w-]*)"(\s*:\s*)/g;
  const value = /"(?:[^"\\]|\\.)*"/y;
  const spans: { start: number; end: number }[] = [];
  for (let found = nameAndColon.exec(text); found; found = nameAndColon.exec(text)) {
    if (!OLD_SECRET_JSON_NAME_WORD.test(found[1] ?? "")) continue;
    value.lastIndex = found.index + found[0].length;
    const read = value.exec(text);
    if (!read) continue;
    spans.push({ start: read.index, end: read.index + read[0].length });
    nameAndColon.lastIndex = read.index + read[0].length;
  }
  return spans;
}

/**
 * Linear-time scanner finding JSON values (quoted strings, `{...}` objects, or `[...]` byte arrays)
 * assigned to raw-audio keys (`input_audio`, `audio_base64`, `pcm_base64`, `wav_base64`, etc.).
 */
function rawAudioJsonValueSpans(text: string): { start: number; end: number }[] {
  const nameAndColon = /"([\w-]+)"(\s*:\s*)/g;
  const stringVal = /"(?:[^"\\]|\\.)*"/y;
  const spans: { start: number; end: number }[] = [];
  for (let found = nameAndColon.exec(text); found; found = nameAndColon.exec(text)) {
    if (!RAW_AUDIO_FIELD_KEY_RE.test(found[1] ?? "")) continue;
    const start = found.index + found[0].length;
    if (start >= text.length) break;
    const ch = text.charAt(start);
    if (ch === '"') {
      stringVal.lastIndex = start;
      const read = stringVal.exec(text);
      if (!read) continue;
      spans.push({ start: read.index, end: read.index + read[0].length });
      nameAndColon.lastIndex = read.index + read[0].length;
    } else if (ch === "{" || ch === "[") {
      const closeCh = ch === "{" ? "}" : "]";
      let depth = 0;
      let inStr = false;
      let escaped = false;
      let end = -1;
      for (let i = start; i < text.length; i += 1) {
        const c = text.charAt(i);
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (c === "\\") {
            escaped = true;
          } else if (c === '"') {
            inStr = false;
          }
          continue;
        }
        if (c === '"') {
          inStr = true;
        } else if (c === ch) {
          depth += 1;
        } else if (c === closeCh) {
          depth -= 1;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      if (end > start) {
        spans.push({ start, end });
        nameAndColon.lastIndex = end;
      }
    }
  }
  return spans;
}

/**
 * Where the query of each `http(s)://…?query` sits: the spans
 * `(https?:\/\/[^\s"'?#]+)(\?[^\s"'#]+)` gives, found in one pass. That pattern, tried at every
 * `http` inside one long address (`http://http://http://…`), read it to its end from each.
 * Only the first `http(s)://` of a stretch up to a space, quote, `?` or `#` can start a match:
 * a later one in the same stretch ends where it does.
 */
function urlQuerySpans(text: string): { start: number; end: number }[] {
  const scheme = /(?:https?|wss?):\/\//gi;
  const address = /[^\s"'?#]+/y;
  const query = /\?[^\s"'#]+/y;
  const spans: { start: number; end: number }[] = [];
  for (let found = scheme.exec(text); found; found = scheme.exec(text)) {
    address.lastIndex = found.index + found[0].length;
    const host = address.exec(text);
    if (!host) continue;
    const stretchEnd = host.index + host[0].length;
    query.lastIndex = stretchEnd;
    const asked = query.exec(text);
    if (asked) {
      spans.push({ start: stretchEnd, end: stretchEnd + asked[0].length });
      scheme.lastIndex = stretchEnd + asked[0].length;
    } else {
      scheme.lastIndex = stretchEnd;
    }
  }
  return spans;
}

/**
 * Redacts text in three strictly separated passes by type:
 * 1. **Structural scrubbers FIRST:** API token shapes, private/SSH keys, OS user paths
 *    (`/home/<user>`, `/Users/<user>`, `C:\Users\<user>`), emails, URLs with credentials/queries,
 *    IPv4, and IPv6 addresses — so literal names like `"Home"` or `"kenji"` can NEVER break path
 *    or email scrubbers.
 * 2. **Credentials ALWAYS (any length >= 2, longest-first, case-insensitive):** API keys, tokens,
 *    passwords, PINs (including 4-digit MCP PINs).
 * 3. **Identifiers (longest-first, case-insensitive, whole-token for `< 16`-char alphanumerics):**
 *    hostnames (`nas.tail1234.ts.net`, `homeassistant.tail9f3k.ts.net`, `pve.home.arpa`),
 *    usernames (`admin`, `kenji`), machine names (`nas`, `pve`, `kenjis-nas`), skipping common
 *    English dictionary words (`home`, `will`, `may`) that are already covered structurally.
 */
export function redactSupportText(
  text: string,
  identifierSecrets: readonly string[] = [],
  credentialSecrets: readonly string[] = [],
  strictCredentialSecrets: readonly string[] = [],
): { text: string; count: number } {
  let out = text;
  let count = 0;

  const replaceCount = (pattern: RegExp, replacement: string | ((m: string, ...args: string[]) => string)): void => {
    const next =
      typeof replacement === "string"
        ? out.replace(pattern, replacement)
        : out.replace(pattern, replacement);
    if (next !== out) {
      count += 1;
      out = next;
    }
  };

  // --- Helper for longest-first literal redaction ---
  const dedupeLongestFirst = (
    rawList: readonly string[],
    predicate: (s: string) => boolean,
  ): string[] => {
    const seenExact = new Set<string>();
    const ordered: string[] = [];
    for (const raw of rawList) {
      const secret = raw.trim();
      if (!predicate(secret)) continue;
      if (seenExact.has(secret)) continue;
      seenExact.add(secret);
      ordered.push(secret);
    }
    ordered.sort((a, b) => {
      if (b.length !== a.length) return b.length - a.length;
      const aPlain = /^[A-Za-z0-9_.-]+$/.test(a) ? 0 : 1;
      const bPlain = /^[A-Za-z0-9_.-]+$/.test(b) ? 0 : 1;
      return aPlain - bPlain;
    });
    return ordered;
  };

  // Build combined longest-first literal list across strict credentials, non-exempt MCP credentials,
  // and non-dictionary identifiers.
  const combinedRaw = [
    ...strictCredentialSecrets.map((s) => s.trim()).filter((s) => s.length >= 2),
    ...credentialSecrets.map((s) => s.trim()).filter(shouldRedactCredentialLiteral),
    ...identifierSecrets.map((s) => s.trim()).filter(shouldRedactIdentifierLiteral),
  ];
  const seenLowerCombined = new Set<string>();
  const combinedOrdered = dedupeLongestFirst(combinedRaw, (s) => s.length >= 2).filter((secret) => {
    const lower = secret.toLowerCase();
    if (seenLowerCombined.has(lower)) return false;
    seenLowerCombined.add(lower);
    return true;
  });

  // Collect all redaction spans across `withoutSecrets`, Pass 1 structural scrubbers, and
  // configured non-dictionary literals on the original text, then resolve/merge overlaps
  // longest-first so:
  // 1. Short or special-char configured literals (e.g. `secret@ab`, `user@192`, `user@priv`)
  //    NEVER fracture longer structural matches (`user@192.168.1.50`, `user@priv.example.com`)
  //    or overlapping hostnames (`ab_server12`, `priv-host.internal`).
  // 2. Full configured URLs/keys (`https://secret-proxy.internal/token=abc123/v1`, `a+b*c?12`)
  //    NEVER get fractured by `withoutSecrets` or Pass 1 URL query/userinfo rules.
  interface RedactionSpan {
    start: number;
    end: number;
    replacement: string;
    priority: number; // 3 = withoutSecrets, 2 = Pass 1 structural, 1 = configured literal
  }

  const spans: RedactionSpan[] = [];

  const collectRegexSpans = (
    pattern: RegExp,
    priority: number,
    build: (m: RegExpExecArray) => { start: number; end: number; replacement: string } | null,
  ): void => {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(out)) !== null) {
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      const span = build(match);
      if (span && span.end > span.start) {
        spans.push({ ...span, priority });
      }
    }
  };

  const collectFullSpans = (pattern: RegExp, replacement: string, priority: number): void => {
    collectRegexSpans(pattern, priority, (m) => ({
      start: m.index,
      end: m.index + m[0].length,
      replacement,
    }));
  };

  const collectGroup2Spans = (pattern: RegExp, replacement: string, priority: number): void => {
    collectRegexSpans(pattern, priority, (m) => {
      const g1 = m[1] ?? "";
      const g2 = m[2] ?? "";
      if (!g2) return null;
      const start = m.index + g1.length;
      return { start, end: start + g2.length, replacement };
    });
  };

  // Home directory collapse
  const currentHome = homedir();
  if (currentHome && currentHome.length > 1) {
    let searchFrom = 0;
    while (searchFrom < out.length) {
      const idx = out.indexOf(currentHome, searchFrom);
      if (idx === -1) break;
      spans.push({
        start: idx,
        end: idx + currentHome.length,
        replacement: "~",
        priority: 2,
      });
      searchFrom = idx + currentHome.length;
    }
  }

  // `withoutSecrets` rules (priority 3)
  collectGroup2Spans(/\b((?:Bearer|Basic|token)\s+)([A-Za-z0-9._~+/=-]{12,})/gi, "[hidden]", 3);
  for (const span of oldNamedSecretValueSpans(out)) {
    spans.push({ ...span, replacement: "[hidden]", priority: 3 });
  }
  for (const span of oldJsonSecretValueSpans(out)) {
    spans.push({ ...span, replacement: '"[hidden]"', priority: 3 });
  }
  // VO-8a raw audio payload scrubbers (priority 3) — strip data:audio URIs, input_audio JSON/kv,
  // base64 WAV/OggOpus/FLAC headers, and raw binary RIFF/WAVE or OggS/OpusHead payloads.
  for (const span of rawAudioJsonValueSpans(out)) {
    spans.push({ ...span, replacement: '"[redacted-audio]"', priority: 3 });
  }
  collectFullSpans(DATA_AUDIO_URI_RE, "[redacted-audio]", 3);
  collectGroup2Spans(
    /\b((?:input[_-]?audio|raw[_-]?audio|audio[_-]?(?:base64|bytes|blob|data|buffer|pcm16base64)|(?:pcm|wav|opus)[_-]?(?:bytes|base64)|reference_pcm_s16le_base64|voice[_-]?reference[_-]?wav)\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
    "[redacted-audio]",
    3,
  );
  collectFullSpans(BASE64_AUDIO_HEADER_RE, "[redacted-audio]", 3);
  collectFullSpans(BINARY_WAV_BLOB_RE, "[redacted-audio]", 3);
  collectFullSpans(BINARY_OPUS_BLOB_RE, "[redacted-audio]", 3);
  collectGroup2Spans(/(--?(?:password|passwd|token|secret|api-key|key)[= ])(\S+)/gi, "[hidden]", 3);
  collectGroup2Spans(/(:\/\/[^\s/:@]+:)([^\s/@]+)@/g, "[hidden]", 3);
  collectFullSpans(/\b(?:sk|pk|gh[pousr]|github_pat|xox[abp]|hf)[-_][A-Za-z0-9_-]{16,}\b/g, "[hidden]", 3);
  collectFullSpans(/\bastra_tok_[A-Za-z0-9_-]{16,}\b/g, "[hidden]", 3);
  collectFullSpans(
    /\bastra_(?:wasm|kv|ws|ide|bridge|pub|llama|tts|mcp)(?:_tok)?_[A-Za-z0-9_-]{12,}\b/g,
    "[hidden]",
    3,
  );
  collectFullSpans(/\bed25519_pub_[A-Za-z0-9+/=_-]{16,}\b/g, "[hidden]", 3);
  collectFullSpans(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[hidden]", 3);
  collectFullSpans(/\bAKIA[0-9A-Z]{16}\b/g, "[hidden]", 3);
  // C-7 Ambient Home Assistant tokens, Bearer headers, JWTs, and homeAssistantToken fields (priority 3)
  for (const haPattern of AMBIENT_HA_REDACTION_PATTERNS) {
    const freshRe = new RegExp(haPattern.source, haPattern.flags);
    collectRegexSpans(freshRe, 3, (m) => {
      const prefix = m[1] ?? "";
      const start = m.index + prefix.length;
      const end = m.index + m[0].length;
      if (end <= start) return null;
      const matchedTail = out.slice(start, end);
      const replacement =
        matchedTail.startsWith('"') && matchedTail.endsWith('"')
          ? '"[redacted-ha-secret]"'
          : "[redacted-ha-secret]";
      return { start, end, replacement };
    });
  }
  // Private key blocks, found in one pass (`findPrivateKeyBlocks`), each as a span here (3)
  // and as a structural one below (2). One with no end line runs to the end of the text.
  const keyBlocks = findPrivateKeyBlocks(out);
  for (const block of keyBlocks) {
    if (block.end === null) continue;
    spans.push({
      start: block.start,
      end: block.end,
      replacement: "[redacted-private-key]",
      priority: 3,
    });
  }
  collectFullSpans(PRIVATE_KEY_HEADER_RE, "[redacted-private-key]", 3);
  collectFullSpans(/\b[A-Fa-f0-9]{40,}\b/g, "[hidden]", 3);

  // Pass 1 structural scrubbers (priority 2)
  for (const block of keyBlocks) {
    spans.push({
      start: block.start,
      end: block.end ?? out.length,
      replacement: "[redacted-private-key]",
      priority: 2,
    });
  }
  collectRegexSpans(PRIVATE_KEY_TRUNCATED_RE, 2, (m) => {
    if (PRIVATE_KEY_END_TEST_RE.test(m[0])) return null;
    return {
      start: m.index,
      end: m.index + m[0].length,
      replacement: "[redacted-private-key]",
    };
  });
  collectFullSpans(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted-api-key]", 2);
  collectFullSpans(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted-aws-key]", 2);
  collectFullSpans(/ssh-(?:ed25519|rsa|ecdsa)\s+[A-Za-z0-9+/=]{16,}(?:\s+\S+)?/g, "[redacted-ssh-key]", 2);
  collectGroup2Spans(/(SHA256:)([A-Za-z0-9+/=]{16,})/g, "[redacted]", 2);

  // Windows and POSIX user profile paths
  collectGroup2Spans(/([A-Za-z]:\\Users\\)([^\\\s"':]+)/gi, "[user]", 2);
  collectGroup2Spans(/([A-Za-z]:\/Users\/)([^/\s"':]+)/gi, "[user]", 2);
  collectGroup2Spans(/(?<![A-Za-z0-9_/])(\/home\/)([^/\s"':]+)/g, "[user]", 2);
  collectGroup2Spans(/(?<![A-Za-z0-9_/])(\/Users\/)([^/\s"':]+)/g, "[user]", 2);

  // Emails & user@ipv4. Matched from where a run of the characters before the @ starts, and
  // kept from the first word boundary in it, where `\b[…]+@` started: tried at every word
  // inside a long run with no @ (`a.a.a.…`), that pattern read the run to its end from each.
  const isWordChar = (at: number): boolean => at >= 0 && /\w/.test(out.charAt(at));
  const collectFromFirstBoundary = (pattern: RegExp, replacement: string): void => {
    collectRegexSpans(pattern, 2, (m) => {
      const runEnd = m.index + m[0].indexOf("@");
      for (let at = m.index; at < runEnd; at += 1) {
        if (isWordChar(at - 1) !== isWordChar(at)) {
          return { start: at, end: m.index + m[0].length, replacement };
        }
      }
      return null;
    });
  };
  collectFromFirstBoundary(
    /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/g,
    "[redacted-email]",
  );
  collectFromFirstBoundary(
    /(?<![A-Za-z0-9._-])[A-Za-z0-9._-]+@(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
    "[redacted-ssh-target]",
  );

  // Embedded credentials and query parameters on HTTP(S)/WS(S) URLs and pair-mesh deep links
  collectGroup2Spans(/((?:https?|wss?):\/\/)([^/\s@"'#?]+)@/gi, "[redacted]", 2);
  for (const span of urlQuerySpans(out)) {
    spans.push({ ...span, replacement: "?[redacted-query]", priority: 2 });
  }
  collectGroup2Spans(/(astranavi:\/\/pair-mesh)(\?[^\s"'#]+)/gi, "?[redacted-query]", 2);

  // IPv6 addresses validated with `net.isIPv6()`
  collectRegexSpans(
    /(?<![A-Za-z0-9_:.])(?:[0-9a-fA-F:]{2,39}(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){0,3})(?:%[A-Za-z0-9_.-]+)?(?![A-Za-z0-9_:.])/g,
    2,
    (m) => {
      const raw = m[0];
      if (!raw.includes(":")) return null;
      const withoutZone = raw.split("%")[0] ?? raw;
      const lower = withoutZone.toLowerCase();
      if (lower === "::" || lower === "::1") return null;
      if (!isIPv6(withoutZone)) return null;
      return { start: m.index, end: m.index + raw.length, replacement: "[redacted-ip]" };
    },
  );

  // IPv4 addresses (avoid matching leading-v version strings like v1.2.3.4)
  collectFullSpans(
    /(?<![vV.\d])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![.\d])/g,
    "[redacted-ip]",
    2,
  );

  // Tailscale MagicDNS hostnames (`*.ts.net`, R-5) — scrubbed structurally even if unconfigured.
  collectFullSpans(
    /(?<![A-Za-z0-9._-])(?:[A-Za-z0-9-]+\.)+ts\.net\b/gi,
    "[redacted]",
    2,
  );

  // Configured non-dictionary literals (priority 1)
  for (const secret of combinedOrdered) {
    const pattern =
      secret.length < 16 && /^[A-Za-z0-9_]+$/.test(secret)
        ? new RegExp(`(?<![A-Za-z0-9_])${escapeRegexLiteral(secret)}(?![A-Za-z0-9_])`, "gi")
        : new RegExp(escapeRegexLiteral(secret), "gi");
    collectFullSpans(pattern, "[redacted]", 1);
  }

  // Sort spans by start ascending, then longest length descending, then priority descending.
  spans.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    const lenDiff = (b.end - b.start) - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return b.priority - a.priority;
  });

  // Merge overlapping spans: containment keeps the larger/higher-priority span; partial
  // overlap merges into a single unified `[redacted]` span so nothing fractures or leaks.
  const mergedSpans: RedactionSpan[] = [];
  for (const span of spans) {
    const prev = mergedSpans.at(-1);
    if (!prev || span.start >= prev.end) {
      mergedSpans.push({ ...span });
      continue;
    }
    if (span.end <= prev.end) {
      continue;
    }
    prev.end = span.end;
    if (prev.replacement !== span.replacement) {
      prev.replacement = "[redacted]";
    }
  }

  if (mergedSpans.length > 0) {
    const parts: string[] = [];
    let cursor = 0;
    for (const span of mergedSpans) {
      if (span.start > cursor) {
        parts.push(out.slice(cursor, span.start));
      }
      parts.push(span.replacement);
      cursor = span.end;
    }
    if (cursor < out.length) {
      parts.push(out.slice(cursor));
    }
    const next = parts.join("");
    if (next !== out) {
      count += mergedSpans.length;
      out = next;
    }
  }

  // --- Pass 3b: Dictionary-word identifiers (`home`, `Mark`, `Will`, etc.) ---
  // Redact exact-case matches when configured with uppercase (e.g. `Mark`, `Home`, `Will`)
  // AND redact ANY case in identifier contexts (after host/machine/server/ssh/user, around `@`,
  // before `:port`, and inside hostnames/URLs) while leaving ordinary prose untouched.
  const dictIdentifiers = dedupeLongestFirst(
    identifierSecrets,
    (s) => s.length >= 2 && COMMON_IDENTIFIER_DICTIONARY_WORDS.has(s.toLowerCase()),
  );
  for (const secret of dictIdentifiers) {
    const esc = escapeRegexLiteral(secret);
    // 1. Any case in explicit identifier contexts:
    replaceCount(
      new RegExp(
        `(\\b(?:host|hostname|machine|server|node|ssh|user|username|login|box|vm|target|remote|cluster)\\s+)${esc}(?![A-Za-z0-9_])`,
        "gi",
      ),
      "$1[redacted]",
    );
    replaceCount(new RegExp(`(?<![A-Za-z0-9_.])${esc}(?=@)`, "gi"), "[redacted]");
    replaceCount(new RegExp(`(?<=@)${esc}(?![A-Za-z0-9_-])`, "gi"), "[redacted]");
    replaceCount(new RegExp(`(?<![A-Za-z0-9_.])${esc}(?=:\\d{1,5}\\b)`, "gi"), "[redacted]");
    replaceCount(new RegExp(`(?<=:\\/\\/)${esc}(?=[/:?#\\s]|$)`, "gi"), "[redacted]");
    replaceCount(new RegExp(`(?<![A-Za-z0-9_-])${esc}(?=\\.[A-Za-z0-9-]+\\b)`, "gi"), "[redacted]");
    replaceCount(new RegExp(`(?<=[A-Za-z0-9-]\\.)${esc}(?![A-Za-z0-9_-])`, "gi"), "[redacted]");
    // 2. Exact-case match when the configured value carries capitalization (e.g. "Mark", "Home"):
    if (secret !== secret.toLowerCase()) {
      replaceCount(new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, "g"), "[redacted]");
    }
  }

  return { text: out, count };
}

export function buildRedactedSupportBundle(input: SupportBundleInput): RedactedSupportBundle {
  let redactionsApplied = 0;
  const strictCredentials = input.credentialLiterals ?? [];
  const mcpCredentials = input.mcpEnvLiterals ?? [];
  const identifiers = input.extraSecretLiterals ?? [];
  const scrub = (value: string): string => {
    const res = redactSupportText(value, identifiers, mcpCredentials, strictCredentials);
    redactionsApplied += res.count;
    return res.text;
  };

  const scrubBootstrap = (
    status: BootstrapStatusView | null | undefined,
  ): BootstrapStatusView | null => {
    if (!status) return null;
    return {
      voice: { ready: status.voice.ready, detail: scrub(status.voice.detail) },
      ocr: { ready: status.ocr.ready, detail: scrub(status.ocr.detail) },
      launcher: { ready: status.launcher.ready, detail: scrub(status.launcher.detail) },
      browserBridge: {
        ready: status.browserBridge.ready,
        detail: scrub(status.browserBridge.detail),
      },
    };
  };

  const hardware = input.hardware
    ? {
        ...input.hardware,
        gpuName: input.hardware.gpuName ? scrub(input.hardware.gpuName) : null,
        reason: scrub(input.hardware.reason),
      }
    : null;

  const selfCheck = input.selfCheck
    ? {
        lines: input.selfCheck.lines.map((line) => ({
          system: scrub(line.system),
          ok: line.ok,
          detail: scrub(line.detail),
        })),
        // Intentionally drop absolute `path` strings from storage items to avoid leaking host paths.
        storage: input.selfCheck.storage.map((item) => ({
          label: scrub(item.label),
          bytes: item.bytes,
          ...(item.inUse !== undefined ? { inUse: item.inUse } : {}),
          ...(item.spare !== undefined ? { spare: item.spare } : {}),
        })),
        freeBytes: input.selfCheck.freeBytes,
      }
    : null;

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    privacyNotice:
      "Redacted local diagnostics bundle. Excludes conversation history, long-term memory, SSH hostnames/IPs, API keys, and user home directories.",
    app: {
      version: input.appVersion,
      edition: input.edition,
      platform: input.platform,
      arch: input.arch,
      nodeVersion: input.nodeVersion,
      electronVersion: input.electronVersion ?? null,
    },
    desktopSession: {
      notice: input.desktopSessionNotice ? scrub(input.desktopSessionNotice) : null,
    },
    hardware,
    bootstrapStatus: scrubBootstrap(input.bootstrapStatus),
    selfCheck,
    settingsSummary: input.settingsSummary
      ? {
          ...input.settingsSummary,
          brain: scrub(
            /^[A-Za-z]:[\\/]|^\/|^\\\\|\\|\.gguf$/i.test(input.settingsSummary.brain)
              ? (input.settingsSummary.brain.split(/[\\/]+/).filter(Boolean).pop() ?? "custom.gguf")
              : input.settingsSummary.brain,
          ),
        }
      : null,
    recentErrors: (input.recentErrors ?? []).slice(-30).map((err) => scrub(err)),
    ...(input.communityKeys !== undefined
      ? { communityKeys: redactCommunityKeysForSupportBundle(input.communityKeys) }
      : {}),
    ...(input.wasmKvTelemetry !== undefined
      ? { wasmKvTelemetry: redactWasmKvTelemetry(input.wasmKvTelemetry) }
      : {}),
    ...(input.crashpadSummaries !== undefined && input.crashpadSummaries.length > 0
      ? {
          crashpadSummaries: input.crashpadSummaries.slice(-20).map((s) => ({
            dumpId: scrub(s.dumpId),
            crashedModule: scrub(s.crashedModule),
            version: scrub(s.version),
            exceptionCode: scrub(s.exceptionCode),
            topFrames: s.topFrames.slice(0, 16).map((f) => scrub(f)),
            timestampIso: s.timestampIso,
            scrubbed: true as const,
          })),
        }
      : {}),
    redactionsApplied,
  };
}

function findForbiddenField(value: unknown, forbiddenSet: ReadonlySet<string>): string | null {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenField(item, forbiddenSet);
      if (hit) return hit;
    }
    return null;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (forbiddenSet.has(key)) return key;
    const hit = findForbiddenField(obj[key], forbiddenSet);
    if (hit) return hit;
  }
  return null;
}

/** Verifies serialized bundle JSON contains no forbidden private fields or raw secret patterns. */
export function assertSupportBundleSafe(jsonText: string): void {
  const parsed = JSON.parse(jsonText) as Record<string, unknown>;
  const forbiddenSet = new Set<string>(FORBIDDEN_BUNDLE_FIELDS);
  const hit = findForbiddenField(parsed, forbiddenSet);
  if (hit) {
    throw new Error(`Unsafe support bundle: forbidden field "${hit}" present.`);
  }
  if (PRIVATE_KEY_HEADER_TEST_RE.test(jsonText)) {
    throw new Error("Unsafe support bundle: private key material detected.");
  }
  if (
    /\b(?:sk|pk|gh[pousr]|github_pat|xox[abp]|hf)[-_][A-Za-z0-9_-]{16,}\b/.test(jsonText) ||
    /\bastra_tok_[A-Za-z0-9_-]{16,}\b/.test(jsonText) ||
    /\bastra_(?:wasm|kv|ws|ide|bridge|pub|llama|tts|mcp)(?:_tok)?_[A-Za-z0-9_-]{12,}\b/.test(
      jsonText,
    ) ||
    /\bed25519_pub_[A-Za-z0-9+/=_-]{16,}\b/.test(jsonText) ||
    /\bAIza[0-9A-Za-z_-]{20,}\b/.test(jsonText) ||
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/.test(jsonText)
  ) {
    throw new Error("Unsafe support bundle: unredacted API token detected.");
  }
  if (/(?<![A-Za-z0-9._-])(?:[A-Za-z0-9-]+\.)+ts\.net\b/i.test(jsonText)) {
    throw new Error("Unsafe support bundle: unredacted Tailscale hostname detected.");
  }
  if (
    /(?<![vV.\d])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![.\d])/.test(
      jsonText,
    )
  ) {
    throw new Error("Unsafe support bundle: unredacted Tailscale CGNAT IP detected.");
  }
  if (/astranavi:\/\/pair-mesh\?(?!\[redacted-query\])/i.test(jsonText)) {
    throw new Error("Unsafe support bundle: unredacted mesh pairing deep link detected.");
  }
  if (/data:audio\/[a-z0-9.+-]+/i.test(jsonText)) {
    throw new Error("Unsafe support bundle: raw data:audio payload detected.");
  }
  if (/(?<![A-Za-z0-9+/])(?:UklGR|T2dnUw|ZkxhQw)[A-Za-z0-9+/=_-]{16,}/.test(jsonText)) {
    throw new Error("Unsafe support bundle: raw base64 WAV/Opus/FLAC audio payload detected.");
  }
  if (/RIFF[\s\S]{4}WAVE(?:fmt |data)|OggS[\s\S]{2,64}OpusHead/.test(jsonText)) {
    throw new Error("Unsafe support bundle: raw binary WAV/Opus audio blob detected.");
  }
}

export function formatSupportBundleJson(bundle: RedactedSupportBundle): string {
  const json = `${JSON.stringify(bundle, null, 2)}\n`;
  assertSupportBundleSafe(json);
  return json;
}
