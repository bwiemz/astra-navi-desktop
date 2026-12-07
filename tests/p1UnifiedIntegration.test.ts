import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deriveAttentionState } from "../src/core/attention.ts";
import {
  assertSupportBundleSafe,
  buildRedactedSupportBundle,
  collectConfigRedactionLists,
  formatSupportBundleJson,
} from "../src/core/supportBundle.ts";
import { classifyUserVocalTone } from "../src/core/voice/expressiveAudio.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

describe("Phase 1 unified daemon integration glue", () => {
  it("wires shared OsContextEventBus, CallHushingMonitor, AttentionArbiter, HandoffContinuity, sealed Rituals & OpenLoops, IDE bridge redaction, semantic bridges, and community .anpack quarantine", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-p1-unified-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const focusCompanyTransitions: boolean[] = [];
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: workspaceDir,
      encryptionPassphrase: "p1-unified-integration-passphrase",
      startIpcServer: false,
      skipBackgroundTimers: true,
      enableIdeBridge: true,
      uiBridge: {
        onFocusCompanyMode: (active) => {
          focusCompanyTransitions.push(active);
        },
      },
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    // 1. Shared OsContextEventBus + CallHushingMonitor + AttentionArbiter + HandoffContinuity
    const bus = daemon.getOsEventBus();
    const callHushing = daemon.getCallHushingMonitor();
    const arbiter = daemon.getAttentionArbiter();
    const handoff = daemon.getHandoffContinuity();
    expect(bus).not.toBeNull();
    expect(callHushing).not.toBeNull();
    expect(arbiter).not.toBeNull();
    expect(handoff).not.toBeNull();

    // Feeding native media voice-call telemetry updates CallHushingMonitor -> OsContextEventBus -> AttentionArbiter
    const t0 = Date.now();
    daemon.ingestNativeMediaState({
      micActive: true,
      micActiveClients: [{ app: "discord", pid: 4242, streamName: "Discord Voice" }],
      source: "pipewire",
    });
    expect(callHushing?.getState().phase).toBe("pending-hush");
    callHushing?.ingestNativeFrame({
      source: "pipewire",
      micActive: true,
      micActiveClients: [
        { appName: "Discord", binary: "discord", pid: 4242, source: "pipewire" },
      ],
      timestampMs: t0 + 1_000,
    });
    expect(callHushing?.getState().active).toBe(true);
    expect(bus?.current().micCaptureActive).toBe(true);
    if (bus) {
      const signals = bus.toAttentionSignals();
      expect(signals.inMeeting).toBe(true);
      expect(deriveAttentionState(signals)).toBe("deep_focus");
    }
    expect(focusCompanyTransitions).toContain(true);

    // Ending the call clears micCaptureActive cleanly after release hold
    callHushing?.ingestNativeFrame({
      source: "pipewire",
      micActive: false,
      micActiveClients: [],
      timestampMs: t0 + 2_000,
    });
    callHushing?.ingestNativeFrame({
      source: "pipewire",
      micActive: false,
      micActiveClients: [],
      timestampMs: t0 + 7_000,
    });
    expect(callHushing?.getState().active).toBe(false);
    expect(bus?.current().micCaptureActive).toBe(false);

    // PC lock transition triggers HandoffContinuity on clean mirrored thread
    const handoffEvents: string[] = [];
    const unsubHandoff = handoff?.subscribe((ev) => {
      handoffEvents.push(ev.type);
    });
    handoff?.recordThreadTurn({
      role: "user",
      from: "Captain",
      text: "Check the deployment notes before lunch.",
      source: "desktop",
    });
    bus?.setScreenLocked(true);
    expect(handoffEvents).toContain("thread-mirror");
    expect(handoffEvents).toContain("handoff-ready");
    bus?.setScreenLocked(false);
    unsubHandoff?.();
    expect(Array.isArray(focusCompanyTransitions)).toBe(true);

    // 2. Sealed DailyRitualsManager + OpenLoopTracker + zero plaintext files in dataDir
    const rituals = daemon.getDailyRituals();
    const openLoops = daemon.getOpenLoops();
    expect(rituals).not.toBeNull();
    expect(openLoops).not.toBeNull();

    await openLoops?.recordLoop("Review shader build tomorrow morning", {
      readOutsideText: false,
      turnOfferedMcp: false,
      visualTaint: false,
    });
    await openLoops?.flush();
    expect(openLoops?.listActive().length).toBeGreaterThanOrEqual(1);

    await rituals?.addMilestone({
      title: "Phase 1 unified boot",
      summary: "All six companion tracks booted together.",
    });
    await rituals?.flush();
    expect(rituals?.listScrapbook().length).toBeGreaterThanOrEqual(1);

    // 3. Auto-started IDE bridge outside dataDir + redaction wired into supportBundle
    const ideBridge = daemon.getIdeBridgeServer();
    expect(ideBridge).not.toBeNull();
    expect(ideBridge?.discoveryPath?.startsWith(dataDir) ?? false).toBe(false);

    const redaction = collectConfigRedactionLists(daemon.getRedactionConfigExtras());
    const bundle = buildRedactedSupportBundle({
      appVersion: "1.0.0-rc.1",
      edition: "community",
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      recentErrors: [`ideBridge token leak test: ${ideBridge?.bearerToken ?? "none"}`],
      extraSecretLiterals: redaction.identifiers,
      credentialLiterals: redaction.credentials,
      mcpEnvLiterals: redaction.mcpCredentials,
    });
    const formattedBundle = formatSupportBundleJson(bundle);
    expect(() => assertSupportBundleSafe(formattedBundle)).not.toThrow();
    if (ideBridge?.bearerToken) {
      expect(formattedBundle).not.toContain(ideBridge.bearerToken);
    }

    // 4. Semantic bridge stack (browser DOM read-only by default) + shared ToolSequenceGuard
    const bridges = daemon.getSemanticBridgeStack();
    expect(bridges).not.toBeNull();
    expect(daemon.getSequenceGuard()).toBeDefined();

    // 5. Phase 1 RPC surface: dailyRituals, episodic forget, initiative reactions, workshop.installAnpack
    const ritualsStatus = (await daemon.invokeRpc("dailyRituals.status", {})) as {
      scrapbook: { id: string }[];
    };
    expect(ritualsStatus.scrapbook.length).toBeGreaterThanOrEqual(1);

    const firstId = ritualsStatus.scrapbook[0]?.id ?? "";
    const delRes = (await daemon.invokeRpc("dailyRituals.deleteScrapbookEntry", {
      id: firstId,
    })) as {
      deleted: boolean;
    };
    expect(delRes.deleted).toBe(true);

    const forgetToday = (await daemon.invokeRpc("episodic.forgetToday", {
      includeRituals: true,
    })) as {
      deletedCount: number;
      sinceIso: string;
    };
    expect(typeof forgetToday.deletedCount).toBe("number");
    expect(forgetToday.sinceIso.length).toBeGreaterThan(0);

    const forgetHour = (await daemon.invokeRpc("episodic.forgetLastHour", {
      includeRituals: false,
    })) as {
      deletedCount: number;
    };
    expect(typeof forgetHour.deletedCount).toBe("number");

    expect(await daemon.invokeRpc("initiative.recordQuickDismiss", { delayMs: 900 })).toBeDefined();
    expect(
      await daemon.invokeRpc("initiative.recordUndoReaction", { delayMs: 1200 }),
    ).toBeDefined();
    expect(
      await daemon.invokeRpc("initiative.recordReplyReaction", { delayMs: 1500 }),
    ).toBeDefined();

    // Community persona .anpack installs strictly outside dataDir and stays quarantined (never auto-applied)
    const samplePackDir = join(root, "sample-persona-pack");
    await mkdir(samplePackDir, { recursive: true });
    await writeFile(
      join(samplePackDir, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "community-test-persona",
        name: "Community Test Persona",
        version: "1.0.0",
        kind: "persona",
        author: "Community Tester",
        license: "MIT",
        dataOnly: true,
        entryFile: "persona.json",
      }),
      "utf8",
    );
    await writeFile(
      join(samplePackDir, "persona.json"),
      JSON.stringify({ name: "Test Persona", voice: "gentle" }),
      "utf8",
    );
    const packResult = (await daemon.invokeRpc("workshop.installAnpack", {
      sourceDir: samplePackDir,
      sourceKind: "community",
    })) as {
      ok: boolean;
      installedDir: string | null;
      untrusted: boolean;
      autoApplyAllowed: boolean;
      enabledByDefault: boolean;
    };
    expect(packResult.ok).toBe(true);
    expect(packResult.untrusted).toBe(true);
    expect(packResult.autoApplyAllowed).toBe(false);
    expect(packResult.enabledByDefault).toBe(false);
    expect(packResult.installedDir?.startsWith(join(workspaceDir, ".agents", "workshop-packs"))).toBe(
      true,
    );
    expect(packResult.installedDir?.startsWith(dataDir)).toBe(false);

    // 6. Verify ZERO plaintext files for Phase 1 stores in dataDir
    const dataEntries = await readdir(dataDir);
    expect(dataEntries).not.toContain("daily-rituals.json");
    expect(dataEntries).not.toContain("open-loops.json");
    expect(dataEntries).not.toContain("ide-bridge.json");
    expect(dataEntries).toContain("daily-rituals.enc");
    expect(dataEntries).toContain("open-loops.enc");

    // 7. V-5a Vocal tone classifier sanity on 16 kHz PCM
    const pcm = new Float32Array(16_000);
    for (let i = 0; i < pcm.length; i += 1) {
      pcm[i] = 0.25 * Math.sin((2 * Math.PI * 220 * i) / 16_000);
    }
    const tone = classifyUserVocalTone(pcm, 16_000);
    expect(typeof tone.tone).toBe("string");
    expect(tone.confidence).toBeGreaterThanOrEqual(0);
    expect(tone.confidence).toBeLessThanOrEqual(1);

    await daemon.stop();
  }, 30_000);

  it("keeps IDE bridge default-OFF on cold headless AstraDaemon boot (zero-footprint F08/F13 invariant)", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-p1-cold-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const coldDaemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: workspaceDir,
      encryptionPassphrase: "p1-cold-boot-passphrase",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    cleanups.push(() => coldDaemon.stop());
    await coldDaemon.start();

    expect(coldDaemon.getIdeBridgeServer()).toBeNull();
    expect(coldDaemon.getSemanticBridgeStack()).not.toBeNull();
    expect(coldDaemon.getOsEventBus()).not.toBeNull();
    await coldDaemon.stop();
  }, 20_000);
});
