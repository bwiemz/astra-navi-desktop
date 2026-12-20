import { z } from "zod";
import { withoutSecrets } from "./secrets.ts";

/**
 * Explicit User Privacy Choices & Lifecycle Transition Persistence.
 *
 * Separates **explicit user privacy choices** (which MUST persist across vault lock/unlock,
 * Game Mode enter/exit, Hands-Off on/off, self-tests, config reloads, and daemon restarts)
 * from **transient system suspensions** (vault lock, Hands-Off, Game Mode, self-test).
 *
 * Key invariant: releasing a transient suspension (e.g., exiting Game Mode, unlocking the vault,
 * or turning Hands-Off back off) can NEVER clear or override an explicit user privacy choice
 * (`owner_paused`, `stopped`, app-restricted `coWorkingScope`, `buildWatchOwnerPaused`,
 * `sessionLocalOnlyLocked`, `reachyPrivacyShutter`, `ambientPresencePaused`).
 */

const visualRectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
  units: z.enum(["normalized", "pixels"]).optional(),
});

export const persistedCoWorkingScopeSchema = z.object({
  apps: z.array(z.string().max(120)).max(32).optional(),
  titleIncludes: z.array(z.string().max(120)).max(32).optional(),
  ownApps: z.array(z.string().max(120)).max(32).optional(),
  permittedRegion: visualRectSchema.optional(),
  excludeRects: z.array(visualRectSchema).max(64).optional(),
});

export type PersistedCoWorkingScope = z.infer<typeof persistedCoWorkingScopeSchema>;

export const privacyChoicesSchema = z.object({
  /** Explicit user delta-vision posture: strictly default `"stopped"` on cold boot. */
  deltaVisionUserState: z.enum(["stopped", "owner_paused", "watching"]).default("stopped"),
  /** Reason string recorded when the user explicitly paused delta-vision. */
  deltaVisionPauseReason: z.string().max(120).nullable().default(null),
  /** True when the user explicitly stopped co-working screen observation. */
  coWorkingStopped: z.boolean().default(false),
  /** Last explicit app/region restriction configured by the user for co-working observation. */
  coWorkingScope: persistedCoWorkingScopeSchema.nullable().default(null),
  /** True when the user explicitly paused background build watching (preserved across hands-off toggles). */
  buildWatchOwnerPaused: z.boolean().default(false),
  /** True when the user explicitly locked inference to stay local-only on this machine. */
  sessionLocalOnlyLocked: z.boolean().default(false),
  /** True when the user explicitly closed the Reachy Mini privacy shutter. */
  reachyPrivacyShutter: z.boolean().default(false),
  /** True when the user explicitly paused ambient presence / ANCS continuity. */
  ambientPresencePaused: z.boolean().default(false),
  /** ISO-8601 timestamp of the last explicit owner privacy update. */
  updatedAt: z.string().max(64).nullable().default(null),
});

export type PersistedPrivacyChoices = z.infer<typeof privacyChoicesSchema>;

export type TransientPrivacySuspension =
  | "vault_lock"
  | "hands_off"
  | "game_mode"
  | "selftest";

export const DEFAULT_PRIVACY_CHOICES: PersistedPrivacyChoices = Object.freeze({
  deltaVisionUserState: "stopped",
  deltaVisionPauseReason: null,
  coWorkingStopped: false,
  coWorkingScope: null,
  buildWatchOwnerPaused: false,
  sessionLocalOnlyLocked: false,
  reachyPrivacyShutter: false,
  ambientPresencePaused: false,
  updatedAt: null,
});

const SYSTEM_PAUSE_REASON_PATTERNS = new Set([
  "vault-locked",
  "vault_locked",
  "vault_lock",
  "hands-off",
  "hands_off",
  "game_mode",
  "game-mode",
  "game_mode_active",
  "selftest",
  "selftest_pause",
  "watching_gated",
  "daemon-stop",
  "daemon_stop",
  "screen-lock",
  "screen_lock",
]);

/**
 * Classifies whether a pause reason originated from a transient system lifecycle gate
 * (`vault_lock`, `hands_off`, `game_mode`, `selftest`) rather than an explicit user choice.
 */
export function classifyTransientSuspensionReason(
  reason: string | undefined,
): TransientPrivacySuspension | null {
  const norm = (reason ?? "").trim().toLowerCase();
  if (!norm) return null;
  if (norm === "vault-locked" || norm === "vault_locked" || norm === "vault_lock" || norm === "screen-lock" || norm === "screen_lock") {
    return "vault_lock";
  }
  if (norm === "hands-off" || norm === "hands_off") {
    return "hands_off";
  }
  if (norm === "game_mode" || norm === "game-mode" || norm === "game_mode_active") {
    return "game_mode";
  }
  if (norm === "selftest" || norm === "selftest_pause") {
    return "selftest";
  }
  return null;
}

export function isSystemPauseReason(reason: string | undefined): boolean {
  const norm = (reason ?? "").trim().toLowerCase();
  return SYSTEM_PAUSE_REASON_PATTERNS.has(norm);
}

export interface PrivacyChoicesConfigLike {
  readonly value: {
    readonly privacyChoices?: Partial<PersistedPrivacyChoices>;
  };
  update(patch: { privacyChoices: PersistedPrivacyChoices }): Promise<unknown>;
}

/** Reads normalized persisted user privacy choices with safe cold-boot defaults (0 disk writes). */
export function readPersistedPrivacyChoices(
  config: PrivacyChoicesConfigLike | null | undefined,
): PersistedPrivacyChoices {
  const raw = config?.value?.privacyChoices;
  if (!raw) return { ...DEFAULT_PRIVACY_CHOICES };
  const parsed = privacyChoicesSchema.safeParse(raw);
  if (!parsed.success) return { ...DEFAULT_PRIVACY_CHOICES };
  return parsed.data;
}

/**
 * Atomically merges and persists explicit user privacy choices into `ConfigStore` so they
 * survive vault lock/unlock, Game Mode enter/exit, Hands-Off toggles, and daemon restarts.
 */
export async function persistPrivacyChoicesPatch(
  config: PrivacyChoicesConfigLike | null | undefined,
  patch: Partial<Omit<PersistedPrivacyChoices, "updatedAt">>,
): Promise<PersistedPrivacyChoices> {
  const current = readPersistedPrivacyChoices(config);
  const next: PersistedPrivacyChoices = {
    ...current,
    ...patch,
    deltaVisionPauseReason:
      patch.deltaVisionPauseReason !== undefined
        ? patch.deltaVisionPauseReason === null
          ? null
          : withoutSecrets(patch.deltaVisionPauseReason).trim().slice(0, 120) || "owner_paused"
        : current.deltaVisionPauseReason,
    updatedAt: new Date().toISOString(),
  };
  if (config) {
    await config.update({ privacyChoices: next });
  }
  return next;
}
