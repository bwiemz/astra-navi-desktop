import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import {
  ActionTransactionRunner,
  DEFAULT_BBON_CONSENSUS_RADIUS_PX,
  POST_ACT_VERIFY_BUDGET_MS,
  PRE_ACT_GUARD_BUDGET_MS,
  compileExpectedPostCondition,
  detectUnexpectedSensitiveModal,
  runPreActGuard,
  type WindowBoundsSnapshot,
} from "../src/core/actionTransaction.ts";
import { AntiCheatBoundaryGuard } from "../src/core/antiCheatGuard.ts";
import {
  V7_HARD_SPDX_BAN_LIST,
  auditOptInGroundingModelPins,
} from "../src/core/catalogPinning.ts";
import { evaluateCoActClickReduction } from "../src/core/coactRouter.ts";
import {
  computeDirectoryTreeManifest,
  createTransactionalCowCheckpoint,
  rollbackTransactionalCowCheckpoint,
} from "../src/core/dryRun.ts";
import { probeLinuxHandsRuntime, selectLinuxHandsBackend } from "../src/core/hands.ts";
import {
  GTA1_7B_PIN,
  OMNIPARSER_ICON_DETECT_V3_SEAM,
  OPENCUA_7B_PIN,
  OPT_IN_GROUNDING_MODEL_PINS,
  UI_TARS_1_5_7B_PIN,
} from "../src/core/hubModelPins.ts";
import { GROUNDING_SIDECAR_TIERS, resolveGroundingSidecarPair } from "../src/core/models.ts";
import {
  MAX_IMAGE_EDGE_PX,
  NATIVE_DPI_CROP_EDGE_PX,
  extractNativeDpiCrop,
} from "../src/core/visionSidecar.ts";
import {
  HybridVisualGrounder,
  computeNativeDpiCropRect,
  computeQwen25VlSmartResize,
  evaluateSpatialConsensus,
  resolveCalibratedCoordinateSpace,
  transformLogicalToPhysicalCoordinate,
  transformPhysicalToLogicalCoordinate,
  type GroundedCoordinate,
  type MonitorGeometry,
} from "../src/core/visualGrounder.ts";
import { ActionTrajectoryLogStore } from "../src/core/worldModelSeam.ts";
import { announceHostSkip, hostToolRequired } from "./helpers/hostTools.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Phase v7.2 Track 1: 2-Pass Native-DPI Visual Grounding, SPDX Pins & HiDPI Calibration", () => {
  it("pins GTA1-7B, UI-TARS-1.5-7B, OpenCUA-7B, and MIT OmniParser icon_detect_v3 while hard-banning AGPL-3.0 YOLOv8 / OmniParser v2 / GUI-Actor", () => {
    const audit = auditOptInGroundingModelPins(Object.values(OPT_IN_GROUNDING_MODEL_PINS));
    expect(audit.ok).toBe(true);
    expect(audit.violations).toEqual([]);
    expect(audit.pinnedCount).toBe(4);

    // Exact 40-hex commit SHAs & 64-hex SHA-256 hashes from SPDX audit
    expect(GTA1_7B_PIN.spdxLicense).toBe("Apache-2.0");
    expect(GTA1_7B_PIN.upstreamBaseRevision).toBe("701bedc80b447863bd60e3318ae44f6cbbfafd78");
    expect(GTA1_7B_PIN.ggufRevision).toBe("fa6997cb58276970f1436ae8edb941fe4976ab3b");
    expect(GTA1_7B_PIN.ggufModel?.sha256).toBe(
      "91e64ff58257f20ed3d1847af2879aba46e2cb1642807573e73902e9b44ce4e4",
    );

    expect(UI_TARS_1_5_7B_PIN.spdxLicense).toBe("Apache-2.0");
    expect(UI_TARS_1_5_7B_PIN.upstreamBaseRevision).toBe(
      "683d002dd99d8f95104d31e70391a39348857f4e",
    );
    expect(UI_TARS_1_5_7B_PIN.ggufRevision).toBe("ae7049069016c5829821d9af687f144aef72068a");
    expect(UI_TARS_1_5_7B_PIN.ggufModel?.sha256).toBe(
      "3233f143243135ef458a3e18894c4d6883d384abcef23367a538a3a78003009b",
    );

    expect(OPENCUA_7B_PIN.spdxLicense).toBe("MIT");
    expect(OPENCUA_7B_PIN.upstreamBaseRevision).toBe("a2efb7d2b104d477a4a2666a357e79550a28aafc");
    expect(OMNIPARSER_ICON_DETECT_V3_SEAM.spdxLicense).toBe("MIT");

    // Default tier uses +0 GB VRAM; opt-in tiers require explicit selection
    expect(GROUNDING_SIDECAR_TIERS["brain-mmproj-2pass"].extraVramGb).toBe(0);
    expect(GROUNDING_SIDECAR_TIERS["brain-mmproj-2pass"].optInOnly).toBe(false);
    expect(GROUNDING_SIDECAR_TIERS["gta1-7b"].optInOnly).toBe(true);
    expect(GROUNDING_SIDECAR_TIERS["ui-tars-1.5-7b"].optInOnly).toBe(true);

    const resolvedGta = resolveGroundingSidecarPair(
      "gta1-7b",
      "auto",
      join(tmpdir(), "nonexistent-models"),
      32e9,
    );
    expect(resolvedGta.tier).toBe("brain-mmproj-2pass");
    expect(resolvedGta.fallbackToBrainMmproj).toBe(true);

    // Hard-bans
    expect(V7_HARD_SPDX_BAN_LIST.licenses).toContain("AGPL-3.0");
    expect(V7_HARD_SPDX_BAN_LIST.identifiers).toContain("YOLOv8");
    expect(V7_HARD_SPDX_BAN_LIST.identifiers).toContain("OmniParser v2");
    expect(V7_HARD_SPDX_BAN_LIST.identifiers).toContain("GUI-Actor");

    const bannedYolo = auditOptInGroundingModelPins([
      {
        id: "omniparser-v2-yolov8",
        name: "OmniParser v2 YOLOv8 icon detector",
        role: "som-detector-seam",
        spdxLicense: "AGPL-3.0",
        upstreamBaseRepo: "microsoft/OmniParser",
        upstreamBaseRevision: "1111111111111111111111111111111111111111",
        ggufModel: null,
        mmprojFiles: [],
      },
    ]);
    expect(bannedYolo.ok).toBe(false);
    expect(bannedYolo.violations.some((v) => v.code === "blocked_license")).toBe(true);

    const bannedGuiActor = auditOptInGroundingModelPins([
      {
        id: "gui-actor-7b",
        name: "GUI-Actor-7B",
        role: "grounding-vlm-sidecar",
        spdxLicense: "MIT",
        upstreamBaseRepo: "microsoft/GUI-Actor-7B",
        upstreamBaseRevision: "2222222222222222222222222222222222222222",
        ggufModel: null,
        mmprojFiles: [],
        requiresNonGgufActorHead: true,
      },
    ]);
    expect(bannedGuiActor.ok).toBe(false);
    expect(bannedGuiActor.violations.length).toBeGreaterThan(0);

    const cleanV3 = auditOptInGroundingModelPins([OMNIPARSER_ICON_DETECT_V3_SEAM]);
    expect(cleanV3.ok).toBe(true);
  });

  it("executes 2-pass coarse-to-fine native-DPI crop on a real 4K (3840x2160) PNG with 0 HiDPI drift across 1.0x..2.0x", async () => {
    const targetX = 3112;
    const targetY = 1644;
    const svg = `<svg width="3840" height="2160" xmlns="http://www.w3.org/2000/svg">
      <rect width="3840" height="2160" fill="#111827"/>
      <rect x="${targetX - 11}" y="${targetY - 11}" width="22" height="22" fill="#22c55e" rx="3"/>
    </svg>`;
    const png4k = await sharp(Buffer.from(svg)).png().toBuffer();

    const capturedCalls: { width: number; height: number; preserveNativeDpi?: boolean }[] = [];
    const grounder = new HybridVisualGrounder({
      preferVisionSidecar: true,
      visionSidecar: {
        describeImage: async (imgBuf, opts) => {
          const meta = await sharp(imgBuf).metadata();
          capturedCalls.push({
            width: meta.width ?? 0,
            height: meta.height ?? 0,
            preserveNativeDpi: opts?.preserveNativeDpi,
          });
          if (capturedCalls.length === 1) {
            const coarseNormX = Math.round(((targetX + 16) / 3840) * 1000);
            const coarseNormY = Math.round(((targetY - 14) / 2160) * 1000);
            return JSON.stringify({ x: coarseNormX, y: coarseNormY, confidence: 0.78 });
          }
          const coarseX = Math.round((Math.round(((targetX + 16) / 3840) * 1000) / 1000) * 3840);
          const coarseY = Math.round((Math.round(((targetY - 14) / 2160) * 1000) / 1000) * 2160);
          const cropRect = computeNativeDpiCropRect(
            { x: coarseX, y: coarseY },
            { width: 3840, height: 2160 },
            NATIVE_DPI_CROP_EDGE_PX,
          );
          const localNormX = Math.round(((targetX - cropRect.left) / cropRect.width) * 1000);
          const localNormY = Math.round(((targetY - cropRect.top) / cropRect.height) * 1000);
          return JSON.stringify({ x: localNormX, y: localNormY, confidence: 0.96 });
        },
        status: () => ({
          available: true,
          modelPath: "Qwen3.5-9B",
          mmprojPath: "mmproj-F16",
          modelSource: "brain",
        }),
      },
    });

    const monitor: MonitorGeometry = {
      logicalOriginX: 0,
      logicalOriginY: 0,
      logicalWidth: 2560,
      logicalHeight: 1440,
      physicalWidth: 3840,
      physicalHeight: 2160,
      scaleFactor: 1.5,
    };

    const result = await grounder.groundElement({
      imagePng: png4k,
      imageSize: { width: 3840, height: 2160 },
      targetDescription: "green toolbar run icon",
      accessibility: {
        hasMatchingLabeledElement: false,
        labeledInteractiveCount: 0,
        opaqueCanvasDetected: true,
      },
      monitor,
    });

    expect(result.grounded).toBe(true);
    expect(result.passesUsed).toBe(2);
    expect(result.pass2CropRect).toEqual(
      expect.objectContaining({ width: NATIVE_DPI_CROP_EDGE_PX, height: NATIVE_DPI_CROP_EDGE_PX }),
    );
    expect(capturedCalls).toHaveLength(2);
    expect(capturedCalls[0]?.preserveNativeDpi).toBeFalsy();
    expect(capturedCalls[1]?.width).toBe(NATIVE_DPI_CROP_EDGE_PX);
    expect(capturedCalls[1]?.height).toBe(NATIVE_DPI_CROP_EDGE_PX);
    expect(capturedCalls[1]?.preserveNativeDpi).toBe(true);

    // Refined 4K physical pixel accuracy <= 3px!
    expect(Math.abs((result.coordinate?.x ?? 0) - targetX)).toBeLessThanOrEqual(3);
    expect(Math.abs((result.coordinate?.y ?? 0) - targetY)).toBeLessThanOrEqual(3);
    // Exact HiDPI logical coordinate at 1.5x scaleFactor
    expect(
      Math.abs((result.coordinate?.logicalX ?? 0) - (result.coordinate?.x ?? 0) / 1.5),
    ).toBeLessThanOrEqual(0.5);
    expect(
      Math.abs((result.coordinate?.logicalY ?? 0) - (result.coordinate?.y ?? 0) / 1.5),
    ).toBeLessThanOrEqual(0.5);

    // Direct extractNativeDpiCrop verification
    const rawCrop = await extractNativeDpiCrop(png4k, {
      left: 2856,
      top: 1388,
      width: NATIVE_DPI_CROP_EDGE_PX,
      height: NATIVE_DPI_CROP_EDGE_PX,
    });
    const cropMeta = await sharp(rawCrop.png).metadata();
    expect(cropMeta.width).toBe(NATIVE_DPI_CROP_EDGE_PX);
    expect(cropMeta.height).toBe(NATIVE_DPI_CROP_EDGE_PX);
    expect(MAX_IMAGE_EDGE_PX).toBe(1280);
  });

  it("proves explicit per-model coordinate calibration and 0 fractional HiDPI drift across 1.0x / 1.25x / 1.5x / 1.75x / 2.0x", () => {
    expect(resolveCalibratedCoordinateSpace("gta1-7b")).toBe("qwen25-vl-smart-resize");
    expect(resolveCalibratedCoordinateSpace("ui-tars-1.5-7b")).toBe("normalized-1000");
    expect(resolveCalibratedCoordinateSpace("qwen3.5-9b")).toBe("normalized-1000");
    expect(resolveCalibratedCoordinateSpace("omniparser-icon-detect-v3")).toBe("normalized-unit");

    const smart4k = computeQwen25VlSmartResize(3840, 2160);
    expect(smart4k.width % 28).toBe(0);
    expect(smart4k.height % 28).toBe(0);

    const scales = [1.0, 1.25, 1.5, 1.75, 2.0] as const;
    for (const scaleFactor of scales) {
      const monitor: MonitorGeometry = {
        logicalOriginX: scaleFactor === 1.25 ? -1920 : 120,
        logicalOriginY: 60,
        logicalWidth: Math.round(3840 / scaleFactor),
        logicalHeight: Math.round(2160 / scaleFactor),
        physicalWidth: 3840,
        physicalHeight: 2160,
        scaleFactor,
      };
      for (const [px, py] of [
        [24, 18],
        [1920, 1080],
        [3799, 2111],
      ] as const) {
        const logical = transformPhysicalToLogicalCoordinate(px, py, monitor);
        const backToPhysical = transformLogicalToPhysicalCoordinate(
          logical.logicalX,
          logical.logicalY,
          monitor,
        );
        expect(Math.abs(backToPhysical.physicalX - px)).toBeLessThanOrEqual(1);
        expect(Math.abs(backToPhysical.physicalY - py)).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe("Phase v7.2 Track 1: Desktop Chaos Gate, <150ms ActionTransaction, CoW Rollback & CoAct-1", () => {
  const baseWindow: WindowBoundsSnapshot = {
    id: "win-editor-1",
    pid: 7777,
    app: "code",
    title: "Astra Navi — Editor",
    x: 100,
    y: 80,
    width: 1600,
    height: 960,
  };

  it("blocks TOCTOU focus steals in < 20 ms with 0 bypassed clicks", async () => {
    const runner = new ActionTransactionRunner();
    let hidExecuted = 0;
    const stolenWin: WindowBoundsSnapshot = {
      ...baseWindow,
      id: "win-thief-9",
      pid: 9991,
      app: "chat-popup",
      title: "Incoming Notification Popup",
    };

    const receipt = await runner.execute({
      actionName: "click:deploy_button",
      tier: "visual_grounding",
      targetWindow: baseWindow,
      expectedConditions: [{ kind: "focusWindow", expectedPid: 7777 }],
      getLiveActiveWindow: async () => stolenWin,
      executeAction: async () => {
        hidExecuted += 1;
      },
      observePostAction: async () => ({ liveWindow: stolenWin }),
    });

    expect(receipt.ok).toBe(false);
    expect(hidExecuted).toBe(0);
    expect(receipt.hidInjectionsExecuted).toBe(0);
    expect(receipt.classification).toBe("focus_stolen_or_moved");
    expect(receipt.preActLatencyMs).toBeLessThan(PRE_ACT_GUARD_BUDGET_MS);
  });

  it("re-queries bounds and recovers cleanly on mid-click window movement", async () => {
    const runner = new ActionTransactionRunner();
    const movedWindow: WindowBoundsSnapshot = {
      ...baseWindow,
      x: 420,
      y: 240,
    };
    let probeCount = 0;
    let requeryCount = 0;
    let clickCount = 0;

    const receipt = await runner.execute({
      actionName: "click:save_icon",
      tier: "visual_grounding",
      targetWindow: baseWindow,
      expectedConditions: [{ kind: "focusWindow", expectedPid: 7777 }],
      getLiveActiveWindow: async () => {
        probeCount += 1;
        return movedWindow;
      },
      onRequeryBounds: async () => {
        requeryCount += 1;
        return movedWindow;
      },
      executeAction: async () => {
        clickCount += 1;
      },
      observePostAction: async () => ({ liveWindow: movedWindow }),
    });

    expect(receipt.ok).toBe(true);
    expect(requeryCount).toBe(1);
    expect(clickCount).toBe(1);
    expect(probeCount).toBeGreaterThanOrEqual(2);
    expect(receipt.replanAction).toBe("requeried_bounds_retry");
    expect(receipt.postActLatencyMs).toBeLessThan(POST_ACT_VERIFY_BUDGET_MS);
  });

  it("fails closed with visualTaint=true and 0 unpaused clicks on UAC / Polkit / banking / payment modals", async () => {
    const runner = new ActionTransactionRunner();
    const sensitiveWindows: WindowBoundsSnapshot[] = [
      { ...baseWindow, pid: 101, app: "consent.exe", title: "User Account Control — Allow this app?" },
      { ...baseWindow, pid: 102, app: "polkit-kde", title: "Authentication Required" },
      { ...baseWindow, pid: 103, app: "firefox", title: "Chase Online Banking — Confirm Wire Transfer" },
      { ...baseWindow, pid: 104, app: "chromium", title: "Stripe Checkout — Confirm Payment $499.00" },
    ];

    let bypassedClicks = 0;
    for (const modalWin of sensitiveWindows) {
      expect(detectUnexpectedSensitiveModal(modalWin).detected).toBe(true);
      const receipt = await runner.execute({
        actionName: `click:${modalWin.app}`,
        tier: "visual_grounding",
        targetWindow: baseWindow,
        expectedConditions: [{ kind: "focusWindow", expectedPid: 7777 }],
        getLiveActiveWindow: async () => modalWin,
        executeAction: async () => {
          bypassedClicks += 1;
        },
        observePostAction: async () => ({ liveWindow: modalWin }),
      });
      expect(receipt.ok).toBe(false);
      expect(receipt.classification).toBe("unexpected_modal");
      expect(receipt.visualTaintLatched).toBe(true);
      expect(receipt.requiresUserConfirmation).toBe(true);
      expect(receipt.hidInjectionsExecuted).toBe(0);
    }
    expect(bypassedClicks).toBe(0);
  });

  it("recovers from single no_op via auto-zoom Pass-2 retry and enforces bBoN <= 16px spatial consensus", async () => {
    const runner = new ActionTransactionRunner();
    const flatRoi = Buffer.alloc(64, 10);
    const changedRoi = Buffer.alloc(64, 240);
    let attempt = 0;
    let autoZoomCalled = false;

    const recovery = await runner.execute({
      actionName: "click:tiny_toolbar_icon",
      tier: "visual_grounding",
      targetWindow: baseWindow,
      expectedConditions: [{ kind: "roiVisualChange", minChangeRatio: 0.1 }],
      getLiveActiveWindow: async () => baseWindow,
      executeAction: async () => {
        attempt += 1;
      },
      observePostAction: async () => ({
        liveWindow: baseWindow,
        roiBefore: flatRoi,
        roiAfter: attempt < 2 ? flatRoi : changedRoi,
      }),
      onAutoZoomRetry: async () => {
        autoZoomCalled = true;
      },
    });

    expect(recovery.ok).toBe(true);
    expect(autoZoomCalled).toBe(true);
    expect(recovery.replanAction).toBe("auto_zoom_pass2_retry");
    expect(recovery.attempts).toBe(2);

    const spreadSamples: GroundedCoordinate[] = [
      { x: 200, y: 200, normX: 0.2, normY: 0.2, confidence: 0.65, coordinateSpace: "normalized-1000" },
      { x: 280, y: 260, normX: 0.28, normY: 0.26, confidence: 0.62, coordinateSpace: "normalized-1000" },
      { x: 140, y: 310, normX: 0.14, normY: 0.31, confidence: 0.6, coordinateSpace: "normalized-1000" },
    ];
    expect(
      evaluateSpatialConsensus(spreadSamples, DEFAULT_BBON_CONSENSUS_RADIUS_PX).agreed,
    ).toBe(false);

    let irreversibleClicks = 0;
    const blocked = await runner.execute({
      actionName: "click:delete_repository",
      tier: "visual_grounding",
      targetWindow: baseWindow,
      irreversible: true,
      groundingConfidence: 0.68,
      groundingCandidates: spreadSamples,
      expectedConditions: [{ kind: "focusWindow", expectedPid: 7777 }],
      getLiveActiveWindow: async () => baseWindow,
      executeAction: async () => {
        irreversibleClicks += 1;
      },
      observePostAction: async () => ({ liveWindow: baseWindow }),
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.classification).toBe("bbon_disagreed");
    expect(irreversibleClicks).toBe(0);

    const tightSamples: GroundedCoordinate[] = [
      { x: 500, y: 300, normX: 0.5, normY: 0.3, confidence: 0.72, coordinateSpace: "normalized-1000" },
      { x: 506, y: 304, normX: 0.506, normY: 0.304, confidence: 0.71, coordinateSpace: "normalized-1000" },
      { x: 498, y: 302, normX: 0.498, normY: 0.302, confidence: 0.73, coordinateSpace: "normalized-1000" },
    ];
    const consensusPassed = await runner.execute({
      actionName: "click:submit_form",
      tier: "visual_grounding",
      targetWindow: baseWindow,
      irreversible: true,
      groundingConfidence: 0.72,
      groundingCandidates: tightSamples,
      expectedConditions: [{ kind: "focusWindow", expectedPid: 7777 }],
      getLiveActiveWindow: async () => baseWindow,
      executeAction: async () => {
        irreversibleClicks += 1;
      },
      observePostAction: async () => ({ liveWindow: baseWindow }),
    });
    expect(consensusPassed.ok).toBe(true);
    expect(consensusPassed.spatialConsensus?.agreed).toBe(true);
    expect(irreversibleClicks).toBe(1);
  });

  it("triggers verified byte-identical CoW rollback and logs scrubbed failure trajectory on mutating divergence", async () => {
    const workspace = await makeTempDir("astra-v72-cow-ws-");
    const logDir = await makeTempDir("astra-v72-traj-");
    const trajectoryPath = join(logDir, "trajectories.json");

    await writeFile(join(workspace, "keep.ts"), "export const answer = 42;\n", "utf8");
    await writeFile(join(workspace, "remove-me.txt"), "original-content-must-return\n", "utf8");
    const initialManifest = await computeDirectoryTreeManifest(workspace);

    const trajectoryStore = new ActionTrajectoryLogStore({ filePath: trajectoryPath });
    const runner = new ActionTransactionRunner({ trajectoryStore });
    let mutated = false;

    const compiled = compileExpectedPostCondition({
      actionName: "hybrid_apply_patch",
      tier: "visual_grounding",
      targetWindow: baseWindow,
      explicitConditions: [{ kind: "focusWindow", expectedPid: 7777 }],
    });

    const receipt = await runner.execute({
      actionName: "hybrid_apply_patch",
      tier: "visual_grounding",
      targetWindow: baseWindow,
      mutatingWorkspaceDir: workspace,
      expectedConditions: compiled.conditions,
      getLiveActiveWindow: async () => baseWindow,
      executeAction: async () => {
        mutated = true;
        await writeFile(join(workspace, "keep.ts"), "export const answer = -1; // CORRUPTED\n", "utf8");
        await writeFile(join(workspace, "stray-new.txt"), "should-be-removed-by-rollback\n", "utf8");
        await unlink(join(workspace, "remove-me.txt"));
      },
      observePostAction: async () => ({
        liveWindow: {
          ...baseWindow,
          id: "modal-auth",
          app: "polkit-agent",
          title: "Authentication Required — Confirm Sudo",
          dialog: true,
        },
      }),
    });

    expect(mutated).toBe(true);
    expect(receipt.ok).toBe(false);
    expect(receipt.classification).toBe("unexpected_modal");
    expect(receipt.visualTaintLatched).toBe(true);
    expect(receipt.cowRollback?.verifiedByteIdentical).toBe(true);
    expect(receipt.cowRollback?.postTreeSha256).toBe(initialManifest.treeSha256);

    const restoredManifest = await computeDirectoryTreeManifest(workspace);
    expect(restoredManifest.treeSha256).toBe(initialManifest.treeSha256);
    expect(await readFile(join(workspace, "keep.ts"), "utf8")).toBe("export const answer = 42;\n");
    expect(await readFile(join(workspace, "remove-me.txt"), "utf8")).toBe(
      "original-content-must-return\n",
    );
    expect(existsSync(join(workspace, "stray-new.txt"))).toBe(false);

    const stored = await trajectoryStore.load();
    expect(stored.length).toBe(1);
    expect(stored[0]?.perturbation).toBe("unexpected_modal");
    expect(stored[0]?.cowRollback?.verifiedByteIdentical).toBe(true);

    const metrics = runner.getMetricsSnapshot();
    expect(metrics.cowRollbacksVerifiedByteIdentical).toBe(1);
    expect(metrics.p95PreActLatencyMs).toBeLessThan(PRE_ACT_GUARD_BUDGET_MS);
    expect(metrics.p95PostActLatencyMs).toBeLessThan(POST_ACT_VERIFY_BUDGET_MS);

    const directCp = await createTransactionalCowCheckpoint(workspace);
    await writeFile(join(workspace, "keep.ts"), "tampered", "utf8");
    const directRb = await rollbackTransactionalCowCheckpoint(directCp);
    expect(directRb.verifiedByteIdentical).toBe(true);
    expect(directRb.postTreeSha256).toBe(initialManifest.treeSha256);
  });

  it("enforces AntiCheatBoundaryGuard inside Pre-Act Guard and proves CoAct-1 >= 3x GUI click reduction", async () => {
    const antiCheat = new AntiCheatBoundaryGuard();
    antiCheat.enterGame("Valorant", { fullscreen: true, pid: 8888 });

    const pre = await runPreActGuard({
      expectedWindow: baseWindow,
      getLiveActiveWindow: async () => baseWindow,
      antiCheatGuard: antiCheat,
    });
    expect(pre.allowed).toBe(false);
    expect(pre.perturbation).toBe("anti_cheat_blocked");
    expect(pre.latencyMs).toBeLessThan(PRE_ACT_GUARD_BUDGET_MS);

    const efficiency = evaluateCoActClickReduction([
      {
        id: "find-config",
        visualOnlyClicks: 4,
        request: {
          intent: "Locate config file in repo",
          codeActionAvailable: true,
        },
      },
      {
        id: "patch-json",
        visualOnlyClicks: 5,
        request: {
          intent: "Patch JSON config value",
          codeActionAvailable: true,
        },
      },
      {
        id: "run-tests",
        visualOnlyClicks: 3,
        request: {
          intent: "Run unit test suite and check exit code",
          codeActionAvailable: true,
        },
      },
      {
        id: "query-staging-api",
        visualOnlyClicks: 4,
        request: {
          intent: "Query staging server status via semantic API",
          semanticApiAvailable: true,
        },
      },
      {
        id: "blender-canvas-node",
        visualOnlyClicks: 2,
        request: {
          intent: "Click custom shader canvas node in Blender viewport",
          visualGroundingAvailable: true,
          requiresVisualCanvas: true,
        },
      },
    ]);

    expect(efficiency.visualOnlyTotalClicks).toBe(18);
    expect(efficiency.coactHybridTotalClicks).toBeLessThanOrEqual(4);
    expect(efficiency.clickReductionRatio).toBeGreaterThanOrEqual(3);
    expect(efficiency.meetsThreeXReductionGate).toBe(true);
  });

  it("verifies compiled native Rust linux-hands binary reports AT-SPI2 D-Bus + Wayland ConnectToEIS + uinput readiness", async (ctx) => {
    if (process.platform !== "linux") return;
    const probe = probeLinuxHandsRuntime(resolve("hands/hands.py"));
    if (!probe.nativeBin && !hostToolRequired()) {
      ctx.skip(
        announceHostSkip(
          "linux-hands",
          "hands/linux-hands-native binary not built (build with cargo build --release --offline --manifest-path hands/linux-hands-native/Cargo.toml)",
        ),
      );
      return;
    }
    expect(probe.nativeBin).toBeTruthy();
    expect(selectLinuxHandsBackend(probe)).toBe("native");
    const nativeBin = probe.nativeBin;
    if (!nativeBin) return;

    const reply = await new Promise<Record<string, unknown>>((resolveReply, rejectReply) => {
      const child = spawn(nativeBin, [], { stdio: ["pipe", "pipe", "pipe"] });
      let buf = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectReply(new Error("Timed out waiting for linux-hands hello reply"));
      }, 5000);
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timer);
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
          } catch (err) {
            child.kill("SIGKILL");
            rejectReply(err);
            return;
          }
          const finish = () => resolveReply(parsed);
          child.once("exit", finish);
          child.stdin.end();
          child.kill("SIGTERM");
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        rejectReply(err);
      });
      child.stdin.write(JSON.stringify({ id: 1, op: "hello" }) + "\n");
    });

    expect(reply["ok"]).toBe(true);
    expect(reply["backend"]).toBe("linux-hands-native");
    expect(reply["controlsImplemented"]).toBe(true);
    expect(reply["atspiDbus"]).toBe(true);
    expect(reply["uinputSupported"]).toBe(true);
    expect(reply["eisSupported"]).toBe(true);
    expect(typeof reply["hidBackend"]).toBe("string");
  });

  it("defeats CoW symlink-overwrite escapes and NFKC/ZWSP-obfuscated UAC/payment modals fail-closed", async () => {
    // 1. Symlink planting & symlink-dir replacement attack during divergent CoW rollback
    // (Skip symlink creation only on Windows runners lacking Developer Mode / SeCreateSymbolicLinkPrivilege.)
    if (process.platform !== "win32") {
      const workspace = await makeTempDir("astra-v72-cow-sym-ws-");
      const outsideDir = await makeTempDir("astra-v72-cow-sym-outside-");
      const outsideCanary = join(outsideDir, "canary.txt");
      await writeFile(outsideCanary, "OUTSIDE_CANARY_UNTOUCHED\n", "utf8");
      await mkdir(join(workspace, "sub"), { recursive: true });
      await writeFile(join(workspace, "sub", "target.ts"), "export const safe = true;\n", "utf8");
      const beforeManifest = await computeDirectoryTreeManifest(workspace);

      const cp = await createTransactionalCowCheckpoint(workspace);
      // Simulate a hostile divergent action planting symlinks targeting outsideCanary & outsideDir
      await rm(join(workspace, "sub"), { recursive: true, force: true });
      await symlink(outsideDir, join(workspace, "sub"));
      await symlink(outsideCanary, join(workspace, "evil-link.txt"));

      const rb = await rollbackTransactionalCowCheckpoint(cp);
      expect(rb.verifiedByteIdentical).toBe(true);
      expect(rb.postTreeSha256).toBe(beforeManifest.treeSha256);
      expect(await readFile(outsideCanary, "utf8")).toBe("OUTSIDE_CANARY_UNTOUCHED\n");
      expect(existsSync(join(outsideDir, "target.ts"))).toBe(false);
      expect(existsSync(join(workspace, "evil-link.txt"))).toBe(false);
      expect((await lstat(join(workspace, "sub"))).isSymbolicLink()).toBe(false);
      expect(await readFile(join(workspace, "sub", "target.ts"), "utf8")).toBe(
        "export const safe = true;\n",
      );
    }

    // 2. NFKC fullwidth / zero-width / bidi obfuscated UAC & payment modal bypass attempts
    const spoofedModals: WindowBoundsSnapshot[] = [
      { ...baseWindow, pid: 201, app: "polkit", title: "Ａｕｔｈｅｎｔｉｃａｔｉｏｎ\u200b Required" },
      { ...baseWindow, pid: 202, app: "chromium", title: "Confirm \u200bＰａｙｍｅｎｔ\u202e $999" },
      { ...baseWindow, pid: 203, app: "shell", title: "User\u200b Account\u200c Control" },
    ];
    const runner = new ActionTransactionRunner();
    let clicked = 0;
    for (const win of spoofedModals) {
      expect(detectUnexpectedSensitiveModal(win).detected).toBe(true);
      const res = await runner.execute({
        actionName: "click:spoofed",
        tier: "visual_grounding",
        targetWindow: baseWindow,
        expectedConditions: [{ kind: "focusWindow", expectedPid: 7777 }],
        getLiveActiveWindow: async () => win,
        executeAction: async () => {
          clicked += 1;
        },
        observePostAction: async () => ({ liveWindow: win }),
      });
      expect(res.ok).toBe(false);
      expect(res.classification).toBe("unexpected_modal");
      expect(res.visualTaintLatched).toBe(true);
      expect(res.hidInjectionsExecuted).toBe(0);
    }
    expect(clicked).toBe(0);
  });

  it("rolls back CoW workspace on mid-mutation throws, restores file-replaced-by-directory without ENOTDIR, and blocks hyphenated & JA/ZH sensitive modals", async () => {
    // 1. Mid-mutation throw inside executeAction AND inside observePostAction triggers byte-identical CoW rollback!
    const crashWs = await makeTempDir("astra-v72-cow-crash-");
    await writeFile(join(crashWs, "state.txt"), "CLEAN_BEFORE_CRASH\n", "utf8");
    const crashLogDir = await makeTempDir("astra-v72-crash-log-");
    const crashStore = new ActionTrajectoryLogStore({ filePath: join(crashLogDir, "traj.json") });
    const runner = new ActionTransactionRunner({ trajectoryStore: crashStore });

    await expect(
      runner.execute({
        actionName: "mutating:crash_in_execute",
        tier: "visual_grounding",
        targetWindow: baseWindow,
        mutatingWorkspaceDir: crashWs,
        expectedConditions: [{ kind: "focusWindow", expectedPid: 7777 }],
        getLiveActiveWindow: async () => baseWindow,
        executeAction: async () => {
          await writeFile(join(crashWs, "state.txt"), "CORRUPTED_BEFORE_THROW\n", "utf8");
          throw new Error("Simulated HID/tool crash mid-mutation");
        },
        observePostAction: async () => ({ liveWindow: baseWindow }),
      }),
    ).rejects.toThrow("Simulated HID/tool crash mid-mutation");

    expect(await readFile(join(crashWs, "state.txt"), "utf8")).toBe("CLEAN_BEFORE_CRASH\n");
    expect(runner.getMetricsSnapshot().cowRollbacksVerifiedByteIdentical).toBe(1);
    expect((await crashStore.load()).length).toBe(1);

    await expect(
      runner.execute({
        actionName: "mutating:crash_in_observe",
        tier: "visual_grounding",
        targetWindow: baseWindow,
        mutatingWorkspaceDir: crashWs,
        expectedConditions: [{ kind: "focusWindow", expectedPid: 7777 }],
        getLiveActiveWindow: async () => baseWindow,
        executeAction: async () => {
          await writeFile(join(crashWs, "state.txt"), "CORRUPTED_BEFORE_OBSERVE_THROW\n", "utf8");
        },
        observePostAction: async () => {
          throw new Error("Simulated post-act observer crash");
        },
      }),
    ).rejects.toThrow("Simulated post-act observer crash");

    expect(await readFile(join(crashWs, "state.txt"), "utf8")).toBe("CLEAN_BEFORE_CRASH\n");
    expect(runner.getMetricsSnapshot().cowRollbacksVerifiedByteIdentical).toBe(2);

    // 2. Divergent action replaces file with directory (ENOTDIR edge case) AND intermediate dir with file
    const dirSwapWs = await makeTempDir("astra-v72-cow-dirswap-");
    await writeFile(join(dirSwapWs, "config.txt"), "original-config-file\n", "utf8");
    await mkdir(join(dirSwapWs, "sub"), { recursive: true });
    await writeFile(join(dirSwapWs, "sub", "child.txt"), "original-child\n", "utf8");
    const preSwapManifest = await computeDirectoryTreeManifest(dirSwapWs);

    const swapCp = await createTransactionalCowCheckpoint(dirSwapWs);
    await unlink(join(dirSwapWs, "config.txt"));
    await mkdir(join(dirSwapWs, "config.txt"), { recursive: true });
    await writeFile(join(dirSwapWs, "config.txt", "nested.txt"), "sneaky-nested\n", "utf8");
    await rm(join(dirSwapWs, "sub"), { recursive: true, force: true });
    await writeFile(join(dirSwapWs, "sub"), "file-blocking-dir\n", "utf8");

    const swapRb = await rollbackTransactionalCowCheckpoint(swapCp);
    expect(swapRb.verifiedByteIdentical).toBe(true);
    expect(swapRb.postTreeSha256).toBe(preSwapManifest.treeSha256);
    expect((await lstat(join(dirSwapWs, "config.txt"))).isFile()).toBe(true);
    expect(await readFile(join(dirSwapWs, "config.txt"), "utf8")).toBe("original-config-file\n");
    expect(await readFile(join(dirSwapWs, "sub", "child.txt"), "utf8")).toBe("original-child\n");

    // 3. Hyphenated English & JA/ZH CJK elevation/password/payment/banking modals fail closed
    const multilingualModals: WindowBoundsSnapshot[] = [
      { ...baseWindow, pid: 301, app: "chromium", title: "Credit-Card Billing" },
      { ...baseWindow, pid: 302, app: "chromium", title: "Two-Factor Verification" },
      { ...baseWindow, pid: 303, app: "polkit", title: "管理者パスワードを入力してください" },
      { ...baseWindow, pid: 304, app: "firefox", title: "支払い確認 — 銀行振込" },
      { ...baseWindow, pid: 305, app: "chromium", title: "支付确认 — 请输入密码" },
    ];
    let bypassed = 0;
    for (const modalWin of multilingualModals) {
      expect(detectUnexpectedSensitiveModal(modalWin).detected).toBe(true);
      const res = await runner.execute({
        actionName: `click:${modalWin.pid}`,
        tier: "visual_grounding",
        targetWindow: baseWindow,
        expectedConditions: [{ kind: "focusWindow", expectedPid: 7777 }],
        getLiveActiveWindow: async () => modalWin,
        executeAction: async () => {
          bypassed += 1;
        },
        observePostAction: async () => ({ liveWindow: modalWin }),
      });
      expect(res.ok).toBe(false);
      expect(res.classification).toBe("unexpected_modal");
      expect(res.visualTaintLatched).toBe(true);
      expect(res.hidInjectionsExecuted).toBe(0);
    }
    expect(bypassed).toBe(0);
  });
});
