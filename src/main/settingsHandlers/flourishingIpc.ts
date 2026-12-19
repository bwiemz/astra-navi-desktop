import { ipcMain } from "electron";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  evaluateFlourishingReply,
  UsageHealthPacingError,
  UsageHealthPacingStore,
  type SessionObservationInput,
  type UsageHealthPacingConfig,
} from "../../core/flourishingGuard.ts";
import { dataDir } from "../../core/paths.ts";
import type {
  FlourishingAuditReplyResult,
  FlourishingConfigureResult,
  FlourishingRecordSessionResult,
  FlourishingResetHistoryResult,
  FlourishingStatusView,
} from "../../shared/v83FlourishingIpc.ts";

/**
 * Main-process IPC handlers for Phase v8.3 Track 2 Settings surface:
 *   `Settings -> Well-Being & Boundaries`
 *
 * Security invariants:
 * - Every `ipcMain.handle` enforces `assertSettingsWindow(event)`.
 * - Every mutating action (`configure`, `recordSession`, `resetHistory`, `auditReply` with record)
 *   enforces `assertDataUnlocked(...)`.
 * - Strictly open-core, zero outbound telemetry bytes, local encrypted SQLite only.
 */
export const FLOURISHING_IPC_CHANNELS = {
  status: "settings:flourishing-status",
  configure: "settings:flourishing-configure",
  auditReply: "settings:flourishing-audit-reply",
  recordSession: "settings:flourishing-record-session",
  resetHistory: "settings:flourishing-reset-history",
} as const;

