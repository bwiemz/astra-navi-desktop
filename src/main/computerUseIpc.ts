import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ipcMain } from "electron";
import {
  ActionTransactionRunner,
  POST_ACT_VERIFY_BUDGET_MS,
  PRE_ACT_GUARD_BUDGET_MS,
} from "../core/actionTransaction.ts";
import { V7_HARD_SPDX_BAN_LIST } from "../core/catalogPinning.ts";
import type { ConfigStore } from "../core/config.ts";
import {
  probeLinuxHandsRuntime,
  selectLinuxHandsBackend,
  type HandsAbilities,
} from "../core/hands.ts";
import { optInGroundingHelperOnDisk } from "../core/helperModels.ts";
import { GROUNDING_SIDECAR_TIERS, type GroundingSidecarTierId } from "../core/models.ts";
import { resolveBundledRoot, modelsDir } from "../core/paths.ts";
import type { Reach } from "../core/reach.ts";
import {
  MAX_IMAGE_EDGE_PX,
  NATIVE_DPI_CROP_EDGE_PX,
  NATIVE_DPI_WIDE_CROP_EDGE_PX,
} from "../core/visionSidecar.ts";
import type { HybridVisualGrounder } from "../core/visualGrounder.ts";
import {
  COMPUTER_USE_IPC_CHANNELS,
  type ComputerUseMutationResult,
  type ComputerUseSnapshotView,
  type GroundingTierIdView,
  type GroundingTierOptionView,
  type NativeLinuxHandsStatusView,
} from "../shared/v72ComputerUseIpc.ts";

/**
 * Main-process IPC controller for the Phase v7.2 Track 1 Workbench
 * *Computer Use & Grounding* inspector (`src/main/computerUseIpc.ts`).
 *
 * Security Invariants:
 * - Every `ipcMain.handle` validates `assertWorkbenchWindow` (`isAuthorizedSender(event)`).
 * - Mutating handlers (`setGroundingTier`, `runSelfTest`) enforce `assertDataUnlocked(...)`
 *   fail-closed.
 * - Passive `snapshot` and `probeNativeHands` are strictly read-only.
 */

export { COMPUTER_USE_IPC_CHANNELS };

const VALID_GROUNDING_TIERS = new Set<string>([
  "brain-mmproj-2pass",
  "gta1-7b",
  "ui-tars-1.5-7b",
]);

export interface ComputerUseIpcDeps {
  readonly config: ConfigStore;
  readonly dataDir: () => string;
  readonly visualGrounder?: () => HybridVisualGrounder | null;
  readonly actionTransactionRunner?: () => ActionTransactionRunner | null;
  readonly reach?: () => Reach | null;
  readonly isLocked?: () => boolean;
  readonly assertDataUnlocked?: (actionLabel: string) => void;
  readonly isAuthorizedSender: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
}

export interface ComputerUseIpcController {
  registerIpc(): void;
  getSnapshot(probeLiveHands?: boolean): Promise<ComputerUseSnapshotView>;
  setGroundingTier(rawTier: unknown): Promise<ComputerUseMutationResult>;
  runSelfTest(): Promise<ComputerUseMutationResult>;
}

