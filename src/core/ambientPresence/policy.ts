import type { AmbientMacroInput, AmbientMacroState, AmbientSceneMap } from "./types.ts";

/** Hard minimum debounce interval between Home Assistant macro scene transitions (10 minutes). */
export const AMBIENT_MIN_DEBOUNCE_MS = 10 * 60 * 1000;

/** Default signal stability hysteresis window before declaring a macro transition (30 seconds). */
export const AMBIENT_DEFAULT_HYSTERESIS_MS = 30_000;

/** OS keyring / sealed-config secret path constant for `p6-integrator` (`configSecrets.ts`). */
export const AMBIENT_HA_SECRET_KEY = "ambientPresence.homeAssistantToken" as const;

/** Strict allowlist regex for Home Assistant scene entity IDs. */
export const AMBIENT_HA_SCENE_ID_RE = /^scene\.[a-z0-9_]{1,64}$/;

/** Hardcoded Home Assistant service endpoint path — never user-configurable. */
export const AMBIENT_HA_SCENE_TURN_ON_PATH = "/api/services/scene/turn_on" as const;

export const AMBIENT_MACRO_STATES = [
  "welcome_home",
  "focus",
  "gaming",
  "away",
] as const satisfies readonly AmbientMacroState[];

/** Support-bundle forbidden field names for `p6-integrator` (`supportBundle.ts`). */
export const AMBIENT_HA_FORBIDDEN_BUNDLE_FIELDS = [
  "homeAssistantToken",
  "home_assistant_token",
  "ambientPresenceToken",
  "ambientHaToken",
  "homeAssistantUrl",
  "home_assistant_url",
] as const;

const HA_JSON_FIELD_RE =
  /("(?:ambientPresence\.)?(?:homeAssistantToken|home_assistant_token|ambientHaToken)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
const HA_KV_FIELD_RE =
  /\b((?:ambientPresence\.)?(?:homeAssistantToken|home_assistant_token|ambientHaToken)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;)}\]]+)/gi;
const HA_AUTH_BEARER_RE = /\b(Authorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const HA_BEARER_JWT_RE =
  /\b(Bearer\s+)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gi;
const HA_BARE_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

/**
 * Linear-time redaction patterns for Home Assistant long-lived tokens, Bearer headers, and
 * `homeAssistantToken` fields — exported for `p6-integrator` to wire into `supportBundle.ts`.
 */
export const AMBIENT_HA_REDACTION_PATTERNS: readonly RegExp[] = Object.freeze([
  HA_JSON_FIELD_RE,
  HA_KV_FIELD_RE,
  HA_AUTH_BEARER_RE,
  HA_BEARER_JWT_RE,
  HA_BARE_JWT_RE,
]);

const HA_SECRET_REPLACEMENT = "[redacted-ha-secret]";

/**
 * Redacts Home Assistant tokens, Bearer authorization headers, and `homeAssistantToken`
 * assignments from any diagnostic text or error string (pure, stateless, linear-time).
 */
export function redactAmbientHaSecrets(
  text: string,
  extraTokenLiterals: readonly string[] = [],
): string {
  if (!text) return text;
  let out = text;

  // Apply structured capture-preserving redactions using fresh RegExp instances (stateless).
  out = out.replace(new RegExp(HA_JSON_FIELD_RE.source, "gi"), `$1"${HA_SECRET_REPLACEMENT}"`);
  out = out.replace(new RegExp(HA_KV_FIELD_RE.source, "gi"), `$1${HA_SECRET_REPLACEMENT}`);
  out = out.replace(new RegExp(HA_AUTH_BEARER_RE.source, "gi"), `$1${HA_SECRET_REPLACEMENT}`);
  out = out.replace(new RegExp(HA_BEARER_JWT_RE.source, "gi"), `$1${HA_SECRET_REPLACEMENT}`);
  out = out.replace(new RegExp(HA_BARE_JWT_RE.source, "g"), HA_SECRET_REPLACEMENT);

  for (const literal of extraTokenLiterals) {
    const clean = literal.trim();
    if (clean.length >= 4 && out.includes(clean)) {
      out = out.split(clean).join(HA_SECRET_REPLACEMENT);
    }
  }
  return out;
}

/** Clamps a requested debounce interval strictly to `>= AMBIENT_MIN_DEBOUNCE_MS` (10 minutes). */
export function clampAmbientDebounceMs(requestedMs?: number): number {
  if (typeof requestedMs !== "number" || !Number.isFinite(requestedMs)) {
    return AMBIENT_MIN_DEBOUNCE_MS;
  }
  return Math.max(AMBIENT_MIN_DEBOUNCE_MS, Math.trunc(requestedMs));
}

/** Clamps a requested hysteresis stability window to a safe non-negative integer. */
export function clampAmbientHysteresisMs(requestedMs?: number): number {
  if (typeof requestedMs !== "number" || !Number.isFinite(requestedMs)) {
    return AMBIENT_DEFAULT_HYSTERESIS_MS;
  }
  return Math.max(0, Math.min(AMBIENT_MIN_DEBOUNCE_MS, Math.trunc(requestedMs)));
}

/**
 * Strict allowlist validator for Home Assistant scene entity IDs (`/^scene\.[a-z0-9_]{1,64}$/`).
 * Rejects `lock.*`, `alarm_control_panel.*`, `switch.*`, `shell_command.*`, `script.*`,
 * path traversal, uppercase, whitespace, and arbitrary service names.
 */
export function validateAmbientSceneId(
  sceneId: unknown,
): { ok: true; sceneId: string } | { ok: false; reason: string } {
  if (typeof sceneId !== "string" || !AMBIENT_HA_SCENE_ID_RE.test(sceneId)) {
    const preview =
      typeof sceneId === "string"
        ? sceneId.replace(/[\r\n]/g, " ").slice(0, 64)
        : String(typeof sceneId);
    return {
      ok: false,
      reason: `Refused Home Assistant entity "${preview}": only scene.<lowercase_snake_case> IDs matching /^scene\\.[a-z0-9_]{1,64}$/ are allowed.`,
    };
  }
  return { ok: true, sceneId };
}

/** Validates an entire macro-state -> `scene.*` mapping table, failing closed on any bad entry. */
export function validateAmbientSceneMap(
  scenes: AmbientSceneMap,
): { ok: true; scenes: AmbientSceneMap } | { ok: false; reason: string } {
  const validated: AmbientSceneMap = {};
  for (const [stateKey, rawSceneId] of Object.entries(scenes)) {
    if (!AMBIENT_MACRO_STATES.includes(stateKey as AmbientMacroState)) {
      return {
        ok: false,
        reason: `Refused unknown ambient macro state "${stateKey}".`,
      };
    }
    if (rawSceneId === undefined) continue;
    const checked = validateAmbientSceneId(rawSceneId);
    if (!checked.ok) return checked;
    validated[stateKey as AmbientMacroState] = checked.sceneId;
  }
  return { ok: true, scenes: validated };
}

/**
 * Deterministic macro-state fusion with strict precedence:
 * `away` > `gaming` > `focus` > `welcome_home`.
 */
export function deriveAmbientMacroState(input: AmbientMacroInput): AmbientMacroState {
  if (input.phonePresence === "away") return "away";
  if (input.gameActive) return "gaming";
  if (input.attentionState === "focus") return "focus";
  return "welcome_home";
}
