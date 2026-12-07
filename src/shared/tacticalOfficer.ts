/**
 * Shared types and defaults for Astra Navi's opt-in Tactical Officer game telemetry bridge
 * (Elite Dangerous, Valve GSI for CS2 & Dota 2, Sim-racing UDP, plus War Thunder, RimWorld,
 * Minecraft, and Factorio callout routing through `Initiative`).
 *
 * Security & privacy invariants:
 * - Strictly opt-in (`enabled: false` by default) — zero files watched and zero sockets
 *   opened on default boot.
 * - Read-only official telemetry files or loopback-only (`127.0.0.1`) HTTP/UDP receivers;
 *   zero game-process memory reads and zero DLL injection.
 * - Valve GSI auth tokens are never serialized into `TacticalOfficerSettingsView` or
 *   `TacticalOfficerStatus` (write-only; only `hasAuthToken: boolean` is exposed).
 */

export const TACTICAL_GAMES = [
  "war-thunder",
  "rimworld",
  "minecraft",
  "factorio",
  "elite-dangerous",
  "cs2",
  "dota2",
  "sim-racing",
] as const;

export type TacticalGameId = (typeof TACTICAL_GAMES)[number];

export const TACTICAL_CALLOUT_PRIORITIES = ["critical", "high", "normal", "low"] as const;
export type TacticalCalloutPriority = (typeof TACTICAL_CALLOUT_PRIORITIES)[number];

export const TACTICAL_SIM_RACING_FORMATS = ["auto", "forza", "f1", "json"] as const;
export type TacticalSimRacingFormat = (typeof TACTICAL_SIM_RACING_FORMATS)[number];

export type TacticalOfficerState = "off" | "paused" | "watching" | "in-combat" | "lull" | "error";

export type TacticalPauseReason = "hands-off" | "do-not-disturb" | null;

export interface TacticalOfficerConfig {
  enabled: boolean;
  eliteDangerous: {
    enabled: boolean;
    /** Optional explicit Elite Dangerous journal folder override (empty = auto-discover). */
    journalDir: string;
    pollMs: number;
  };
  valveGsi: {
    enabled: boolean;
    /** Strictly bound to 127.0.0.1 only (never 0.0.0.0 or LAN). */
    port: number;
    /** Mandatory shared secret (>= 16 chars) verified in constant time; sealed in config.enc. */
    authToken: string;
  };
  simRacing: {
    enabled: boolean;
    /** Strictly bound to 127.0.0.1 only (never 0.0.0.0 or LAN). */
    port: number;
    format: TacticalSimRacingFormat;
  };
  /** Shortest pause (seconds) between consecutive tactical callouts during lulls. */
  calloutCooldownSeconds: number;
  /** Maximum non-critical tactical callouts delivered in any rolling 5-minute window. */
  maxCalloutsPerFiveMinutes: number;
}

/** Renderer-safe view of Tactical Officer configuration (never includes `authToken`). */
export interface TacticalOfficerSettingsView {
  enabled: boolean;
  eliteDangerous: {
    enabled: boolean;
    journalDir: string;
    pollMs: number;
  };
  valveGsi: {
    enabled: boolean;
    port: number;
    hasAuthToken: boolean;
  };
  simRacing: {
    enabled: boolean;
    port: number;
    format: TacticalSimRacingFormat;
  };
  calloutCooldownSeconds: number;
  maxCalloutsPerFiveMinutes: number;
}

export interface TacticalOfficerSettingsPatch {
  enabled?: boolean;
  eliteDangerous?: Partial<{
    enabled: boolean;
    journalDir: string;
    pollMs: number;
  }>;
  valveGsi?: Partial<{
    enabled: boolean;
    port: number;
  }>;
  simRacing?: Partial<{
    enabled: boolean;
    port: number;
    format: TacticalSimRacingFormat;
  }>;
  calloutCooldownSeconds?: number;
  maxCalloutsPerFiveMinutes?: number;
}

export interface TacticalCalloutView {
  id: string;
  game: TacticalGameId;
  category: string;
  priority: TacticalCalloutPriority;
  plain: string;
  at: string;
  action:
    | "delivered"
    | "queued-combat"
    | "queued-cooldown"
    | "released-lull"
    | "suppressed-hands-off"
    | "suppressed-dnd"
    | "dropped-duplicate"
    | "dropped-expired"
    | "dropped-budget";
  reason: string;
}