export interface FlourishingIpcDeps {
  readonly assertSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly isDataLocked?: () => boolean;
  readonly getEncryptedStore?: () => EncryptedStore | null;
  readonly getDataDir?: () => string;
  readonly attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function registerFlourishingIpc(deps: FlourishingIpcDeps): void {
  const { assertSettingsWindow, assertDataUnlocked } = deps;
  const resolveDataDir = (): string => deps.getDataDir?.() || dataDir();
  let localStore: UsageHealthPacingStore | null = null;

  const ensureLocalStore = (): UsageHealthPacingStore => {
    const enc = deps.isDataLocked?.() === true ? null : (deps.getEncryptedStore?.() ?? null);
    if (!localStore) {
      localStore = new UsageHealthPacingStore({
        dataDir: resolveDataDir(),
        encryptedStore: enc,
      });
    } else {
      localStore.setEncryptedStore(enc);
    }
    return localStore;
  };

  const localStatus = async (windowDays = 30): Promise<FlourishingStatusView> => {
    const vaultLocked = deps.isDataLocked?.() === true;
    const summary = await ensureLocalStore().getSummary({
      windowDays,
      redactSensitive: vaultLocked,
    });
    return { vaultLocked, summary };
  };

  ipcMain.handle(
    FLOURISHING_IPC_CHANNELS.status,
    async (event, rawWindowDays?: unknown): Promise<FlourishingStatusView> => {
      assertSettingsWindow(event);
      const windowDays =
        typeof rawWindowDays === "number" && Number.isFinite(rawWindowDays)
          ? Math.trunc(rawWindowDays)
          : 30;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<FlourishingStatusView>("flourishing.status", {
            windowDays,
          });
          if (res && typeof res === "object") return res;
        } catch {
          // Fall back to direct local store
        }
      }
      return localStatus(windowDays);
    },
  );

  ipcMain.handle(
    FLOURISHING_IPC_CHANNELS.configure,
    async (event, rawReq: unknown): Promise<FlourishingConfigureResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating Well-Being & Boundaries settings");
      const req = asRecord(rawReq);
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<FlourishingConfigureResult>("flourishing.configure", req);
          if (res && typeof res === "object") return res;
        } catch {
          // Fall back to direct local store
        }
      }
      try {
        const patch: Partial<UsageHealthPacingConfig> = {};
        const boolKeys = [
          "epistemicHonestyEnabled",
          "nocturnalPacingEnabled",
          "socialBridgeNudgesEnabled",
        ] as const;
        for (const k of boolKeys) {
          if (req[k] !== undefined) {
            if (typeof req[k] !== "boolean") {
              throw new UsageHealthPacingError("INVALID_CONFIG", `${k} must be a boolean.`);
            }
            patch[k] = req[k];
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
          if (req[k] !== undefined) {
            if (typeof req[k] !== "number" || !Number.isFinite(req[k])) {
              throw new UsageHealthPacingError("INVALID_CONFIG", `${k} must be a finite number.`);
            }
            patch[k] = Math.trunc(req[k]);
          }
        }
        const config = await ensureLocalStore().configure(patch);
        return { ok: true, config, status: await localStatus(30) };
      } catch (err) {
        const code = err instanceof UsageHealthPacingError ? err.code : "CONFIGURE_FAILED";
        return {
          ok: false,
          code,
          error: err instanceof Error ? err.message : String(err),
          status: await localStatus(30),
        };
      }
    },
  );

  ipcMain.handle(
    FLOURISHING_IPC_CHANNELS.auditReply,
    async (event, rawReq: unknown): Promise<FlourishingAuditReplyResult> => {
      assertSettingsWindow(event);
      const req = asRecord(rawReq);
      if (req["recordAudit"] === true) {
        assertDataUnlocked("recording flourishing guard audit events");
      }
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<FlourishingAuditReplyResult>("flourishing.auditReply", req);
          if (res && typeof res === "object") return res;
        } catch {
          // Fall back to local evaluation
        }
      }
      if (typeof req["candidateReply"] !== "string") {
        return { ok: false, code: "INVALID_INPUT", error: "candidateReply must be a string." };
      }
      const candidateReply = req["candidateReply"];
      const userMessage = typeof req["userMessage"] === "string" ? req["userMessage"] : undefined;
      try {
        const cfg =
          deps.isDataLocked?.() === true
            ? { epistemicHonestyEnabled: true }
            : await ensureLocalStore().getConfig();
        const evaluation = evaluateFlourishingReply(candidateReply, {
          ...(userMessage !== undefined ? { userMessage } : {}),
          enabled: cfg.epistemicHonestyEnabled,
        });
        if (req["recordAudit"] === true && evaluation.violations.length > 0) {
          await ensureLocalStore().recordGuardAudit(evaluation.violations, "rewritten");
        }
        return { ok: true, evaluation, status: await localStatus(30) };
      } catch (err) {
        const code = err instanceof UsageHealthPacingError ? err.code : "AUDIT_FAILED";
        return { ok: false, code, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    FLOURISHING_IPC_CHANNELS.recordSession,
    async (event, rawReq: unknown): Promise<FlourishingRecordSessionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("recording local usage-health sessions");
      const req = asRecord(rawReq);
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<FlourishingRecordSessionResult>(
            "flourishing.recordSession",
            req,
          );
          if (res && typeof res === "object") return res;
        } catch {
          // Fall back to direct local store
        }
      }
      try {
        const durationMinutes = req["durationMinutes"];
        const turnCount = req["turnCount"];
        const disclosureScore = req["disclosureScore"];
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
        const input: SessionObservationInput = {
          ...(typeof req["timestampMs"] === "number" && Number.isFinite(req["timestampMs"])
            ? { timestampMs: Math.trunc(req["timestampMs"]) }
            : {}),
          ...(typeof req["localHour"] === "number" && Number.isFinite(req["localHour"])
            ? { localHour: Math.trunc(req["localHour"]) }
            : {}),
          ...(typeof req["dayKey"] === "string" ? { dayKey: req["dayKey"] } : {}),
          durationMinutes,
          turnCount: Math.trunc(turnCount),
          disclosureScore,
        };
        const decision = await ensureLocalStore().recordSessionObservation(input);
        return { ok: true, decision, status: await localStatus(30) };
      } catch (err) {
        const code = err instanceof UsageHealthPacingError ? err.code : "RECORD_SESSION_FAILED";
        return { ok: false, code, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    FLOURISHING_IPC_CHANNELS.resetHistory,
    async (event): Promise<FlourishingResetHistoryResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("resetting local usage-health history");
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<FlourishingResetHistoryResult>("flourishing.resetHistory");
          if (res && typeof res === "object") return res;
        } catch {
          // Fall back to direct local store
        }
      }
      try {
        const reset = await ensureLocalStore().resetHistory();
        return { ok: true, reset, status: await localStatus(30) };
      } catch (err) {
        const code = err instanceof UsageHealthPacingError ? err.code : "RESET_FAILED";
        return { ok: false, code, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
}
