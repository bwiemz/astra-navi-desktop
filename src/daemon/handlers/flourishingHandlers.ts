import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  evaluateFlourishingReply,
  UsageHealthPacingError,
  UsageHealthPacingStore,
  type SessionObservationInput,
  type UsageHealthPacingConfig,
} from "../../core/flourishingGuard.ts";
import type {
  FlourishingAuditReplyResult,
  FlourishingConfigureResult,
  FlourishingRecordSessionResult,
  FlourishingResetHistoryResult,
  FlourishingStatusView,
} from "../../shared/v83FlourishingIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Phase v8.3 Track 2 Daemon RPC Controller (`src/daemon/handlers/flourishingHandlers.ts`).
 *
 * Pure Node daemon layer — strictly ZERO `"electron"` imports!
 * Hosts:
 * - Open-core RCT-backed epistemic-honesty & anti-dependency guard evaluation.
 * - Lazy local-only encrypted usage-health pacing SQLite store (`usage-health-pacing.enc`,
 *   0 plaintext bytes, 0 cold-boot writes, 0 outbound network bytes).
 * - Strict `isScreenLocked()` mutation blocking (`VAULT_LOCKED`) & lock-state redaction.
 */

export interface FlourishingHandlersDeps {
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isScreenLocked: () => boolean;
  readonly nowMs?: () => number;
}

