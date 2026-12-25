import { join } from "node:path";
import { app, dialog, safeStorage, type BaseWindow } from "electron";
import type { Brain } from "../../core/brain.ts";
import type { ConfigStore } from "../../core/config.ts";
import { EncryptedStore } from "../../core/encryptedStore.ts";
import type { CoachOverlayPayload } from "../../core/guidedCoach.ts";
import type { IdeBridgeServer } from "../../core/ideBridge.ts";
import { dataDir } from "../../core/paths.ts";
import { resolveDefaultEncryptedStoreOptions } from "../../core/secrets.ts";
import type { ConfigRedactionSource } from "../../core/supportBundle.ts";
import { computeUnifiedTargetGazeSignal } from "../../core/unifiedTargetBinding.ts";
import type {
  AttachedDaemonClient,
  AttachedPresenceSnapshot,
} from "../../daemon/attachedClient.ts";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import { questionFactRows, type QuestionFacts } from "../../shared/questionFacts.ts";
import type { PluginSandboxPlatformSummary } from "../../shared/wasmPluginSandbox.ts";
import {
  createCleanTaintLineageSnapshot,
  TAINT_LINEAGE_EVENT_CHANNEL,
} from "../approvalPreviewIpc.ts";
import type { ModelFiles } from "../modelFiles.ts";
import { resolveUnifiedDesktopKeyring } from "../safeStorageKeyring.ts";
import type { VoiceController } from "../voiceControl.ts";
import type { WindowPerchController } from "../windowPerching.ts";

export async function runImportFromCommandLine(deps: {
  setCommandLineImportStore: (store: EncryptedStore) => void;
  packIntoBundle: (file: string) => Promise<number>;
  onImportedStandaloneModel?: (store: EncryptedStore) => Promise<void> | void;
}): Promise<boolean> {
  const flag = process.argv.indexOf("--import-model");
  if (flag === -1) return false;
  const file = process.argv[flag + 1];
  try {
    if (!file) throw new Error('Usage: npm run import-model -- "/path/to/model.pmx"');
    const unified = resolveUnifiedDesktopKeyring({
      dataDir: dataDir(),
      keystoreDir: join(app.getPath("userData"), "keystore"),
      safeStorage,
    });
    const store = new EncryptedStore(
      resolveDefaultEncryptedStoreOptions({
        dataDir: dataDir(),
        ...(unified.keyring ? { keyring: unified.keyring } : {}),
        secretBackend: unified.secretBackend,
      }),
    );
    store.verifyKeyAccess();
    deps.setCommandLineImportStore(store);
    const files = await deps.packIntoBundle(file);
    await deps.onImportedStandaloneModel?.(store);
    console.log(`Packed ${files} files into ${join(dataDir(), "model.astranavi")}`);
    app.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    app.exit(1);
  }
  return true;
}

export async function loadAndBindCharacterBundleHelper(deps: {
  bundlePath: string;
  modelFiles: ModelFiles;
  config: ConfigStore;
  voice: VoiceController;
  getDaemon: () => AstraDaemon | null;
  rebuildTrayMenu: () => void;
}): Promise<{ name: string }> {
  const manifest = await deps.modelFiles.switchCharacterBundle(deps.bundlePath);
  const { characterFromBundleManifest, resolveBundleVoiceBinding } = await import(
    "../../core/characterLayer.ts"
  );
  const nextCharacter = characterFromBundleManifest(
    manifest,
    deps.config.value.character.userAddress,
  );
  const boundVoice = resolveBundleVoiceBinding(
    manifest.voice,
    deps.voice.designedVoices(),
    deps.voice.fullVoiceReady(),
  );
  await deps.config.update({
    characterBundle: deps.bundlePath,
    character: nextCharacter,
    ...(boundVoice?.speed !== undefined
      ? { voice: { ...deps.config.value.voice, speed: boundVoice.speed } }
      : {}),
  });
  if (boundVoice) {
    deps.voice.chooseVoice(boundVoice.engine, boundVoice.design);
  }
  void deps.getDaemon()?.getBrain()?.refreshInstructions().catch(() => undefined);
  deps.rebuildTrayMenu();
  return { name: manifest.persona?.displayName ?? manifest.name };
}

