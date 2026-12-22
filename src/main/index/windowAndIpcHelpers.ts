import type { EncryptedStore } from "../../core/encryptedStore.ts";
import { dataDir } from "../../core/paths.ts";
import { SealedConfigFile } from "../../core/sealedConfigFile.ts";
import { createUpdaterAndCrashDiagnostics } from "../bootstrap/crashAndRollback.ts";
import { runImportFromCommandLine } from "../bootstrap/desktopLifecycleHelpers.ts";
import {
  finalizeWindowStartupAndDebugAids,
  registerSupplementalIpcAndKwin,
} from "../bootstrap/mainRuntimeWiring.ts";
import { registerMemoryV7Ipc } from "../memoryV7Ipc.ts";
import { registerProactivityV7Ipc } from "../proactivityV7Ipc.ts";
import type { RegisteredAutoUpdaterHandle } from "../signedUpdater.ts";
import type {
  MainAuxState,
  MainImportContext,
  MainSupplementalAndStartupContext,
  MainSupplementalIpcResult,
} from "./types.ts";

export async function importFromCommandLineHelper(ctx: MainImportContext): Promise<boolean> {
  return runImportFromCommandLine({
    setCommandLineImportStore: ctx.setCommandLineImportStore,
    packIntoBundle: ctx.packIntoBundle,
    onImportedStandaloneModel: async (store) => {
      ctx.config.useSealedStorage(new SealedConfigFile(store));
      await ctx.config.load();
      if (!ctx.config.locked && ctx.config.value.characterBundle) {
        await ctx.config.update({ characterBundle: null });
        await ctx.config.whenSaved();
      }
    },
  });
}

export function initUpdaterDiagnosticsAndBootTimer(input: {
  aux: MainAuxState;
  getHandle: () => RegisteredAutoUpdaterHandle | null;
  encryptedStore: EncryptedStore | null;
  appVersion: string;
  execPath: string;
  crashDumpsDir: string;
  onSafeModeRollbackNotice: (notice: { consecutiveRapidCrashes: number; reason: string }) => void;
}): void {
  input.aux.updaterCrashDiag = createUpdaterAndCrashDiagnostics({
    encryptedStore: input.encryptedStore,
    appVersion: input.appVersion,
    execPath: input.execPath,
    crashDumpsDir: input.crashDumpsDir,
    onSafeModeRollbackNotice: input.onSafeModeRollbackNotice,
  });
  input.aux.autoUpdaterBootHealthyTimer = setTimeout(() => {
    input.getHandle()?.markBootHealthy();
    void input.aux.updaterCrashDiag?.signedUpdater?.markBootHealthy().catch(() => undefined);
    input.aux.autoUpdaterBootHealthyTimer = null;
  }, 15_000);
  input.aux.autoUpdaterBootHealthyTimer.unref();
}

export async function registerV7AndSupplementalIpc(
  ctx: MainSupplementalAndStartupContext,
): Promise<MainSupplementalIpcResult> {
  const assertDataUnlocked = (label: string): void => {
    const lockedEncryptionError = ctx.getLockedEncryptionError();
    if (lockedEncryptionError || ctx.getDaemon()?.isLocked()) {
      throw new Error(
        lockedEncryptionError?.message ||
          `Encrypted storage is locked; unlock before ${label}.`,
      );
    }
  };
  const isLocked = (): boolean =>
    Boolean(ctx.getLockedEncryptionError() || ctx.getDaemon()?.isLocked());

  registerMemoryV7Ipc({
    config: ctx.config,
    fromSettingsWindow: ctx.settings.fromSettingsWindow,
    assertDataUnlocked,
    isLocked,
    getEncryptedStore: () => ctx.getDaemon()?.getEncryptedStore() ?? null,
    getMemoryV7Controller: () => ctx.getDaemon()?.getMemoryV7() ?? null,
    getAttachedClient: ctx.getAttachedClient,
    getDataDir: () => dataDir(),
  });
  registerProactivityV7Ipc({
    fromSettingsWindow: ctx.settings.fromSettingsWindow,
    assertDataUnlocked,
    isLocked,
    getProactivityV7Controller: () => ctx.getDaemon()?.getProactivityV7() ?? null,
    getAttachedClient: ctx.getAttachedClient,
  });
  return registerSupplementalIpcAndKwin({
    config: ctx.config,
    settings: ctx.settings,
    theseTwo: ctx.theseTwo,
    detailJumps: ctx.detailJumps,
    storiesInApp: ctx.storiesInApp,
    linuxDesktopEnv: ctx.linuxDesktopEnv,
    windowTitle: ctx.windowTitle,
    cornerMargin: ctx.cornerMargin,
    crashDumpsDir: ctx.crashDumpsDir,
    aux: ctx.aux,
    getDaemon: ctx.getDaemon,
    getAttachedClient: ctx.getAttachedClient,
    getAttachedPresence: ctx.getAttachedPresence,
    getLockedEncryptionError: ctx.getLockedEncryptionError,
    fromStageSender: ctx.fromStageSender,
    fromMainWindow: ctx.fromMainWindow,
    sendToWindow: ctx.sendToWindow,
    showWindow: ctx.showWindow,
    watchIdeClients: ctx.watchIdeClients,
  });
}

export async function finalizeMainStartup(
  ctx: MainSupplementalAndStartupContext,
): Promise<void> {
  await finalizeWindowStartupAndDebugAids({
    config: ctx.config,
    daemon: ctx.getDaemon(),
    settings: ctx.settings,
    workbench: ctx.workbench,
    voice: ctx.voice,
    aux: ctx.aux,
    smokeFirstWindow: ctx.smokeFirstWindow,
    safeMode: ctx.safeMode,
    promptRecoveryKey: ctx.promptRecoveryKey,
    brainDownloading: ctx.isBrainDownloading(),
    getMainWindow: ctx.getMainWindow,
    stageContents: ctx.stageContents,
    getStage: ctx.getStage,
    getWindowPerchController: ctx.getWindowPerchController,
    rescueOffscreenWindow: ctx.rescueOffscreenWindow,
    applyHotkeys: ctx.applyHotkeys,
    createTray: ctx.createTray,
    syncLiveSubtitles: ctx.syncLiveSubtitles,
    rebuildTrayMenu: ctx.rebuildTrayMenu,
    sendPresence: ctx.sendPresence,
    sendCompanionStateEnums: ctx.sendCompanionStateEnums,
    sendToWindow: ctx.sendToWindow,
  });
}
