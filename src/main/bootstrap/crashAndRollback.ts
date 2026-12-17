import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { app, crashReporter } from "electron";
import { CrashHealthStore } from "../../core/crashReport.ts";
import {
  CRASH_DUMPS_DIR_ENV,
  processCrashpadDumps,
  resolveCrashDumpsDir,
  type CrashpadSummary,
  type ProcessCrashpadDumpsResult,
} from "../../core/crashSummary.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { InterruptionTelemetryStore } from "../../core/interruptionTelemetry.ts";
import {
  SignedUpdater,
  type BootHealthCheckResult,
  type SafeModeRollbackNotice,
} from "../../core/signedUpdater.ts";
import { userCacheDir } from "../../core/transientDirs.ts";
import type { BetaTelemetryIpcDeps } from "../betaTelemetryIpc.ts";

export const RECOVERY_DIR_ENV = "ASTRA_RECOVERY_DIR" as const;

export interface LocalCrashReporterInitResult {
  readonly started: boolean;
  readonly crashDumpsDir: string;
}

/**
 * Starts Electron's local-only Crashpad crash reporter at earliest boot with
 * `uploadToServer: false` (ZERO outbound crash uploads EVER).
 * Respects `ASTRA_CRASH_DUMPS_DIR` so tests and E2E isolate crash dumps without
 * touching the user's host home directory.
 */
export function initLocalCrashReporter(): LocalCrashReporterInitResult {
  const overrideRaw = process.env[CRASH_DUMPS_DIR_ENV]?.trim();
  let crashDumpsDir: string;
  try {
    if (overrideRaw) {
      crashDumpsDir = resolve(overrideRaw);
      mkdirSync(crashDumpsDir, { recursive: true, mode: 0o700 });
      app.setPath("crashDumps", crashDumpsDir);
    } else {
      crashDumpsDir = app.getPath("crashDumps");
    }
  } catch {
    crashDumpsDir = resolveCrashDumpsDir();
  }

  let started = false;
  try {
    if (crashReporter && typeof crashReporter.start === "function") {
      crashReporter.start({
        productName: "AstraNaviDesktop",
        uploadToServer: false,
        compress: false,
      });
      started = true;
    }
  } catch (error) {
    console.warn("[crashpad] local crashReporter.start skipped:", error);
  }
  return { started, crashDumpsDir };
}

export interface UpdaterAndCrashDiagnosticsHandle {
  readonly signedUpdater: SignedUpdater | null;
  readonly crashHealthStore: CrashHealthStore | null;
  readonly crashDumpsDir: string;
  getSafeModeRollbackNotice(): SafeModeRollbackNotice | null;
  processCrashpadNow(): Promise<ProcessCrashpadDumpsResult>;
  listCrashpadSummaries(): Promise<CrashpadSummary[]>;
}

/**
 * Wires `SignedUpdater` (with external `BootCrashTracker` recovery state outside `dataDir`),
 * `CrashHealthStore`, and local-first zero-PII Crashpad minidump processing.
 */