export function emitCoachUnifiedTargetGazeHelper(deps: {
  payload: CoachOverlayPayload | null;
  config: ConfigStore;
  screenLocked: boolean;
  fullscreenGameActive: boolean;
  windowPerchController: WindowPerchController | null;
  mainWindow: BaseWindow | null;
  daemon: AstraDaemon | null;
  sendToWindow: (channel: string, payload?: unknown) => void;
}): void {
  const { payload } = deps;
  if (!payload || !payload.active || !payload.targetRect || !payload.targetVerified) {
    deps.sendToWindow("stage:shared-attention-gaze", null);
    return;
  }
  if (deps.config.value.handsOff || deps.screenLocked || deps.fullscreenGameActive) {
    deps.sendToWindow("stage:shared-attention-gaze", null);
    return;
  }
  const stageBounds =
    deps.windowPerchController?.getLiveStageBounds() ??
    (deps.mainWindow && !deps.mainWindow.isDestroyed() ? deps.mainWindow.getBounds() : null);
  if (!stageBounds) return;
  const registry = deps.daemon?.getSharedAttention()?.getUnifiedBindingRegistry() ?? null;
  const binding = payload.bindingId
    ? (registry?.get(payload.bindingId) ?? null)
    : (registry?.getActive() ?? null);
  const safePayloadBindingId =
    typeof payload.bindingId === "string" && /^[a-zA-Z0-9._:-]{1,120}$/.test(payload.bindingId)
      ? payload.bindingId
      : null;
  const gazeSignal = computeUnifiedTargetGazeSignal({
    binding,
    targetRect: payload.targetRect,
    stageRect: stageBounds,
    handsOff: deps.config.value.handsOff,
    ...(binding === null && /\b(?:error|fail)/i.test(payload.label)
      ? { buildFailing: true }
      : {}),
  });
  deps.sendToWindow(
    "stage:shared-attention-gaze",
    gazeSignal.targetKind === "none"
      ? null
      : {
          ...gazeSignal,
          bindingId: gazeSignal.bindingId ?? safePayloadBindingId,
        },
  );
}