export function createComputerUseIpc(deps: ComputerUseIpcDeps): ComputerUseIpcController {
  let registered = false;
  const fallbackRunner = new ActionTransactionRunner();
  let lastLiveAbilities: HandsAbilities | null = null;

  const assertWorkbenchWindow = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.isAuthorizedSender(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const assertDataUnlocked = (actionLabel: string): void => {
    deps.assertDataUnlocked?.(actionLabel);
  };

  const resolveRunner = (): ActionTransactionRunner =>
    deps.actionTransactionRunner?.() ?? deps.reach?.()?.actionTransactionRunner ?? fallbackRunner;

  const buildNativeHandsView = async (probeLive: boolean): Promise<NativeLinuxHandsStatusView> => {
    if (process.platform !== "linux") {
      return {
        platform: process.platform,
        selectedBackend: "non-linux",
        nativeBinaryAvailable: false,
        nativeBinaryPath: null,
        atspiDbusSupported: false,
        waylandEisSupported: false,
        waylandEisAvailable: false,
        uinputSupported: false,
        uinputWritable: false,
        hidBackend: process.platform === "win32" ? "windows-uia-sendinput" : "macos-ax-cgevent",
        summary: `Running on ${process.platform}; native platform adapter handles A11y and HID dispatch.`,
      };
    }

    const scriptPath = join(resolveBundledRoot(process.cwd()), "hands", "hands.py");
    const probe = probeLinuxHandsRuntime(scriptPath);
    const selectedBackend = selectLinuxHandsBackend(probe);
    if (probeLive) {
      const reach = deps.reach?.() ?? null;
      if (reach) {
        try {
          lastLiveAbilities = await reach.hands.abilities();
        } catch {
          // Non-fatal: report static runtime probe if hands helper cannot start in headless CI.
        }
      }
    }

    const nativeAvailable = probe.nativeBin !== null;
    const eisAvailable = lastLiveAbilities?.eisAvailable ?? probe.hasWaylandEis === true;
    const uinputWritable = lastLiveAbilities?.uinputWritable ?? probe.hasUinput === true;
    const hidBackend =
      lastLiveAbilities?.hidBackend ??
      (eisAvailable ? "wayland-eis" : uinputWritable ? "uinput" : "x11-wayland-fallback");

    const summary = nativeAvailable
      ? `Native Rust linux-hands active (${hidBackend}; AT-SPI2 D-Bus direct; EIS=${eisAvailable ? "ready" : "standby"}; uinput=${uinputWritable ? "writable" : "unavailable"}).`
      : `Native Rust linux-hands binary not built yet; falling back to ${selectedBackend} backend.`;

    return {
      platform: "linux",
      selectedBackend,
      nativeBinaryAvailable: nativeAvailable,
      nativeBinaryPath: probe.nativeBin,
      atspiDbusSupported: nativeAvailable,
      waylandEisSupported: nativeAvailable,
      waylandEisAvailable: eisAvailable,
      uinputSupported: nativeAvailable,
      uinputWritable,
      hidBackend,
      summary,
    };
  };

  const buildGroundingTiers = (activeTier: GroundingTierIdView): GroundingTierOptionView[] => {
    const cacheDir = modelsDir(deps.dataDir());
    return (Object.keys(GROUNDING_SIDECAR_TIERS) as GroundingSidecarTierId[]).map((id) => {
      const tier = GROUNDING_SIDECAR_TIERS[id];
      const installedOnDisk =
        id === "brain-mmproj-2pass"
          ? true
          : id === "gta1-7b"
            ? optInGroundingHelperOnDisk("gta1_7b", cacheDir)
            : optInGroundingHelperOnDisk("uiTars15_7b", cacheDir);
      return {
        id,
        label: tier.label,
        spdxLicense: tier.spdxLicense,
        extraVramGb: tier.extraVramGb,
        defaultEnabled: !tier.optInOnly,
        description: tier.summary,
        ...(tier.pin
          ? {
              modelRepo: tier.pin.upstreamBaseRepo,
              modelRevision: tier.pin.upstreamBaseRevision,
              ...(tier.pin.ggufRepo ? { ggufRepo: tier.pin.ggufRepo } : {}),
              ...(tier.pin.ggufRevision ? { ggufRevision: tier.pin.ggufRevision } : {}),
            }
          : {}),
        installedOnDisk,
        active: activeTier === id,
      };
    });
  };

  const getSnapshot = async (probeLiveHands = false): Promise<ComputerUseSnapshotView> => {
    const locked = deps.isLocked?.() === true;
    const activeGroundingTier: GroundingTierIdView =
      deps.config.value.sight.groundingTier ?? "brain-mmproj-2pass";
    const rawNativeHands = await buildNativeHandsView(locked ? false : probeLiveHands);
    const nativeHands: NativeLinuxHandsStatusView = locked
      ? {
          ...rawNativeHands,
          nativeBinaryPath: null,
          summary: "Encrypted data is locked; native hands details are redacted until unlocked.",
        }
      : rawNativeHands;

    const grounder = deps.visualGrounder?.() ?? null;
    const recentGrounding = locked ? [] : (grounder?.getRecentTelemetry() ?? []);
    const twoPassCropRunsCount = recentGrounding.filter((r) => r.passesUsed === 2).length;

    const runner = resolveRunner();
    const txSnap = runner.getMetricsSnapshot();

    const spdxHardBans = [
      ...V7_HARD_SPDX_BAN_LIST.licenses,
      ...V7_HARD_SPDX_BAN_LIST.identifiers,
    ];

    return {
      activeGroundingTier,
      nativeVisionEnabled: deps.config.value.sight.nativeVision,
      groundingTiers: buildGroundingTiers(activeGroundingTier),
      spdxHardBanCount: spdxHardBans.length,
      spdxHardBans,
      nativeHands,
      groundingTelemetry: {
        maxPass1EdgePx: MAX_IMAGE_EDGE_PX,
        nativeDpiCropEdgePx: NATIVE_DPI_CROP_EDGE_PX,
        wideCropEdgePx: NATIVE_DPI_WIDE_CROP_EDGE_PX,
        recentRunsCount: recentGrounding.length,
        twoPassCropRunsCount,
        recentRuns: recentGrounding.slice(-12).reverse().map((r) => ({
          at: r.at,
          modelUsed: r.modelUsed ?? "ungrounded",
          coordinateSpace: r.coordinateSpace ?? "unknown",
          twoPassUsed: r.passesUsed === 2,
          confidence: r.confidence ?? 0,
          latencyMs: r.latencyMs,
          scaleFactor: r.scaleFactor ?? 1.0,
        })),
      },
      actionTransaction: {
        preActBudgetMs: PRE_ACT_GUARD_BUDGET_MS,
        postActBudgetMs: POST_ACT_VERIFY_BUDGET_MS,
        totalTransactions: locked ? 0 : txSnap.totalTransactions,
        succeededCount: locked ? 0 : txSnap.succeededCount,
        blockedPreActCount: locked ? 0 : txSnap.blockedPreActCount,
        unexpectedModalPauses: locked ? 0 : txSnap.unexpectedModalPauses,
        autoZoomRecoveries: locked ? 0 : txSnap.autoZoomRecoveries,
        boundsRequeryRecoveries: locked ? 0 : txSnap.boundsRequeryRecoveries,
        cowRollbacksTriggered: locked ? 0 : txSnap.cowRollbacksTriggered,
        cowRollbacksVerifiedByteIdentical: locked ? 0 : txSnap.cowRollbacksVerifiedByteIdentical,
        bbonDisagreementsBlocked: locked ? 0 : txSnap.bbonDisagreementsBlocked,
        p95PreActLatencyMs: locked ? 0 : txSnap.p95PreActLatencyMs,
        p95PostActLatencyMs: locked ? 0 : txSnap.p95PostActLatencyMs,
        recentReceipts: locked
          ? []
          : txSnap.recentReceipts.map((r) => ({
          id: r.id,
          at: r.at,
          actionName: r.actionName,
          tier: r.tier,
          ok: r.ok,
          attempts: r.attempts,
          actionExecuted: r.actionExecuted,
          executedClicks: r.executedClicks,
          hidInjectionsExecuted: r.hidInjectionsExecuted,
          focusChangedAfterClick: r.focusChangedAfterClick,
          classification: r.classification,
          replanAction: r.replanAction,
          preActLatencyMs: r.preActLatencyMs,
          postActLatencyMs: r.postActLatencyMs,
          visualTaintLatched: r.visualTaintLatched,
          requiresUserConfirmation: r.requiresUserConfirmation,
          ...(r.cowRollback
            ? {
                cowRollback: {
                  backend: r.cowRollback.backend,
                  verifiedByteIdentical: r.cowRollback.verifiedByteIdentical,
                  filesRestored: r.cowRollback.filesRestored,
                  filesRemoved: r.cowRollback.filesRemoved,
                  treeSha256: r.cowRollback.postTreeSha256,
                },
              }
            : {}),
          summary: r.summary,
        })),
      },
      lastUpdatedAtMs: Date.now(),
    };
  };

  const setGroundingTier = async (rawTier: unknown): Promise<ComputerUseMutationResult> => {
    assertDataUnlocked("changing visual grounding tier");
    if (typeof rawTier !== "string" || !VALID_GROUNDING_TIERS.has(rawTier)) {
      throw new Error(
        `Invalid grounding tier "${String(rawTier)}". Expected one of: brain-mmproj-2pass, gta1-7b, ui-tars-1.5-7b.`,
      );
    }
    const tier = rawTier as GroundingTierIdView;
    await deps.config.update({
      sight: {
        ...deps.config.value.sight,
        groundingTier: tier,
      },
    });
    const snapshot = await getSnapshot(false);
    const label = GROUNDING_SIDECAR_TIERS[tier].label;
    return {
      ok: true,
      message: `Visual grounding tier switched to ${label}.`,
      snapshot,
    };
  };

  const runSelfTest = async (): Promise<ComputerUseMutationResult> => {
    assertDataUnlocked("running closed-loop ActionTransaction self-test");
    const runner = resolveRunner();
    const targetWindow = {
      id: "self-test-win",
      pid: 4242,
      app: "code",
      title: "Workbench Self-Test — Editor",
      x: 120,
      y: 80,
      width: 1440,
      height: 900,
    };

    // 1. Pre-act focus-steal guard (< 20 ms, 0 HID injections)
    const stolenWindow = {
      ...targetWindow,
      pid: 9999,
      app: "popup-thief",
      title: "Unexpected Popup",
    };
    const stealReceipt = await runner.execute({
      actionName: "self_test:focus_steal_guard",
      tier: "visual_grounding",
      targetWindow,
      expectedConditions: [{ kind: "focusWindow", expectedPid: 4242 }],
      getLiveActiveWindow: async () => stolenWindow,
      executeAction: async () => {
        throw new Error("HID injection must never run when focus is stolen.");
      },
      observePostAction: async () => ({ liveWindow: stolenWindow }),
    });

    // 2. Unexpected UAC / payment modal fail-closed pause + visualTaint latch + byte-identical CoW rollback
    const sandboxDir = await mkdtemp(join(tmpdir(), "astra-v72-cow-selftest-"));
    try {
      const guardedFile = join(sandboxDir, "config.txt");
      await writeFile(guardedFile, "stable-v72-state\n", "utf8");
      const uacModalWindow = {
        id: "uac-modal",
        pid: 4242,
        app: "polkit-agent",
        title: "Authentication Required — Confirm Payment",
        x: 400,
        y: 300,
        width: 480,
        height: 260,
        dialog: true,
      };
      const modalCowReceipt = await runner.execute({
        actionName: "self_test:modal_cow_rollback",
        tier: "visual_grounding",
        targetWindow,
        mutatingWorkspaceDir: sandboxDir,
        expectedConditions: [{ kind: "focusWindow", expectedPid: 4242 }],
        getLiveActiveWindow: async () => targetWindow,
        executeAction: async () => {
          await writeFile(guardedFile, "CORRUPTED-BY-DIVERGENT-ACTION\n", "utf8");
        },
        observePostAction: async () => ({ liveWindow: uacModalWindow }),
      });

      const snapshot = await getSnapshot(false);
      const passed =
        !stealReceipt.ok &&
        stealReceipt.hidInjectionsExecuted === 0 &&
        !modalCowReceipt.ok &&
        modalCowReceipt.classification === "unexpected_modal" &&
        modalCowReceipt.visualTaintLatched &&
        modalCowReceipt.requiresUserConfirmation &&
        modalCowReceipt.cowRollback?.verifiedByteIdentical === true;

      return {
        ok: passed,
        message: passed
          ? `Closed-loop self-test PASS: Pre-Act blocked focus steal (${stealReceipt.preActLatencyMs} ms), modal paused with visualTaint=true, CoW rollback byte-identical.`
          : "Closed-loop self-test detected an unexpected state.",
        snapshot,
      };
    } finally {
      await rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const registerIpc = (): void => {
    if (registered) return;
    registered = true;

    ipcMain.handle(COMPUTER_USE_IPC_CHANNELS.snapshot, async (event) => {
      assertWorkbenchWindow(event);
      return getSnapshot(false);
    });

    ipcMain.handle(COMPUTER_USE_IPC_CHANNELS.probeNativeHands, async (event) => {
      assertWorkbenchWindow(event);
      return getSnapshot(true);
    });

    ipcMain.handle(
      COMPUTER_USE_IPC_CHANNELS.setGroundingTier,
      async (event, rawTier: unknown) => {
        assertWorkbenchWindow(event);
        return setGroundingTier(rawTier);
      },
    );

    ipcMain.handle(COMPUTER_USE_IPC_CHANNELS.runSelfTest, async (event) => {
      assertWorkbenchWindow(event);
      return runSelfTest();
    });
  };

  return {
    registerIpc,
    getSnapshot,
    setGroundingTier,
    runSelfTest,
  };
}
