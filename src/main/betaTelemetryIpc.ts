import { ipcMain } from "electron";
import {
  buildCrashReportPreview,
  type CrashHealthStatus,
  type CrashHealthStore,
  type CrashReportPreview,
  type ExportCrashReportResult,
} from "../core/crashReport.ts";
import {
  detectNvidiaGpuCapabilities,
  probeLlamaServerFp4Support,
  resolveEffectiveQuantProfile,
  type EffectiveQuantProfileResolution,
  type GpuQuantProfile,
  type LlamaServerFp4Support,
  type NvidiaGpuDetectionResult,
} from "../core/gpuQuantSupport.ts";
import {
  type InterruptionEventRecord,
  type InterruptionTelemetryStore,
  type InterruptionTelemetrySummary,
  type InterruptionUserReaction,
} from "../core/interruptionTelemetry.ts";
import {
  type ReleaseChannel,
  type RollbackEvent,
  type SignedUpdater,
  type SignedUpdaterStatus,
} from "../core/signedUpdater.ts";
import { findLlamaServerBinary } from "../core/visionSidecar.ts";

/**
 * Trusted-window IPC wiring for Phase v5.0 Track 2:
 * - Blackwell `NVFP4`/`MXFP4` SM120 GPU & runtime capability status
 * - `SignedUpdater` `"stable" | "beta"` channel switching, status & rollback
 * - Strictly opt-in previewed PII-scrubbed crash reports (`crash-health.enc`)
 * - Real owner interruption & reaction telemetry logger (`interruption-log.enc`)
 *
 * Kept strictly separate from `src/main/settingsIpc.ts` (preserving its `<= 2,800` LOC ceiling).
 */

export const BETA_TELEMETRY_IPC_CHANNELS = {
  gpuQuantStatus: "beta:gpu-quant-status",
  updaterStatus: "beta:updater-status",
  updaterSetChannel: "beta:updater-set-channel",
  updaterRollback: "beta:updater-rollback",
  crashHealthStatus: "beta:crash-health-status",
  crashReportsSetEnabled: "beta:crash-reports-set-enabled",
  crashReportPreview: "beta:crash-report-preview",
  crashReportExport: "beta:crash-report-export",
  interruptionSummary: "beta:interruption-summary",
  interruptionRecordReaction: "beta:interruption-record-reaction",
  interruptionExportJsonl: "beta:interruption-export-jsonl",
} as const;

export interface GpuQuantStatusResponse {
  gpuDetection: NvidiaGpuDetectionResult;
  llamaFp4Support: LlamaServerFp4Support;
  resolution: EffectiveQuantProfileResolution;
}