export interface TacticalOfficerStatus {
  enabled: boolean;
  state: TacticalOfficerState;
  pauseReason: TacticalPauseReason;
  activeGame: TacticalGameId | null;
  combat: {
    inCombat: boolean;
    game: TacticalGameId | null;
    reason: string;
    since: string | null;
  };
  queuedCallouts: number;
  suppressedMidFightCount: number;
  deliveredCalloutsCount: number;
  expiredCalloutsCount: number;
  lastCallout: TacticalCalloutView | null;
  recentCallouts: TacticalCalloutView[];
  sources: {
    eliteDangerous: {
      active: boolean;
      dir: string | null;
      journalFile: string | null;
      statusRead: boolean;
      system: string | null;
      ship: string | null;
      error: string | null;
    };
    valveGsi: {
      listening: boolean;
      host: "127.0.0.1";
      port: number | null;
      hasToken: boolean;
      lastGame: "cs2" | "dota2" | null;
      packetsAccepted: number;
      packetsRejected: number;
      error: string | null;
    };
    simRacing: {
      listening: boolean;
      host: "127.0.0.1";
      port: number | null;
      format: TacticalSimRacingFormat;
      detectedFormat: string | null;
      packetsAccepted: number;
      packetsRejected: number;
      error: string | null;
    };
  };
  detail: string;
}

export interface TacticalGsiConfigResult {
  ok: true;
  game: "cs2" | "dota2";
  filename: string;
  suggestedRelativePath: string;
  port: number;
  content: string;
  hasRealToken: boolean;
}

export const DEFAULT_TACTICAL_GSI_PORT = 47826;
export const DEFAULT_TACTICAL_SIM_RACING_PORT = 47827;
export const MIN_TACTICAL_GSI_TOKEN_LENGTH = 16;

export const DEFAULT_TACTICAL_OFFICER_OFF_DETAIL =
  "Off (anti-cheat safe read-only telemetry; zero sockets or file watchers active).";

export const DEFAULT_TACTICAL_OFFICER_CONFIG: Readonly<TacticalOfficerConfig> = Object.freeze({
  enabled: false,
  eliteDangerous: Object.freeze({
    enabled: true,
    journalDir: "",
    pollMs: 1000,
  }),
  valveGsi: Object.freeze({
    enabled: false,
    port: DEFAULT_TACTICAL_GSI_PORT,
    authToken: "",
  }),
  simRacing: Object.freeze({
    enabled: false,
    port: DEFAULT_TACTICAL_SIM_RACING_PORT,
    format: "auto" as TacticalSimRacingFormat,
  }),
  calloutCooldownSeconds: 15,
  maxCalloutsPerFiveMinutes: 8,
});

export function toTacticalOfficerSettingsView(
  cfg: TacticalOfficerConfig,
): TacticalOfficerSettingsView {
  return {
    enabled: cfg.enabled,
    eliteDangerous: {
      enabled: cfg.eliteDangerous.enabled,
      journalDir: cfg.eliteDangerous.journalDir,
      pollMs: cfg.eliteDangerous.pollMs,
    },
    valveGsi: {
      enabled: cfg.valveGsi.enabled,
      port: cfg.valveGsi.port,
      hasAuthToken: cfg.valveGsi.authToken.trim().length >= MIN_TACTICAL_GSI_TOKEN_LENGTH,
    },
    simRacing: {
      enabled: cfg.simRacing.enabled,
      port: cfg.simRacing.port,
      format: cfg.simRacing.format,
    },
    calloutCooldownSeconds: cfg.calloutCooldownSeconds,
    maxCalloutsPerFiveMinutes: cfg.maxCalloutsPerFiveMinutes,
  };
}

export function createOffTacticalOfficerStatus(
  cfg: TacticalOfficerConfig = DEFAULT_TACTICAL_OFFICER_CONFIG,
): TacticalOfficerStatus {
  return {
    enabled: false,
    state: "off",
    pauseReason: null,
    activeGame: null,
    combat: {
      inCombat: false,
      game: null,
      reason: "idle",
      since: null,
    },
    queuedCallouts: 0,
    suppressedMidFightCount: 0,
    deliveredCalloutsCount: 0,
    expiredCalloutsCount: 0,
    lastCallout: null,
    recentCallouts: [],
    sources: {
      eliteDangerous: {
        active: false,
        dir: null,
        journalFile: null,
        statusRead: false,
        system: null,
        ship: null,
        error: null,
      },
      valveGsi: {
        listening: false,
        host: "127.0.0.1",
        port: null,
        hasToken: cfg.valveGsi.authToken.trim().length >= MIN_TACTICAL_GSI_TOKEN_LENGTH,
        lastGame: null,
        packetsAccepted: 0,
        packetsRejected: 0,
        error: null,
      },
      simRacing: {
        listening: false,
        host: "127.0.0.1",
        port: null,
        format: cfg.simRacing.format,
        detectedFormat: null,
        packetsAccepted: 0,
        packetsRejected: 0,
        error: null,
      },
    },
    detail: DEFAULT_TACTICAL_OFFICER_OFF_DETAIL,
  };
}
