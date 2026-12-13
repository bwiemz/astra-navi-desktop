import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deriveAttentionState } from "../src/core/attention.ts";
import { HandoffBlockedError } from "../src/core/continuity.ts";
import { ApprovalDesk } from "../src/core/missionApproval.ts";
import { writeSelfSignedCertFiles } from "../src/core/selfSignedCert.ts";
import { isPcOnlyApprovalCard, Station } from "../src/core/station.ts";
import {
  assertSupportBundleSafe,
  buildRedactedSupportBundle,
  collectConfigRedactionLists,
  formatSupportBundleJson,
} from "../src/core/supportBundle.ts";
import { classifyUserVocalTone } from "../src/core/voice/expressiveAudio.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  mountTailscaleMeshWizard,
  type WizardDomDocument,
  type WizardDomElement,
} from "../src/renderer/src/settings/tailscaleMeshWizard.ts";
import type {
  PrivateMeshEndpointInput,
  TailscaleMeshWizardApi,
} from "../src/shared/tailscaleMesh.ts";
import { testLimit } from "./helpers/testLimit.ts";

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
  }, testLimit(30_000));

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
  }, testLimit(20_000));

  it("enforces live HandoffContinuity privacy across continuity.handoff RPC, drop-taint, thread snapshot, claim/pending, and session resets (#91 Blockers 1 & 2)", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-p1-handoff-privacy-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: workspaceDir,
      encryptionPassphrase: "p1-handoff-privacy-passphrase",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    const brain = daemon.getBrain();
    const handoff = daemon.getHandoffContinuity();
    const bus = daemon.getOsEventBus();
    expect(brain).not.toBeNull();
    expect(handoff).not.toBeNull();
    expect(bus).not.toBeNull();

    // 1. Clean session: mirrored turn + continuity.handoff RPC succeed through HandoffContinuityManager
    handoff?.recordThreadTurn({
      role: "user",
      source: "desktop",
      from: "Captain",
      text: "Draft release checklist.",
    });
    const cleanSnap = handoff?.getThreadSnapshot();
    expect(cleanSnap?.ok).toBe(true);
    if (cleanSnap?.ok) {
      expect(cleanSnap.turns.length).toBe(1);
    }

    const cleanHandoff = (await daemon.invokeRpc("continuity.handoff", {
      from: "desktop",
      to: "mobile",
      summary: "Review release checklist on phone",
    })) as { ok: true; ticketId: string };
    expect(cleanHandoff.ok).toBe(true);
    expect(handoff?.pendingFor("mobile").some((c) => c.id === cleanHandoff.ticketId)).toBe(true);

    // 2. Drop outside-text taint IMMEDIATELY blocks continuity.handoff RPC, thread snapshot, pending & claim
    brain?.noteDroppedOutsideText();
    await expect(
      daemon.invokeRpc("continuity.handoff", {
        from: "desktop",
        to: "mobile",
        summary: "Should fail closed while tainted",
      }),
    ).rejects.toThrow(/local-only or tainted/i);

    const taintedSnap = handoff?.getThreadSnapshot();
    expect(taintedSnap).toMatchObject({
      ok: false,
      blocked: true,
      reason: "local-only-or-tainted-session",
    });
    expect(handoff?.pendingFor("mobile")).toEqual([]);
    expect(() => handoff?.claimHandoff(cleanHandoff.ticketId, "mobile")).toThrow(
      HandoffBlockedError,
    );

    // 3. chat.clearContextTaint clears mirrored turns AND immediately restores clean handoffs
    await daemon.invokeRpc("chat.clearContextTaint", {});
    const afterClear = handoff?.getThreadSnapshot();
    expect(afterClear?.ok).toBe(true);
    if (afterClear?.ok) {
      expect(afterClear.turns).toEqual([]);
    }
    const resumedHandoff = (await daemon.invokeRpc("continuity.handoff", {
      from: "desktop",
      to: "mobile",
      summary: "Fresh clean handoff after clearContextTaint",
    })) as { ok: true; ticketId: string };
    expect(resumedHandoff.ok).toBe(true);

    // 4. chat.new and chat.forgetAll clear mirrored turns immediately
    handoff?.recordThreadTurn({
      role: "assistant",
      source: "desktop",
      from: "Astra",
      text: "Before chat.new",
    });
    await daemon.invokeRpc("chat.new", {});
    const afterNew = handoff?.getThreadSnapshot();
    expect(afterNew?.ok && afterNew.turns).toEqual([]);

    handoff?.recordThreadTurn({
      role: "assistant",
      source: "desktop",
      from: "Astra",
      text: "Before chat.forgetAll",
    });
    await daemon.invokeRpc("chat.forgetAll", {});
    const afterForgetAll = handoff?.getThreadSnapshot();
    expect(afterForgetAll?.ok && afterForgetAll.turns).toEqual([]);

    // 5. PC lock on OsContextEventBus creates a single ticket (no duplicate on repeated lock)
    const beforeLockCount = handoff?.pendingFor("mobile").length ?? 0;
    bus?.setScreenLocked(true);
    bus?.setScreenLocked(true);
    const afterLockCount = handoff?.pendingFor("mobile").length ?? 0;
    expect(afterLockCount).toBe(beforeLockCount + 1);
    bus?.setScreenLocked(false);

    await daemon.stop();
  }, testLimit(25_000));

  it("propagates ApprovalDesk sensitive flag in allCards() for 403 pc-only-approval and passes useStationFingerprint from Tailscale wizard before scan (#91 Minors 1 & 2)", async () => {
    // 1. Generic-titled sensitive approval card is hidden from cards() and marked sensitive: true in allCards()
    const desk = new ApprovalDesk({
      showAtPc: () => new Promise(() => undefined),
    });
    const ac = new AbortController();
    const step = {
      title: "Run diagnostic step",
      command: "echo ok",
      where: "here",
      whereName: "this PC",
      state: "asking" as const,
      retries: 0,
      tried: 0,
      output: "",
      approved: null,
      finishedAt: null,
    };
    const pendingAsk = desk
      .ask(
        {
          mission: {
            id: "m-1",
            title: "System maintenance",
            goal: "Run check",
            createdAt: new Date().toISOString(),
            state: "awaiting_approval",
            steps: [step],
            notBefore: null,
            yieldToGames: true,
            note: null,
            finishedAt: null,
          },
          step,
          index: 0,
          reason: "Manual verification",
          sensitive: true,
        },
        ac.signal,
      )
      .catch(() => undefined);

    expect(desk.cards()).toEqual([]);
    const all = desk.allCards();
    expect(all).toHaveLength(1);
    const sensitiveCardId = all[0]?.id ?? "";
    expect(all[0]?.sensitive).toBe(true);
    expect(isPcOnlyApprovalCard(all[0])).toBe(true);

    // 1b. Live loopback Station wired with daemon's HandoffContinuity + ApprovalDesk.allCards proves:
    // - GET /api/handoff/thread -> 403 immediately after brain.noteDroppedOutsideText() -> 200 (turns: []) after clearContextTaint
    // - POST /approve on generic-titled sensitive card -> HTTP 403 pc-only-approval (not 409)
    const liveRoot = await mkdtemp(join(tmpdir(), "astra-p1-station-http-"));
    cleanups.push(() => rm(liveRoot, { recursive: true, force: true }));
    const liveDataDir = join(liveRoot, "data");
    const liveWorkspaceDir = join(liveRoot, "workspace");
    const stationDir = join(liveRoot, "station");
    await mkdir(liveDataDir, { recursive: true });
    await mkdir(liveWorkspaceDir, { recursive: true });
    await mkdir(stationDir, { recursive: true });

    const liveDaemon = new AstraDaemon({
      dataDirOverride: liveDataDir,
      workspaceDirOverride: liveWorkspaceDir,
      encryptionPassphrase: "p1-station-http-passphrase",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    cleanups.push(() => liveDaemon.stop());
    await liveDaemon.start();

    const station = new Station({
      dir: stationDir,
      port: 0,
      onSay: () => true,
      onStop: () => undefined,
      passwordCost: 1 << 14,
      mdns: false,
      localAddresses: () => ["127.0.0.1"],
      makeCertificate: async (certDir, addrs) => {
        await writeSelfSignedCertFiles(join(certDir, "key.pem"), join(certDir, "cert.pem"), {
          commonName: "Astra Navi station",
          ipAddresses: [...new Set([...addrs, "127.0.0.1"])],
          days: 30,
        });
      },
      handoffContinuity: liveDaemon.getHandoffContinuity() ?? undefined,
      approvals: {
        cards: () => desk.cards(),
        allCards: () => desk.allCards(),
        answer: (id, allowed, device) => desk.answerFromDevice(id, allowed, device.name),
      },
    });
    await station.start();
    cleanups.push(() => station.stop());

    const callStation = (
      method: "GET" | "POST",
      path: string,
      opts: { token?: string; session?: string; body?: unknown } = {},
    ): Promise<{ status: number; json: Record<string, unknown> }> =>
      new Promise((resolve, reject) => {
        const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
        const headers: Record<string, string> = { Host: `127.0.0.1:${station.port}` };
        if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;
        if (opts.session) headers["X-Session"] = opts.session;
        if (payload !== undefined) {
          headers["Content-Type"] = "application/json";
          headers["Content-Length"] = String(Buffer.byteLength(payload));
        }
        const req = httpsRequest(
          {
            host: "127.0.0.1",
            port: station.port,
            method,
            path,
            headers,
            rejectUnauthorized: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              const raw = Buffer.concat(chunks).toString("utf8");
              let json: Record<string, unknown> = {};
              try {
                json = JSON.parse(raw) as Record<string, unknown>;
              } catch {
                // non-json
              }
              resolve({ status: res.statusCode ?? 0, json });
            });
          },
        );
        req.on("error", reject);
        if (payload !== undefined) req.write(payload);
        req.end();
      });

    await station.setAccount("captain", "correct horse battery");
    const { code } = station.beginPairing();
    const paired = await callStation("POST", "/pair", { body: { code, name: "Phone" } });
    expect(paired.status).toBe(200);
    const token = String(paired.json["token"]);
    const signed = await callStation("POST", "/sign-in", {
      token,
      body: { username: "captain", password: "correct horse battery" },
    });
    expect(signed.status).toBe(200);
    const session = String(signed.json["session"]);

    // Clean thread returns 200 with recorded turn
    liveDaemon.getHandoffContinuity()?.recordThreadTurn({
      role: "user",
      source: "desktop",
      from: "Captain",
      text: "Check build status.",
    });
    const threadBefore = await callStation("GET", "/api/handoff/thread", { token, session });
    expect(threadBefore.status).toBe(200);
    expect(Array.isArray(threadBefore.json["turns"]) && threadBefore.json["turns"].length).toBe(1);

    // Immediately after noteDroppedOutsideText(), GET /api/handoff/thread returns HTTP 403
    liveDaemon.getBrain()?.noteDroppedOutsideText();
    const threadWhileTainted = await callStation("GET", "/api/handoff/thread", { token, session });
    expect(threadWhileTainted.status).toBe(403);
    expect(threadWhileTainted.json["reason"]).toBe("local-only-or-tainted-session");

    // After chat.clearContextTaint, GET /api/handoff/thread returns 200 with cleared turns
    await liveDaemon.invokeRpc("chat.clearContextTaint", {});
    const threadAfterClear = await callStation("GET", "/api/handoff/thread", { token, session });
    expect(threadAfterClear.status).toBe(200);
    expect(threadAfterClear.json["turns"]).toEqual([]);

    // Generic-titled sensitive card rejects POST /approve with HTTP 403 pc-only-approval (not 409)
    const approveSensitive = await callStation("POST", "/approve", {
      token,
      session,
      body: { id: sensitiveCardId, allow: true },
    });
    expect(approveSensitive.status).toBe(403);
    expect(approveSensitive.json["error"]).toBe("pc-only-approval");
    expect(String(approveSensitive.json["reason"] ?? "")).toMatch(/directly on your PC/i);

    ac.abort();
    await pendingAsk;
    await station.stop();
    await liveDaemon.stop();

    // 2. Tailscale wizard mounted with autoDiscover: false sends useStationFingerprint: true on Validate
    class MiniEl {
      tagName: string;
      className = "";
      type = "";
      value = "";
      placeholder = "";
      hidden = false;
      disabled = false;
      dataset: Record<string, string> = {};
      children: MiniEl[] = [];
      listeners = new Map<string, (() => void)[]>();
      textContent: string | null = "";
      constructor(tag: string) {
        this.tagName = tag.toUpperCase();
      }
      setAttribute(): void {}
      appendChild(node: MiniEl): MiniEl {
        this.children.push(node);
        return node;
      }
      addEventListener(type: string, fn: () => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
      }
      removeEventListener(type: string, fn: () => void): void {
        this.listeners.set(
          type,
          (this.listeners.get(type) ?? []).filter((f) => f !== fn),
        );
      }
      click(): void {
        for (const fn of this.listeners.get("click") ?? []) fn();
      }
      find(pred: (el: MiniEl) => boolean): MiniEl | null {
        if (pred(this)) return this;
        for (const c of this.children) {
          const hit = c.find(pred);
          if (hit) return hit;
        }
        return null;
      }
    }
    const doc: WizardDomDocument = {
      createElement: (tag: string) => new MiniEl(tag) as unknown as WizardDomElement,
      createElementNS: (_ns: string, tag: string) => new MiniEl(tag) as unknown as WizardDomElement,
    };
    const container = new MiniEl("div");
    const validateInputs: PrivateMeshEndpointInput[] = [];
    const api: TailscaleMeshWizardApi = {
      discover: async () => {
        throw new Error("discover should not run when autoDiscover: false");
      },
      validate: async (input) => {
        validateInputs.push(input);
        return {
          ok: true,
          normalizedAddr: input.addr,
          host: "100.88.12.4",
          port: 47821,
          mesh: "tailscale",
          certFingerprintSha256: "a".repeat(64),
          isMagicDns: false,
        };
      },
      createPairing: async () => ({
        ok: false,
        code: "station-offline",
        reason: "offline",
      }),
    };
    const handle = mountTailscaleMeshWizard(
      container as unknown as WizardDomElement,
      api,
      doc,
      { autoDiscover: false },
    );
    const inputEl = container.find((el) => el.tagName === "INPUT");
    const validateBtn = container.find((el) => el.dataset["action"] === "validate");
    expect(inputEl).not.toBeNull();
    expect(validateBtn).not.toBeNull();
    if (inputEl) inputEl.value = "https://100.88.12.4:47821";
    validateBtn?.click();
    await Promise.resolve();
    expect(validateInputs).toHaveLength(1);
    expect(validateInputs[0]?.useStationFingerprint).toBe(true);
    expect(validateInputs[0]?.certFingerprintSha256).toBeUndefined();
    handle.unmount();
  });
});