export async function askAboutMissionStepHelper(deps: {
  card: {
    mission: string;
    step: number;
    steps: number;
    title: string;
    where: string;
    command: string;
    reason: string;
    facts?: QuestionFacts;
  };
  sensitive: boolean;
  signal: AbortSignal;
  mainWindow: BaseWindow | null;
}): Promise<boolean | null> {
  const { card, sensitive, signal, mainWindow } = deps;
  // Where several places are touched, the first line says that they are listed below it.
  const places = card.facts?.touches.places ?? [];
  const facts = card.facts
    ? `${questionFactRows(card.facts)
        .map((row) => `${row.label.replace(/[^?]$/, "$&:")} ${row.text}`)
        .concat(places.length > 1 ? `Places: ${places.join("; ")}` : [])
        .concat(card.facts.warnings)
        .join("\n")}\n\n`
    : "";
  // The command is hers: set in from the edge and after the facts, no line of it reads as one.
  const command = card.command.replace(/^/gm, "    ");
  const options: Electron.MessageBoxOptions = {
    type: sensitive ? "warning" : "question",
    buttons: ["Allow this step", "Do not allow"],
    defaultId: 1,
    cancelId: 1,
    title: "Astra Navi: a mission is waiting for you",
    message: `Mission "${card.mission}", step ${card.step} of ${card.steps}: ${card.title}`,
    detail: `${facts}On ${card.where}:\n${command}\n\n${card.reason}${sensitive ? "\n\nThis touches a place where passwords or keys are kept, so it can only be answered here." : ""}`,
    noLink: true,
    signal,
  };
  if (process.env["ASTRA_NAVI_DOGFOOD_WORKBENCH"] === "1") {
    return await new Promise<boolean | null>((resolve) => {
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
  }
  const { response } = mainWindow
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options);
  if (signal.aborted) return null;
  return response === 0;
}

export async function confirmAndForgetConversations(deps: {
  attachedMode: boolean;
  attachedClient: AttachedDaemonClient | null;
  daemon: AstraDaemon | null;
  sendToWindow: (channel: string, payload?: unknown) => void;
}): Promise<void> {
  if (deps.attachedMode && deps.attachedClient) {
    const { response } = await dialog.showMessageBox({
      type: "question",
      buttons: ["Forget them", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: "Forget all past exchanges?",
      detail:
        "The word-for-word record of what you two have said is erased from this computer, with the unfinished matters and what she held for later. Older copies of her data that an update or a restore left are deleted whole. What she has learned (her notes) is kept. This cannot be undone.",
    });
    if (response !== 0) return;
    // When it cannot finish, the daemon itself says what the window should let go of.
    await deps.attachedClient.forgetConversations();
    deps.sendToWindow("chat:forgotten");
    return;
  }
  const archive = deps.daemon?.getArchive();
  if (!archive) {
    await deps.daemon?.forgetPastExchanges();
    return;
  }
  const { response } = await dialog.showMessageBox({
    type: "question",
    buttons: ["Forget them", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    message: `Forget all ${archive.count} past exchanges?`,
    detail:
      "The word-for-word record of what you two have said is erased from this computer, with the unfinished matters and what she held for later. Older copies of her data that an update or a restore left are deleted whole. What she has learned (her notes) is kept. This cannot be undone.",
  });
  if (response !== 0) return;
  try {
    await deps.daemon?.forgetPastExchanges();
  } finally {
    // Also when a file still in use is named: what the window shows is forgotten either way.
    deps.sendToWindow("chat:forgotten");
  }
}

export async function setQuietForOneHourHelper(deps: {
  active: boolean;
  config: ConfigStore;
  getTimer: () => NodeJS.Timeout | null;
  setTimer: (t: NodeJS.Timeout | null) => void;
  sendPresence: () => void;
  rebuildTrayMenu: () => void;
}): Promise<void> {
  const existing = deps.getTimer();
  if (existing) {
    clearTimeout(existing);
    deps.setTimer(null);
  }
  await deps.config.update({ doNotDisturb: deps.active }).catch((error: unknown) => {
    console.warn("[stage] failed to persist quiet-1h posture:", error);
  });
  if (deps.active) {
    const timer = setTimeout(() => {
      deps.setTimer(null);
      void deps.config
        .update({ doNotDisturb: false })
        .then(() => {
          deps.sendPresence();
          deps.rebuildTrayMenu();
        })
        .catch(() => undefined);
    }, 60 * 60 * 1000);
    timer.unref();
    deps.setTimer(timer);
  }
  deps.sendPresence();
  deps.rebuildTrayMenu();
}

export async function clearContextTaintHelper(deps: {
  brain: Brain | null;
  daemon: AstraDaemon | null;
  attachedClient: AttachedDaemonClient | null;
  setLatestContextTainted: (tainted: boolean) => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  sendPresence: () => void;
}): Promise<{ cleared: boolean }> {
  if (deps.brain) {
    const res = await deps.brain.clearContextTaintWithExcision();
    deps.daemon?.getHandoffContinuity()?.clearThread();
    deps.setLatestContextTainted(false);
    deps.sendToWindow("chat:context-taint", false);
    deps.sendToWindow(TAINT_LINEAGE_EVENT_CHANNEL, deps.brain.getTaintLineageSnapshot());
    deps.sendPresence();
    return { cleared: res.cleared };
  }
  if (deps.attachedClient) {
    const res = await deps.attachedClient
      .call<{ cleared?: boolean }>("chat.clearContextTaint")
      .catch(() => ({ cleared: false }));
    if (res?.cleared) {
      deps.setLatestContextTainted(false);
      deps.sendToWindow("chat:context-taint", false);
      deps.sendToWindow(TAINT_LINEAGE_EVENT_CHANNEL, createCleanTaintLineageSnapshot());
      deps.sendPresence();
    }
    return { cleared: res?.cleared === true };
  }
  return { cleared: false };
}

export function collectDesktopRedactionExtrasHelper(
  daemon: AstraDaemon | null,
  ideBridge: IdeBridgeServer | null,
): Pick<ConfigRedactionSource, "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"> {
  const fromDaemon = daemon?.getRedactionConfigExtras() ?? {};
  const liveIdeBridge =
    ideBridge !== null
      ? {
          ...(fromDaemon.ideBridge ?? {}),
          bearerToken: ideBridge.bearerToken,
          ...(ideBridge.url ? { endpoint: ideBridge.url } : {}),
        }
      : fromDaemon.ideBridge;
  return {
    ...fromDaemon,
    ...(liveIdeBridge ? { ideBridge: liveIdeBridge } : {}),
  };
}

export function refreshPluginSandboxTelemetryHelper(deps: {
  daemon: AstraDaemon | null;
  attachedClient: AttachedDaemonClient | null;
  setLatest: (summary: PluginSandboxPlatformSummary) => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
}): void {
  const target = deps.daemon ?? deps.attachedClient;
  if (!target) return;
  void target
    .getPluginSandboxStatus()
    .then((summary) => {
      deps.setLatest(summary);
      deps.sendToWindow("stage:plugin-sandbox-telemetry", summary);
    })
    .catch(() => undefined);
}

export async function refreshAttachedSnapshotsHelper(deps: {
  attachedClient: AttachedDaemonClient | null;
  config: ConfigStore;
  setAttachedPresence: (presence: AttachedPresenceSnapshot) => void;
  getAttachedPresence: () => AttachedPresenceSnapshot | null;
  setLatestSandbox: (summary: PluginSandboxPlatformSummary) => void;
  syncHandsOffConsumers: (off: boolean) => void;
  sendPresence: () => void;
  rebuildTrayMenu: () => void;
}): Promise<void> {
  const remote = deps.attachedClient;
  if (!remote || !remote.isAttached()) return;
  const [presence, cfg, sandbox] = await Promise.all([
    remote.presenceSnapshot().catch(() => null),
    remote.configShow(false).catch(() => null),
    remote.getPluginSandboxStatus().catch(() => null),
  ]);
  if (cfg) deps.config.applyRemoteSnapshot(cfg);
  if (presence) deps.setAttachedPresence(presence);
  if (sandbox) deps.setLatestSandbox(sandbox);
  deps.syncHandsOffConsumers(
    deps.config.value.handsOff === true || deps.getAttachedPresence()?.handsOff === true,
  );
  deps.sendPresence();
  deps.rebuildTrayMenu();
}

export interface PowerMonitorLike {
  on(event: "suspend" | "resume" | "lock-screen" | "unlock-screen", listener: () => void): unknown;
  removeListener?(
    event: "suspend" | "resume" | "lock-screen" | "unlock-screen",
    listener: () => void,
  ): unknown;
}

export interface BindPowerMonitorContinuityHandoffDeps {
  readonly powerMonitor: PowerMonitorLike;
  readonly getDaemon: () => AstraDaemon | null;
  readonly getAttachedClient: () => AttachedDaemonClient | null;
  readonly isAttachedMode: () => boolean;
  readonly onBeforeEvent?: () => void;
  readonly onPowerSleepOrLock: (reason: string) => void;
  readonly onPowerWakeOrUnlock: () => void;
  /** Returns true when OS screen lock is still active after wake (`resume`). */
  readonly isScreenStillLocked?: () => boolean;
}

export interface PowerMonitorContinuityDispatchers {
  readonly onSuspend: () => void;
  readonly onLockScreen: () => void;
  readonly onResume: () => void;
  readonly onUnlockScreen: () => void;
}

export function createPowerMonitorContinuityDispatchers(
  deps: Omit<BindPowerMonitorContinuityHandoffDeps, "powerMonitor">,
): PowerMonitorContinuityDispatchers {
  const yieldDesktopLease = (reason: string): void => {
    const arbiter = deps.getDaemon()?.getAttentionArbiter();
    if (arbiter) {
      arbiter.onDesktopSuspend({ reason, handoffActiveDesktopLeases: true });
      return;
    }
    const attached = deps.getAttachedClient();
    if (deps.isAttachedMode() && attached) {
      void attached
        .call("continuity.suspend", { reason, handoffActiveDesktopLeases: true })
        .catch(() => undefined);
    }
  };

  const reclaimDesktopLease = (): void => {
    const arbiter = deps.getDaemon()?.getAttentionArbiter();
    if (arbiter) {
      arbiter.onDesktopResume();
      return;
    }
    const attached = deps.getAttachedClient();
    if (deps.isAttachedMode() && attached) {
      void attached.call("continuity.resume", {}).catch(() => undefined);
    }
  };

  let explicitlyLocked = false;
  return {
    onSuspend: (): void => {
      deps.onBeforeEvent?.();
      yieldDesktopLease("system-suspend");
      deps.onPowerSleepOrLock("system-suspend");
    },
    onLockScreen: (): void => {
      explicitlyLocked = true;
      deps.onBeforeEvent?.();
      yieldDesktopLease("screen-locked");
      deps.onPowerSleepOrLock("screen-locked");
    },
    onResume: (): void => {
      deps.onBeforeEvent?.();
      // On Windows/macOS, waking from sleep (`resume`) does not mean the user unlocked the screen.
      if (explicitlyLocked || deps.isScreenStillLocked?.() === true) return;
      reclaimDesktopLease();
      deps.onPowerWakeOrUnlock();
    },
    onUnlockScreen: (): void => {
      explicitlyLocked = false;
      deps.onBeforeEvent?.();
      reclaimDesktopLease();
      deps.onPowerWakeOrUnlock();
    },
  };
}

/**
 * Binds Electron `powerMonitor` suspend/resume & lock/unlock events to the 4-device continuity
 * lease ledger (`AttentionArbiter` / `FourDeviceLeaseLedger`) so desktop yields its active lease
 * cleanly on `suspend` (handing off to unlocked Phone/Watch/Room) and reclaims cleanly on `resume`
 * without duplicate alerts.
 */
export function bindPowerMonitorContinuityHandoff(
  deps: BindPowerMonitorContinuityHandoffDeps,
): { dispose(): void } {
  const { onSuspend, onLockScreen, onResume, onUnlockScreen } =
    createPowerMonitorContinuityDispatchers(deps);

  deps.powerMonitor.on("suspend", onSuspend);
  deps.powerMonitor.on("lock-screen", onLockScreen);
  deps.powerMonitor.on("resume", onResume);
  deps.powerMonitor.on("unlock-screen", onUnlockScreen);

  return {
    dispose(): void {
      deps.powerMonitor.removeListener?.("suspend", onSuspend);
      deps.powerMonitor.removeListener?.("lock-screen", onLockScreen);
      deps.powerMonitor.removeListener?.("resume", onResume);
      deps.powerMonitor.removeListener?.("unlock-screen", onUnlockScreen);
    },
  };
}