export interface BetaTelemetryIpcDeps {
  fromTrustedWindow(event: Electron.IpcMainInvokeEvent): boolean;
  assertDataUnlocked(actionLabel: string): void;
  signedUpdater(): SignedUpdater | null;
  crashHealthStore(): CrashHealthStore | null;
  interruptionTelemetry(): InterruptionTelemetryStore | null;
  llamaBinaryPath?: () => string | null;
  detectGpuOverride?: typeof detectNvidiaGpuCapabilities;
  probeFp4Override?: typeof probeLlamaServerFp4Support;
  crashReportTransport?: (serializedJson: string, preview: CrashReportPreview) => Promise<void> | void;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function isValidReaction(val: unknown): val is Exclude<InterruptionUserReaction, "pending"> {
  return (
    val === "engaged" ||
    val === "dismissed" ||
    val === "silenced" ||
    val === "cancelled" ||
    val === "ignored"
  );
}

function isValidQuant(val: unknown): val is GpuQuantProfile {
  return val === "Q4_K_M" || val === "MXFP4" || val === "NVFP4";
}

/**
 * Registers all Phase v5.0 Track 2 IPC handlers on `ipcMain`, enforcing trusted-window
 * and unlocked-storage checks on every handler.
 */
export function registerBetaTelemetryIpc(deps: BetaTelemetryIpcDeps): void {
  const assertTrusted = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.fromTrustedWindow(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const pendingPreviews = new Map<string, CrashReportPreview>();

  ipcMain.handle(
    BETA_TELEMETRY_IPC_CHANNELS.gpuQuantStatus,
    async (event, raw: unknown = {}): Promise<GpuQuantStatusResponse> => {
      assertTrusted(event);
      const req = asRecord(raw);
      const preferredQuant = isValidQuant(req["preferredQuant"]) ? req["preferredQuant"] : "Q4_K_M";
      const optInFp4 = req["optInFp4"] === true;
      const evalNonRegressionVerified = req["evalNonRegressionVerified"] === true;
      const artifactAvailable = req["artifactAvailable"] === true;

      const detectGpu = deps.detectGpuOverride ?? detectNvidiaGpuCapabilities;
      const probeFp4 = deps.probeFp4Override ?? probeLlamaServerFp4Support;
      const binPath = deps.llamaBinaryPath
        ? deps.llamaBinaryPath()
        : findLlamaServerBinary(undefined, ["/usr/local/lib/ollama", "/usr/lib/ollama"]);

      const [gpuDetection, llamaFp4Support] = await Promise.all([
        detectGpu(),
        probeFp4(binPath),
      ]);
      const resolution = resolveEffectiveQuantProfile({
        preferredQuant,
        optInFp4,
        evalNonRegressionVerified,
        artifactAvailable,
        gpu: gpuDetection.primaryGpu,
        runtimeSupport: llamaFp4Support,
      });
      return { gpuDetection, llamaFp4Support, resolution };
    },
  );

  ipcMain.handle(
    BETA_TELEMETRY_IPC_CHANNELS.updaterStatus,
    async (event): Promise<SignedUpdaterStatus | null> => {
      assertTrusted(event);
      const updater = deps.signedUpdater();
      return updater ? updater.getStatus() : null;
    },
  );

  ipcMain.handle(
    BETA_TELEMETRY_IPC_CHANNELS.updaterSetChannel,
    async (event, raw: unknown = {}): Promise<SignedUpdaterStatus> => {
      assertTrusted(event);
      deps.assertDataUnlocked("changing the update channel");
      const updater = deps.signedUpdater();
      if (!updater) throw new Error("SignedUpdater is unavailable.");
      const req = asRecord(raw);
      const ch = req["channel"];
      if (ch !== "stable" && ch !== "beta") {
        throw new Error('Update channel must be "stable" or "beta".');
      }
      return updater.setChannel(ch as ReleaseChannel);
    },
  );

  ipcMain.handle(
    BETA_TELEMETRY_IPC_CHANNELS.updaterRollback,
    async (
      event,
      raw: unknown = {},
    ): Promise<{ ok: boolean; event?: RollbackEvent; reason?: string }> => {
      assertTrusted(event);
      deps.assertDataUnlocked("rolling back the update");
      const updater = deps.signedUpdater();
      if (!updater) return { ok: false, reason: "SignedUpdater is unavailable." };
      const req = asRecord(raw);
      const reason =
        typeof req["reason"] === "string" && req["reason"].trim()
          ? req["reason"].trim().slice(0, 300)
          : "Operator requested rollback via Settings.";
      return updater.rollbackNow(reason);
    },
  );

  ipcMain.handle(
    BETA_TELEMETRY_IPC_CHANNELS.crashHealthStatus,
    async (event): Promise<CrashHealthStatus | null> => {
      assertTrusted(event);
      const store = deps.crashHealthStore();
      return store ? store.getStatus() : null;
    },
  );

  ipcMain.handle(
    BETA_TELEMETRY_IPC_CHANNELS.crashReportsSetEnabled,
    async (event, raw: unknown = {}): Promise<CrashHealthStatus> => {
      assertTrusted(event);
      deps.assertDataUnlocked("updating crash reporting preferences");
      const store = deps.crashHealthStore();
      if (!store) throw new Error("CrashHealthStore is unavailable.");
      const req = asRecord(raw);
      return store.setCrashReportsEnabled(req["enabled"] === true);
    },
  );

  ipcMain.handle(
    BETA_TELEMETRY_IPC_CHANNELS.crashReportPreview,
    async (event, raw: unknown = {}): Promise<CrashReportPreview | null> => {
      assertTrusted(event);
      const store = deps.crashHealthStore();
      if (!store) return null;
      const req = asRecord(raw);
      const crashId =
        typeof req["crashId"] === "string" && req["crashId"].trim()
          ? req["crashId"].trim().slice(0, 64)
          : undefined;
      const preview = await store.previewCrashReport(crashId);
      if (!preview) return null;
      const rebuilt = buildCrashReportPreview(preview.payload);
      if (rebuilt.piiAudit.passed) {
        pendingPreviews.set(rebuilt.approvalDigest, rebuilt);
        if (pendingPreviews.size > 20) {
          const oldest = pendingPreviews.keys().next().value;
          if (oldest !== undefined) pendingPreviews.delete(oldest);
        }
      }
      return rebuilt;
    },
  );

  ipcMain.handle(
    BETA_TELEMETRY_IPC_CHANNELS.crashReportExport,
    async (event, raw: unknown = {}): Promise<ExportCrashReportResult> => {
      assertTrusted(event);
      deps.assertDataUnlocked("exporting a crash report");
      const store = deps.crashHealthStore();
      if (!store) {
        return {
          ok: false,
          code: "OPT_IN_DISABLED",
          reason: "CrashHealthStore is unavailable.",
        };
      }
      const req = asRecord(raw);
      const approvalDigest =
        typeof req["approvalDigest"] === "string" ? req["approvalDigest"].trim().toLowerCase() : "";
      const preview = pendingPreviews.get(approvalDigest);
      if (!preview) {
        return {
          ok: false,
          code: "APPROVAL_DIGEST_MISMATCH",
          reason: "Crash report must be previewed before export approval.",
        };
      }
      const result = await store.exportApprovedReport(preview, {
        approvalDigest,
        ...(deps.crashReportTransport ? { transport: deps.crashReportTransport } : {}),
      });
      if (result.ok) {
        pendingPreviews.delete(approvalDigest);
      }
      return result;
    },
  );

  ipcMain.handle(
    BETA_TELEMETRY_IPC_CHANNELS.interruptionSummary,
    async (event): Promise<InterruptionTelemetrySummary | null> => {
      assertTrusted(event);
      const telemetry = deps.interruptionTelemetry();
      return telemetry ? telemetry.getSummary() : null;
    },
  );

  ipcMain.handle(
    BETA_TELEMETRY_IPC_CHANNELS.interruptionRecordReaction,
    async (event, raw: unknown = {}): Promise<InterruptionEventRecord | null> => {
      assertTrusted(event);
      deps.assertDataUnlocked("recording interruption telemetry reaction");
      const telemetry = deps.interruptionTelemetry();
      if (!telemetry) return null;
      const req = asRecord(raw);
      const reaction = req["reaction"];
      if (!isValidReaction(reaction)) {
        throw new Error(
          'Reaction must be one of "engaged", "dismissed", "silenced", "cancelled", "ignored".',
        );
      }
      const eventId =
        typeof req["eventId"] === "string" && req["eventId"].trim()
          ? req["eventId"].trim().slice(0, 64)
          : undefined;
      return telemetry.recordReaction({
        ...(eventId ? { eventId } : {}),
        reaction,
      });
    },
  );

  ipcMain.handle(
    BETA_TELEMETRY_IPC_CHANNELS.interruptionExportJsonl,
    async (event): Promise<string> => {
      assertTrusted(event);
      const telemetry = deps.interruptionTelemetry();
      return telemetry ? telemetry.exportJsonl() : "";
    },
  );
}
