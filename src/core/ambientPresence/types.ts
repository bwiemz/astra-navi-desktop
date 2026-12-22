import type { LookupAddress } from "node:dns";
import type { ClientRequest } from "node:http";
import type { LookupFunction, Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import type { HouseholdRole } from "../household.ts";
import type {
  PinnedTailscaleConnectOptions,
  TailscaleLookupAllFn,
} from "../tailscaleMesh.ts";

export type AmbientMacroState = "welcome_home" | "focus" | "gaming" | "away";

export type AmbientSceneMap = Partial<Record<AmbientMacroState, string>>;

export type AmbientAttentionState = "focus" | "idle" | "active";
export type AmbientPhonePresence = "home" | "away";

/** Input payload for deterministic macro-state fusion. */
export interface AmbientMacroInput {
  phonePresence: AmbientPhonePresence;
  gameActive: boolean;
  attentionState: AmbientAttentionState;
  ancsConnected?: boolean;
}

export type HomeAssistantLookupAllFn = TailscaleLookupAllFn;

export type HomeAssistantEndpointValidationResult =
  | {
      ok: true;
      mode: "tailscale";
      protocol: "https:";
      host: string;
      port: number;
      normalizedOrigin: string;
      certSha256: string;
    }
  | {
      ok: true;
      mode: "lan";
      protocol: "http:" | "https:";
      host: string;
      port: number;
      normalizedOrigin: string;
      certSha256: string | null;
    }
  | {
      ok: false;
      code:
        | "invalid-url"
        | "forbidden-url-parts"
        | "disallowed-host"
        | "insecure-tailscale-http"
        | "missing-tailscale-pin"
        | "invalid-cert-pin"
        | "tls-pin-on-http";
      reason: string;
    };

export interface ResolvedLanTarget {
  host: string;
  port: number;
  protocol: "http:" | "https:";
  certSha256: string | null;
  addresses: readonly LookupAddress[];
  pinnedIpKeys: ReadonlySet<string>;
  lookup: LookupFunction;
}

export interface HomeAssistantSceneDispatchResult {
  statusCode: number;
  sceneId: string;
  endpointMode: "tailscale" | "lan";
  remoteAddress: string;
  certSha256?: string;
}

export interface ActiveDispatchTracker {
  registerRequest(req: ClientRequest): () => void;
  registerSocket(socket: Socket): () => void;
}

export type AmbientSignalInput =
  | {
      kind: "mood_turn";
      mood: string;
      actorRole?: HouseholdRole | string;
      role?: HouseholdRole | string;
    }
  | ({
      kind?: "macro";
      actorRole?: HouseholdRole | string;
      role?: HouseholdRole | string;
    } & AmbientMacroInput);

export type AmbientEvaluationReason =
  | "triggered"
  | "mood-strobing-forbidden"
  | "disabled"
  | "hands-off"
  | "locked"
  | "owner-only"
  | "unchanged"
  | "hysteresis-pending"
  | "debounced"
  | "dispatch-in-flight"
  | "scene-not-mapped"
  | "invalid-scene"
  | "invalid-endpoint"
  | "missing-token"
  | "dispatch-failed";

export interface AmbientEvaluationResult {
  triggered: boolean;
  reason: AmbientEvaluationReason;
  targetState?: AmbientMacroState;
  currentState: AmbientMacroState | null;
  sceneId?: string;
  remainingHysteresisMs?: number;
  remainingDebounceMs?: number;
  statusCode?: number;
  endpointMode?: "tailscale" | "lan";
  aborted?: boolean;
  error?: string;
  at: number;
}

export interface AmbientPresenceConfig {
  /** Strictly opt-in; defaults to `false`. */
  enabled?: boolean;
  /** Home Assistant base URL (private LAN/loopback or pinned Tailscale). */
  homeAssistantUrl?: string;
  /** Optional (mandatory for Tailscale) 64-hex DER SHA-256 TLS certificate pin. */
  certSha256?: string | null;
  /** Macro-state to `scene.*` allowlist mapping. */
  scenes?: AmbientSceneMap;
  /** Debounce interval between scene transitions (clamped strictly to `>= 10 min`). */
  debounceMs?: number;
  /** Signal stability hysteresis window before declaring a transition (default `30 s`). */
  hysteresisMs?: number;
  /** HTTP request timeout in milliseconds (default `8000 ms`). */
  requestTimeoutMs?: number;
}

export interface AmbientPresenceEngineOptions extends AmbientPresenceConfig {
  /**
   * Async OS keyring token provider (key: `AMBIENT_HA_SECRET_KEY`).
   * Token is NEVER stored in config objects, NEVER logged, and NEVER written to disk.
   */
  getToken?: () => Promise<string | null>;
  /** Injectable deterministic clock (defaults to `Date.now`). */
  now?: () => number;
  /** Initial fail-closed `handsOff` state (default `false`). */
  handsOff?: boolean;
  /** Initial fail-closed vault/session `locked` state (default `false`). */
  locked?: boolean;
  /** Injectable DNS resolver for deterministic SSRF/rebinding verification. */
  lookupAll?: HomeAssistantLookupAllFn;
  /** Optional custom TLS socket dialer forwarded to `requestPinnedTailscaleHttps` in tests. */
  tailscaleCreateConnection?: (options: PinnedTailscaleConnectOptions) => TLSSocket;
  onTransition?: (result: AmbientEvaluationResult) => void;
}

export interface AmbientPresenceStatus {
  enabled: boolean;
  handsOff: boolean;
  locked: boolean;
  paused: boolean;
  currentState: AmbientMacroState | null;
  pendingTransition: {
    targetState: AmbientMacroState;
    sinceMs: number;
  } | null;
  debounceMs: number;
  hysteresisMs: number;
  lastTriggeredAtMs: number | null;
  lastAncsConnected: boolean | null;
  mappedStates: AmbientMacroState[];
  endpointConfigured: boolean;
  endpointMode: "tailscale" | "lan" | null;
  inFlightDispatches: number;
  secretKey: "ambientPresence.homeAssistantToken";
}