export function createUpdaterAndCrashDiagnostics(options: {
  encryptedStore: EncryptedStore | null;
  appVersion: string;
  execPath: string;
  crashDumpsDir: string;
  onSafeModeRollbackNotice?: (notice: SafeModeRollbackNotice) => void;
}): UpdaterAndCrashDiagnosticsHandle {
  const { encryptedStore, appVersion, execPath, crashDumpsDir } = options;
  let activeRollbackNotice: SafeModeRollbackNotice | null = null;
  const cachedSummaries: CrashpadSummary[] = [];

  const externalRecoveryOverride = process.env[RECOVERY_DIR_ENV]?.trim() || undefined;
  const signedUpdater = encryptedStore
    ? new SignedUpdater({
        encryptedStore,
        currentVersion: appVersion,
        currentArtifactPath: execPath,
        stagingDir: join(userCacheDir(), "updates"),
        ...(externalRecoveryOverride ? { externalRecoveryDir: externalRecoveryOverride } : {}),
        onSafeModeRollbackNotice: (notice) => {
          activeRollbackNotice = notice;
          options.onSafeModeRollbackNotice?.(notice);
        },
      })
    : null;

  const crashHealthStore = encryptedStore
    ? new CrashHealthStore({ encryptedStore })
    : null;

  const processCrashpadNow = async (): Promise<ProcessCrashpadDumpsResult> => {
    const result = await processCrashpadDumps({
      dumpsDir: crashDumpsDir,
      appVersion,
      onSummaryExtracted: (summary) => {
        if (!cachedSummaries.some((s) => s.dumpId === summary.dumpId)) {
          cachedSummaries.push(summary);
          if (cachedSummaries.length > 50) cachedSummaries.shift();
        }
      },
    });
    if (crashHealthStore && result.summaries.length > 0) {
      await crashHealthStore.recordCrashpadSummaries(result.summaries).catch(() => undefined);
    }
    return result;
  };

  const listCrashpadSummaries = async (): Promise<CrashpadSummary[]> => {
    if (crashHealthStore) {
      const stored = await crashHealthStore.listCrashpadSummaries().catch(() => []);
      const merged = new Map<string, CrashpadSummary>();
      for (const s of stored) merged.set(s.dumpId, s);
      for (const s of cachedSummaries) merged.set(s.dumpId, s);
      return [...merged.values()];
    }
    return [...cachedSummaries];
  };

  if (signedUpdater) {
    void signedUpdater
      .recordBootStartup()
      .then((res: BootHealthCheckResult) => {
        if (res.safeModeNotice?.active) {
          activeRollbackNotice = res.safeModeNotice;
          options.onSafeModeRollbackNotice?.(res.safeModeNotice);
        }
      })
      .catch(() => undefined);
  }
  if (crashHealthStore) {
    void crashHealthStore.recordSessionStart().catch(() => undefined);
  }
  // Scan & immediately purge any Crashpad `.dmp` files left by a prior native crash (zero-write when empty).
  void processCrashpadNow().catch(() => undefined);

  return {
    signedUpdater,
    crashHealthStore,
    crashDumpsDir,
    getSafeModeRollbackNotice: () => activeRollbackNotice,
    processCrashpadNow,
    listCrashpadSummaries,
  };
}

export function buildBetaTelemetryIpcDeps(options: {
  fromTrustedWindow: (event: Electron.IpcMainInvokeEvent) => boolean;
  getLockedEncryptionError: () => { message?: string } | null;
  getDiagHandle: () => UpdaterAndCrashDiagnosticsHandle | null;
  getInterruptionTelemetry: () => InterruptionTelemetryStore | null;
  fallbackCrashDumpsDir: string;
  appVersion: () => string;
}): BetaTelemetryIpcDeps {
  return {
    fromTrustedWindow: options.fromTrustedWindow,
    assertDataUnlocked: (actionLabel) => {
      const locked = options.getLockedEncryptionError();
      if (locked) {
        throw new Error(
          locked.message || `Her encrypted data is locked; unlock it before ${actionLabel}.`,
        );
      }
    },
    signedUpdater: () => options.getDiagHandle()?.signedUpdater ?? null,
    crashHealthStore: () => options.getDiagHandle()?.crashHealthStore ?? null,
    interruptionTelemetry: options.getInterruptionTelemetry,
    crashDumpsDir: () => options.getDiagHandle()?.crashDumpsDir ?? options.fallbackCrashDumpsDir,
    appVersion: options.appVersion,
    listCrashpadSummaries: () =>
      options.getDiagHandle()?.listCrashpadSummaries() ?? Promise.resolve([]),
    processCrashpadNow: () => {
      const handle = options.getDiagHandle();
      return handle
        ? handle.processCrashpadNow()
        : Promise.resolve({
            dumpsDir: options.fallbackCrashDumpsDir,
            summaries: [],
            purgedRawDumps: 0,
            prunedExpiredDumps: 0,
            skippedEntries: 0,
            parserCounts: { minidumpStackwalk: 0, builtinMdmp: 0 },
          });
    },
  };
}