export interface FlourishingController {
  getStore(): UsageHealthPacingStore;
  getStoreIfUnlocked(): UsageHealthPacingStore | null;
  releaseLockedCaches(): void;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function parseConfigPatch(params: Record<string, unknown>): Partial<UsageHealthPacingConfig> {
  const patch: Partial<UsageHealthPacingConfig> = {};
  const boolKeys = [
    "epistemicHonestyEnabled",
    "nocturnalPacingEnabled",
    "socialBridgeNudgesEnabled",
  ] as const;
  for (const k of boolKeys) {
    if (params[k] !== undefined) {
      if (typeof params[k] !== "boolean") {
        throw new UsageHealthPacingError("INVALID_CONFIG", `${k} must be a boolean.`);
      }
      patch[k] = params[k];
    }
  }
  const intKeys = [
    "nocturnalStartHour",
    "nocturnalEndHour",
    "dailyIntensityMinutesThreshold",
    "consecutiveNocturnalStreakThreshold",
    "highDisclosureTurnThreshold",
    "cooldownMinutes",
  ] as const;
  for (const k of intKeys) {
    if (params[k] !== undefined) {
      if (typeof params[k] !== "number" || !Number.isFinite(params[k])) {
        throw new UsageHealthPacingError("INVALID_CONFIG", `${k} must be a finite number.`);
      }
      patch[k] = Math.trunc(params[k]);
    }
  }
  return patch;
}

function parseSessionInput(params: Record<string, unknown>): SessionObservationInput {
  const durationMinutes = params["durationMinutes"];
  const turnCount = params["turnCount"];
  const disclosureScore = params["disclosureScore"];
  if (
    typeof durationMinutes !== "number" ||
    !Number.isFinite(durationMinutes) ||
    durationMinutes < 0 ||
    durationMinutes > 1_440
  ) {
    throw new UsageHealthPacingError(
      "INVALID_CONFIG",
      "durationMinutes must be a finite number in [0, 1440].",
    );
  }
  if (
    typeof turnCount !== "number" ||
    !Number.isFinite(turnCount) ||
    turnCount < 0 ||
    turnCount > 10_000
  ) {
    throw new UsageHealthPacingError(
      "INVALID_CONFIG",
      "turnCount must be a finite number in [0, 10000].",
    );
  }
  if (
    typeof disclosureScore !== "number" ||
    !Number.isFinite(disclosureScore) ||
    disclosureScore < 0 ||
    disclosureScore > 1
  ) {
    throw new UsageHealthPacingError(
      "INVALID_CONFIG",
      "disclosureScore must be a finite number in [0, 1].",
    );
  }
  if (
    params["localHour"] !== undefined &&
    (typeof params["localHour"] !== "number" ||
      !Number.isFinite(params["localHour"]) ||
      params["localHour"] < 0 ||
      params["localHour"] > 23)
  ) {
    throw new UsageHealthPacingError("INVALID_CONFIG", "localHour must be an integer in [0, 23].");
  }
  if (
    params["dayKey"] !== undefined &&
    (typeof params["dayKey"] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(params["dayKey"]))
  ) {
    throw new UsageHealthPacingError("INVALID_CONFIG", "dayKey must match YYYY-MM-DD.");
  }
  return {
    ...(typeof params["timestampMs"] === "number" && Number.isFinite(params["timestampMs"])
      ? { timestampMs: Math.trunc(params["timestampMs"]) }
      : {}),
    ...(typeof params["localHour"] === "number" ? { localHour: Math.trunc(params["localHour"]) } : {}),
    ...(typeof params["dayKey"] === "string" ? { dayKey: params["dayKey"] } : {}),
    durationMinutes,
    turnCount: Math.trunc(turnCount),
    disclosureScore,
  };
}

export function createFlourishingHandlers(deps: FlourishingHandlersDeps): FlourishingController {
  const nowMs = deps.nowMs ?? Date.now;
  let store: UsageHealthPacingStore | null = null;

  const ensureStore = (): UsageHealthPacingStore => {
    const enc = deps.isScreenLocked() ? null : deps.getEncryptedStore();
    if (!store) {
      store = new UsageHealthPacingStore({
        dataDir: deps.dataPath,
        encryptedStore: enc,
        nowMs,
      });
    } else {
      store.setEncryptedStore(enc);
    }
    return store;
  };

  const getStoreIfUnlocked = (): UsageHealthPacingStore | null => {
    if (deps.isScreenLocked()) return null;
    return ensureStore();
  };

  const buildStatus = async (windowDays = 30): Promise<FlourishingStatusView> => {
    const vaultLocked = deps.isScreenLocked();
    const summary = await ensureStore().getSummary({
      windowDays,
      redactSensitive: vaultLocked,
    });
    return {
      vaultLocked,
      summary,
    };
  };

  const releaseLockedCaches = (): void => {
    store?.close();
    store = null;
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "flourishing.status": async (rawParams): Promise<FlourishingStatusView> => {
      const params = asRecord(rawParams);
      const windowDays =
        typeof params["windowDays"] === "number" && Number.isFinite(params["windowDays"])
          ? Math.trunc(params["windowDays"])
          : 30;
      return buildStatus(windowDays);
    },

    "flourishing.configure": async (rawParams): Promise<FlourishingConfigureResult> => {
      if (deps.isScreenLocked()) {
        return {
          ok: false,
          code: "VAULT_LOCKED",
          error: "Vault is locked; unlock before changing Well-Being & Boundaries settings.",
          status: await buildStatus(30),
        };
      }
      const params = asRecord(rawParams);
      try {
        const config = await ensureStore().configure(parseConfigPatch(params));
        return {
          ok: true,
          config,
          status: await buildStatus(30),
        };
      } catch (err) {
        const code = err instanceof UsageHealthPacingError ? err.code : "CONFIGURE_FAILED";
        return {
          ok: false,
          code,
          error: err instanceof Error ? err.message : String(err),
          status: await buildStatus(30),
        };
      }
    },

    "flourishing.auditReply": async (rawParams): Promise<FlourishingAuditReplyResult> => {
      const params = asRecord(rawParams);
      if (typeof params["candidateReply"] !== "string") {
        return {
          ok: false,
          code: "INVALID_INPUT",
          error: "candidateReply must be a string.",
        };
      }
      const candidateReply = params["candidateReply"];
      const userMessage =
        typeof params["userMessage"] === "string" ? params["userMessage"] : undefined;
      const recordAudit = params["recordAudit"] === true;

      if (recordAudit && deps.isScreenLocked()) {
        return {
          ok: false,
          code: "VAULT_LOCKED",
          error: "Vault is locked; unlock before recording flourishing guard audit events.",
        };
      }

      try {
        const cfg = deps.isScreenLocked()
          ? { epistemicHonestyEnabled: true }
          : await ensureStore().getConfig();
        const evaluation = evaluateFlourishingReply(candidateReply, {
          ...(userMessage !== undefined ? { userMessage } : {}),
          enabled: cfg.epistemicHonestyEnabled,
        });
        if (recordAudit && evaluation.violations.length > 0 && !deps.isScreenLocked()) {
          await ensureStore().recordGuardAudit(evaluation.violations, "rewritten");
        }
        return {
          ok: true,
          evaluation,
          status: await buildStatus(30),
        };
      } catch (err) {
        const code = err instanceof UsageHealthPacingError ? err.code : "AUDIT_FAILED";
        return {
          ok: false,
          code,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    "flourishing.recordSession": async (rawParams): Promise<FlourishingRecordSessionResult> => {
      if (deps.isScreenLocked()) {
        return {
          ok: false,
          code: "VAULT_LOCKED",
          error: "Vault is locked; unlock before recording local usage-health sessions.",
        };
      }
      const params = asRecord(rawParams);
      try {
        const input = parseSessionInput(params);
        const decision = await ensureStore().recordSessionObservation(input);
        return {
          ok: true,
          decision,
          status: await buildStatus(30),
        };
      } catch (err) {
        const code = err instanceof UsageHealthPacingError ? err.code : "RECORD_SESSION_FAILED";
        return {
          ok: false,
          code,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    "flourishing.resetHistory": async (): Promise<FlourishingResetHistoryResult> => {
      if (deps.isScreenLocked()) {
        return {
          ok: false,
          code: "VAULT_LOCKED",
          error: "Vault is locked; unlock before resetting local usage-health history.",
        };
      }
      try {
        const reset = await ensureStore().resetHistory();
        return {
          ok: true,
          reset,
          status: await buildStatus(30),
        };
      } catch (err) {
        const code = err instanceof UsageHealthPacingError ? err.code : "RESET_FAILED";
        return {
          ok: false,
          code,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  });

  return {
    getStore: ensureStore,
    getStoreIfUnlocked,
    releaseLockedCaches,
    buildRpcHandlers,
  };
}
