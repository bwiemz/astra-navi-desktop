import { constants as fsConstants, existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { APPEARANCES, DEFAULT_PAGE_LOOK, TEXT_SIZES } from "../shared/appearance.ts";
import { assertDataDirWritable } from "./dataDirFreeze.ts";
import { writeFileDurably } from "./durableFile.ts";
import { collectConfigSecrets, mergeConfigSecrets } from "./configSecrets.ts";
import { CustomBrainRegistrySchema } from "./customBrainModel.ts";
import { LANGUAGE_CODES } from "./languages.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { privacyChoicesSchema } from "./privacyLifecycle.ts";
import type { VocabularyEntry } from "./vocabulary.ts";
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
import { extractSafeLegacyFirstWordAlias, sanitizeLegacyWakeAliases } from "./wakeName.ts";
import { IFC_ENFORCEMENT_MODES, type IfcEnforcementMode } from "./shadowIfc.ts";
import {
  AgendaConfigSchema,
  AvatarFramingConfigSchema,
  CharacterConfigSchema,
  CompanionConfigSchema,
  DevicesConfigSchema,
  FleetConfigSchema,
  HandsConfigSchema,
  HardwareConfigSchema,
  HearingConfigSchema,
  HelperModelsConfigSchema,
  HotkeysConfigSchema,
  ImportedPersonaConfigSchema,
  InferenceConfigSchema,
  LiveSubtitlesConfigSchema,
  McpConfigSchema,
  NoticesConfigSchema,
  SearchConfigSchema,
  SelfRepairConfigSchema,
  SightConfigSchema,
  SovereignRecoveryConfigSchema,
  TheseTwoConfigSchema,
  Tier10ConfigSchema,
  VoiceConfigSchema,
  Wave2ConfigSchema,
} from "./config/subSchemasCore.ts";
import {
  AmbientPresenceConfigSchema,
  BrowserConfigSchema,
  ComputeAudioConfigSchema,
  ConnectorsConfigSchema,
  ContextPulseConfigSchema,
  DailyRitualsConfigSchema,
  IdeBridgeConfigSchema,
  ListenersConfigSchema,
  LiveConnectorsConfigSchema,
  MagneticChatConfigSchema,
  OfflineConfigSchema,
  ProvidersConfigSchema,
  QuietHoursConfigSchema,
  RealtimeReflexConfigSchema,
  RoutingConfigSchema,
  SafetyConfigSchema,
  SdftConfigSchema,
  StageConfigSchema,
  StrictVerifiedModeConfigSchema,
  TacticalOfficerConfigSchema,
  TruthfulnessConfigSchema,
  VisualEpisodicConfigSchema,
  WindowsAgentPlatformConfigSchema,
} from "./config/subSchemasExtensions.ts";
import {
  checkMcpServers,
  droppedEntries,
  isPlainObject,
  issuePaths,
  issueText,
  sealedBesideMessage,
  SETTINGS_LOCKED_NOTHING_SAVED,
  VOCABULARY_SETTINGS_ONLY,
} from "./config/validation.ts";

export { ExpressiveGpuTtsConfigSchema } from "./config/subSchemasCore.ts";
export { SETTINGS_LOCKED_NOTHING_SAVED, VOCABULARY_SETTINGS_ONLY } from "./config/validation.ts";

export const ConfigSchema = z.object({
  /**
   * Which language model she thinks with: "auto" (picked for this computer), "small",
   * "standard", "large", "xl", or the full path of any GGUF model file.
   */
  brain: z.string().default("auto"),
  /**
   * A brain he asked for (`tier`) while she is set to think with `meanwhile`, kept until it is
   * here or given up, so that he can go on after a restart. She changes over to it only while
   * `brain` is still `meanwhile`: any other choice of his since then stands. See `brainToCome`.
   * `sooner` is false when it was asked for alone, without the small brain first.
   */
  brainOnItsWay: z
    .object({
      tier: z.string().max(300),
      meanwhile: z.string().max(4096),
      sooner: z.boolean().optional(),
    })
    .nullable()
    .default(null),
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
  inference: InferenceConfigSchema,
  voice: VoiceConfigSchema,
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
  sight: SightConfigSchema,
  hands: HandsConfigSchema,
  fleet: FleetConfigSchema,
  hearing: HearingConfigSchema,
  /**
   * Opt-in click-through live subtitles & translation overlay (RAM-only, off by default).
   * Reuses ShipEars speaker loopback audio and local multilingual Whisper Small; optional
   * Calls mode local mic captioning is strictly opt-in and fail-closed.
   */
  liveSubtitles: LiveSubtitlesConfigSchema,
  /**
   * Self-repair: the supervisor repairs one of her own parts when it breaks, and tells the
   * user only after `maxAttempts` tries have failed.
   */
  selfRepair: SelfRepairConfigSchema,
  notices: NoticesConfigSchema,
  agenda: AgendaConfigSchema,
  devices: DevicesConfigSchema,
  /** Non-secret metadata tracking active sovereign recovery shard backups (ZERO secret bytes). */
  sovereignRecovery: SovereignRecoveryConfigSchema,
  /**
   * Optional: a search engine of the user's own. Without either she still looks things up
   * in open sources (Wikipedia and others) and, failing that, in her own browser.
   */
  search: SearchConfigSchema,
  /**
   * Helper models fetched from Hugging Face the first time they are needed. Each stays off
   * until the user says yes, so none is downloaded unasked; one already on disk is used.
   * Turning on the feature that uses a model is not that yes. The keys are the ones in
   * `helperModels.ts`, which says what each model is for and what it weighs.
   */
  helperModels: HelperModelsConfigSchema,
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
  character: CharacterConfigSchema,
  /** Adaptive anti-deskilling & collaboration controls (v9.1 Track 2). */
  companion: CompanionConfigSchema,
  /**
   * A persona read from another agent's SOUL.md during an import, held for the owner to read.
   * Nothing here is ever put into her instructions: the owner adopts any of it only by typing
   * it into the character fields themselves.
   */
  importedPersona: ImportedPersonaConfigSchema,
  /** Desktop presentation mode: transparent always-on-top overlay or solid opaque docked window. */
  windowMode: z.enum(["floating", "solid-docked"]).default("floating"),
  /** Dark, light, or as the computer is set. Dark for everyone who has not chosen. */
  appearance: z.enum(APPEARANCES).default(DEFAULT_PAGE_LOOK.appearance),
  /** Size of the text in the desktop windows, in percent. */
  textSize: z.literal(TEXT_SIZES).default(DEFAULT_PAGE_LOOK.textSize),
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
  avatarFraming: AvatarFramingConfigSchema,
  /** The saved framings are measured from the ring she stands on. Absent: from an older version. */
  avatarFramingFromRing: z.boolean().optional(),
  /** "These two" (8A): marking two things he selected. Nothing here is ever turned on by her. */
  theseTwo: TheseTwoConfigSchema,
  /** Global desktop shortcuts (Electron Accelerator format, empty = unbound). */
  hotkeys: HotkeysConfigSchema,
  /** Hardware VRAM budget tier override & host CPU RAM RSS cap tuning (`ResourceGovernor`). */
  hardware: HardwareConfigSchema,
  /** Enterprise / BYO custom Hugging Face GGUF, local GGUF, and LAN OpenAI-compatible brain registry. */
  customBrain: CustomBrainRegistrySchema.prefault({}),
  /** External MCP servers configured explicitly by the user in Settings (never added by the model). */
  mcp: McpConfigSchema,
  /**
   * Tier 10 experimental capabilities: strictly default-off until opted in. An older config may
   * still hold `semanticBridges`, a switch that changed nothing; it is dropped on load.
   */
  tier10: Tier10ConfigSchema,
  /** One-time migration marker for checking pre-existing `tier10.microSandbox` availability. */
  microSandboxChecked: z.boolean().default(false),
  /** One-time migration marker for a single slot an older version saved on its own. */
  singleSlotChecked: z.boolean().default(false),
  /** Wave 2 (`v1.2`) opt-in management settings: empty & disabled by default for v1.0/v1.1 parity. */
  wave2: Wave2ConfigSchema,
  /** Per-task model bindings, privacy data-routing rules, and speculative cascade preferences. */
  routing: RoutingConfigSchema,
  /** Optional cloud/remote model provider credentials and endpoints (write-only API keys). */
  providers: ProvidersConfigSchema,
  /** Offline reduced mode settings. */
  offline: OfflineConfigSchema,
  /** Optional local & LAN listener servers: ALL Off by default until explicitly enabled in Settings. */
  listeners: ListenersConfigSchema,
  /** Opt-in local memory connectors: ALL Off by default and enabled individually after an explicit scope prompt. */
  connectors: ConnectorsConfigSchema,
  /**
   * Phase v7.1 Track 2: Opt-In Privacy-Safe Visual Episodic Memory (`screenTimeline.ts` v2).
   * Strictly Default OFF (`enabled: false`, `visualThumbnailsEnabled: false`), zero cold-boot writes.
   */
  visualEpisodic: VisualEpisodicConfigSchema,
  /**
   * Opt-in SA-8 Read-Only-First Live Personal Connectors (Draft-Only IMAP/JMAP Email,
   * Read-Only CalDAV Calendar, Pinned Read-Only GitHub Triage, Local Obsidian/Markdown VaultRagIndex).
   * Strictly OFF by default (`enabled: false`), local-only, and credentials sealed write-only.
   */
  liveConnectors: LiveConnectorsConfigSchema,
  /**
   * Opt-in anti-cheat-safe Tactical Officer game telemetry bridges (Elite Dangerous journal +
   * Status.json, loopback-only Valve GSI for CS2/Dota 2, loopback-only Sim-racing UDP, and
   * combat-lull callout gating through `Initiative`). Strictly Off by default.
   */
  tacticalOfficer: TacticalOfficerConfigSchema,
  /**
   * Opt-in Windows Agent Platform integration: Windows On-Device Registry (`odr.exe`) outbound
   * MCP registration, Microsoft built-in Agent Connectors (File Explorer, Windows Settings, etc.)
   * routed through Astra's MCP10/lockfile/Hands-Off gates, and Windows 11 Agent Workspace preview
   * / constrained Job-Object isolated workspace backend options. Strictly Off by default.
   */
  windowsAgentPlatform: WindowsAgentPlatformConfigSchema,
  /** Opt-in passive OS context episodes (`S-2b`): strictly local-only and OFF by default. */
  passiveEpisodes: z.boolean().default(false),
  /** Opt-in auto-lock when paired phone presence transitions to `away` (OFF by default). */
  presenceLockOnAway: z.boolean().default(false),
  /** Optional local quiet hours suppressing proactive nudges (`S-3`). */
  quietHours: QuietHoursConfigSchema,
  /** Opt-in Daily Rituals & headset-only game-lull banter (`S-4`): ALL OFF by default. */
  dailyRituals: DailyRitualsConfigSchema,
  /** Opt-in Cortana-inspired translucent Fresnel hologram visual shader (`A-4`). */
  hologramShader: z.boolean().default(false),
  /** Opt-in music-reactive co-listening avatar sway (`A-5`). */
  musicReactive: z.boolean().default(false),
  /** Opt-in passive event-driven Semantic Context Pulse (`O-4`, strictly OFF by default). */
  contextPulse: ContextPulseConfigSchema,
  /**
   * Opt-in Browser DOM / Background Browser Hands settings (`O-1b`, `O-6`).
   * Interactive browser writes (`click`/`fill`/`navigate`) are strictly OFF by default;
   * `userCdpUrl` empty = off.
   */
  browser: BrowserConfigSchema,
  /**
   * Opt-in macro-transition Ambient Home Assistant presence (`C-7`).
   * Strictly OFF by default (`enabled: false`), owner-only, macro transitions ONLY
   * (`welcome_home` | `focus` | `gaming` | `away`), and token sealed write-only via `configSecrets.ts`.
   */
  ambientPresence: AmbientPresenceConfigSchema,
  /** Opt-in Multi-IDE Bridge remote workspace mappings (`C-8`, Remote-SSH / WSL). Default `[]` (fail-closed). */
  ideBridge: IdeBridgeConfigSchema,
  /** Persisted AIRI-style magnetic chat drawer snap/detach state (`R-4b`). */
  magneticChat: MagneticChatConfigSchema,
  /**
   * Opt-in Strict Verified Mode & Conformal Abstention (`H2.4`):
   * Strictly OFF by default (`enabled: false`) so default inference has 0 extra latency or VRAM overhead.
   */
  strictVerifiedMode: StrictVerifiedModeConfigSchema,
  /**
   * Phase v7.3 Truthfulness, Single-Pass Conformal Calibration, Non-Receipt Anti-Sycophancy &
   * Prefix GBNF Mood-Tag Grammar controls (`CLM-180`).
   */
  truthfulness: TruthfulnessConfigSchema,
  /**
   * Phase v9.0 Track 2 safety oversight settings:
   * White-box quantized linear probes & JumpReLU top-k SAE advisory escalation sensors.
   * Strictly advisory — NEVER unilaterally blocks or censors chat.
   */
  safety: SafetyConfigSchema,
  /**
   * Opt-in Overnight Self-Distillation Fine-Tuning (SDFT) QLoRA adaptation (`H2.2`):
   * Strictly OFF by default (`enabled: false`); runs ONLY when away, on AC power, idle, no game active,
   * GPU cool, and SA-4 taint-clean, with Ed25519 signing and 1-click atomic rollback.
   */
  sdft: SdftConfigSchema,
  /**
   * Embodied 3D stage settings (`H1.4c` / `H2.3b`):
   * - `oculesicsGaze`: 0-VRAM procedural eye/head/blink oculesics with 0 Hz idle settle (default on).
   * - `neuralFaceGesture`: opt-in GPU Audio2Face-3D / StreamingCoSpeechGesture adapters (default off).
   * - `audio2faceEndpoint` / `gestureLsmEndpoint`: optional strictly loopback-only (`127.0.0.1`, `::1`, `localhost`) URLs.
   */
  stage: StageConfigSchema,
  /** Phase v7.5 Real-Time Reflex & Input settings (Wayland dual-tier takeover, HUD overlay, live TunableParams). */
  realtimeReflex: RealtimeReflexConfigSchema,
  /** Persisted Compute & Sentinel quant profile, audio runtime tier, BYO endpoints, and license consents. */
  computeAudio: ComputeAudioConfigSchema,
});

export type Config = z.infer<typeof ConfigSchema>;

/** The better brain he is waiting for, unless he has chosen another one since. */
export function brainToCome({
  brain,
  brainOnItsWay,
}: Pick<Config, "brain" | "brainOnItsWay">): Config["brainOnItsWay"] {
  return brainOnItsWay?.meanwhile === brain ? brainOnItsWay : null;
}

/** The settings of a new install: those of this version, with nothing to migrate. */
function newConfig(): Config {
  const defaults = ConfigSchema.parse({});
  return {
    ...defaults,
    singleSlotChecked: true,
    offline: { ...defaults.offline, autoDetectDefaultOff: true },
    providers: {
      ...defaults.providers,
      anthropic: { ...defaults.providers.anthropic, claude45Migrated: true },
    },
    avatarFramingFromRing: true,
  };
}

/** A new install's settings in memory: `newConfig()`, with nothing left for a later load to migrate. */
function freshConfig(): Config {
  const config = newConfig();
  return { ...config, character: { ...config.character, wakeAliasMigrated: true } };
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
    // ONE-TIME: an older version wrote a single slot whenever the managed server was switched in
    // Settings, which offers no slot count, while an unsaved setup ran two. It goes to two once;
    // the marker is set without a one too, so that a one the owner writes later is kept.
    if (this.current.singleSlotChecked !== true) {
      const { inference } = this.current;
      const managed = inference.managedLlamaServer;
      await this.update({
        singleSlotChecked: true,
        ...(managed?.parallelSlots === 1
          ? { inference: { ...inference, managedLlamaServer: { ...managed, parallelSlots: 2 } } }
          : {}),
      });
    }
    // ONE-TIME: an older version measured a character's size and place from the middle of its
    // stage. Those numbers would put her beside the ring now, so she stands on it once; her light
    // and outline stay, and what is saved later is kept.
    if (this.current.avatarFramingFromRing !== true) {
      await this.update({
        avatarFramingFromRing: true,
        avatarFraming: Object.fromEntries(
          Object.entries(this.current.avatarFraming).map(([model, framing]) => [
            model,
            { ...framing, scale: 1, offsetX: 0, offsetY: 0 },
          ]),
        ),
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
