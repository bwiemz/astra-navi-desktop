import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { openSettingsPages } from "../helpers/settingsPages.ts";

/**
 * Phase v7.1 Track 1 Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof
 * (`tests/e2e/opaque/v71_provenance_conflict_review.e2e.ts`).
 *
 * Exercises the Settings *Memory, Skills & Visual History* panel's Track 1 mount
 * (`#memory-v7-provenance-section`, `#memory-v7-provenance-summary`,
 * `#memory-v7-provenance-badges-list`, `#memory-v7-stale-conflicts-summary`,
 * `#memory-v7-stale-conflicts-list`, `settings:memory-v7-conflict-resolve`) across BOTH:
 *   - Mode A: Live built Electron 45 CDP execution on `127.0.0.1`
 *   - Mode B: Forced offline headless daemon fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`)
 */

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function pickEphemeralLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        rejectPort(new Error("Could not allocate loopback port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
  });
}

interface CdpTarget {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly url: string;
  readonly webSocketDebuggerUrl?: string;
}

class LoopbackCdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (err: Error) => void }
  >();
  readonly pageExceptions: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
      let msg: {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
      try {
        msg = JSON.parse(raw) as typeof msg;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.["exceptionDetails"] as { text?: string } | undefined;
        this.pageExceptions.push(details?.text ?? JSON.stringify(msg.params));
      }
    });
  }

  static async connect(wsUrl: string): Promise<LoopbackCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener("open", () => resolveOpen(), { once: true });
      ws.addEventListener(
        "error",
        () => rejectOpen(new Error(`Failed to open loopback CDP socket: ${wsUrl}`)),
        { once: true },
      );
    });
    const client = new LoopbackCdpClient(ws);
    await client.send("Runtime.enable");
    return client;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolveSend, rejectSend) => {
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          "CDP evaluate exception",
      );
    }
    return res.result?.value as T;
  }

  async waitFor<T>(expr: string, timeoutMs = 20_000, label = expr): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await this.eval<T>(expr);
      if (value) return value;
      await pause(120);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function listCdpTargets(port: number): Promise<CdpTarget[]> {
  const res = await fetch(`http://127.0.0.1:${port}/json`, { redirect: "error" });
  if (!res.ok) throw new Error(`CDP /json HTTP ${res.status}`);
  return (await res.json()) as CdpTarget[];
}

async function waitForCdpTarget(
  port: number,
  matcher: (t: CdpTarget) => boolean,
  timeoutMs = 25_000,
): Promise<CdpTarget> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await listCdpTargets(port);
      const found = targets.find((t) => t.webSocketDebuggerUrl && matcher(t));
      if (found) return found;
    } catch {
      // Wait for Electron CDP listener
    }
    await pause(180);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for CDP target on port ${port}`);
}

const activeChildren: ChildProcess[] = [];
let activeDaemon: AstraDaemon | null = null;
let activeTmpRoot: string | null = null;

afterEach(async () => {
  if (activeDaemon) {
    await activeDaemon.stop().catch(() => undefined);
    activeDaemon = null;
  }
  while (activeChildren.length > 0) {
    const child = activeChildren.pop();
    if (child && child.exitCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      await new Promise<void>((done) => {
        const t = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          done();
        }, 3_000);
        child.once("exit", () => {
          clearTimeout(t);
          done();
        });
      });
    }
  }
  if (activeTmpRoot) {
    await rm(activeTmpRoot, { recursive: true, force: true }).catch(() => undefined);
    activeTmpRoot = null;
  }
});

interface SeededConflicts {
  readonly teaOwnerId: string;
  readonly teaChallengerId: string;
  readonly editorOwnerId: string;
  readonly editorChallengerId: string;
  readonly osOwnerId: string;
  readonly osChallengerId: string;
  readonly canaries: readonly string[];
}

async function seedProvenanceAndConflicts(daemon: AstraDaemon): Promise<SeededConflicts> {
  const memory = daemon.getMemoryStore();
  if (!memory) throw new Error("Expected unlocked MemoryStore");

  const canaries = [
    "CANARY_V71_TEA_OWNER_8821",
    "CANARY_V71_EDITOR_EMACS_4410",
    "CANARY_V71_EXTERNAL_MCP_9913",
  ];

  // 1. All 6 provenance classes
  const teaOwner = await memory.save({
    kind: "preference",
    text: `Captain drinks green tea every morning (${canaries[0]})`,
    subject: "owner",
    field: "tea",
    value: "green tea",
    source: "explicit",
    provenanceClass: "owner_direct",
  });
  const teaChallenger = await memory.holdConflictingGuess(
    {
      kind: "preference",
      text: "Captain switched to oolong tea instead of green tea",
      subject: "owner",
      field: "tea",
      value: "oolong tea",
      source: "learned",
      provenanceClass: "agent_inferred",
    },
    teaOwner.memory.id,
  );

  const editorOwner = await memory.save({
    kind: "preference",
    text: `Captain uses Emacs as primary editor (${canaries[1]})`,
    subject: "owner",
    field: "editor",
    value: "Emacs",
    source: "explicit",
    provenanceClass: "owner_direct",
  });
  const editorChallenger = await memory.holdConflictingGuess(
    {
      kind: "preference",
      text: "Captain uses Neovim as primary editor",
      subject: "owner",
      field: "editor",
      value: "Neovim",
      source: "learned",
      provenanceClass: "agent_inferred",
    },
    editorOwner.memory.id,
  );

  const osOwner = await memory.save({
    kind: "fact",
    text: "Captain uses Linux on desktop",
    source: "explicit",
    provenanceClass: "owner_direct",
  });
  const osChallenger = await memory.save({
    kind: "fact",
    text: "Captain uses macOS on laptop",
    source: "explicit",
    provenanceClass: "owner_direct",
  });
  await memory.flagForReview([osOwner.memory.id, osChallenger.memory.id], "slot_disagreement");

  // Household, Tool-verified, Quoted, External untrusted, and Astra inferred notes
  await memory.save({
    kind: "fact",
    text: "Aria prefers jazz in the living room",
    source: "explicit",
    provenanceClass: "peer_synced",
    provenanceBadgeClass: "household_member",
    householdMemberId: "aria_01",
  });
  await memory.save({
    kind: "fact",
    text: "Verified budget.txt monthly limit is $4,200",
    source: "explicit",
    provenanceClass: "owner_direct",
    provenanceBadgeClass: "tool_verified",
    toolReceiptSha256: "a1b2c3d4e5f67890",
    toolVerifiedAt: "2026-12-18T06:00:00Z",
  });
  await memory.save({
    kind: "fact",
    text: "Quoted article says Rust 2024 edition stabilizes async closures",
    source: "imported",
    provenanceClass: "imported",
    provenanceBadgeClass: "quoted_third_party",
    quotedThirdParty: true,
  });
  await memory.save({
    kind: "fact",
    text: `Untrusted external MCP wiki snippet (${canaries[2]})`,
    source: "imported",
    provenanceClass: "outside_tainted",
    provenanceBadgeClass: "external_untrusted",
    trust: "untrusted",
    tainted: true,
    ownerConfirmed: true,
    untrustedSourceUri: "mcp://docs/guide.md",
  });
  await memory.save({
    kind: "preference",
    text: "Captain tends to code late at night",
    source: "learned",
    provenanceClass: "agent_inferred",
  });

  memory.syncToStore();

  return {
    teaOwnerId: teaOwner.memory.id,
    teaChallengerId: teaChallenger.id,
    editorOwnerId: editorOwner.memory.id,
    editorChallengerId: editorChallenger.id,
    osOwnerId: osOwner.memory.id,
    osChallengerId: osChallenger.memory.id,
    canaries,
  };
}

describe("Phase v7.1 Track 1 Dual-Mode E2E: 6-Class Provenance Inspector & STALE Owner Conflict Review Diff", () => {
  it(
    "[Tier 2][v7.1] renders all 6 provenance badge classes and resolves STALE Owner Conflict Review diffs (Keep Owner, Accept Update, Dismiss) end-to-end with 0 plaintext disk leaks",
    async () => {
      const electronBin = resolve(
        REPO_ROOT,
        "node_modules/electron/dist",
        process.platform === "win32" ? "electron.exe" : "electron",
      );
      const mainEntry = resolve(REPO_ROOT, "out/main/index.js");
      const preloadSettings = resolve(REPO_ROOT, "out/preload/settings.cjs");
      const rendererSettings = resolve(REPO_ROOT, "out/renderer/settings.html");

      expect(existsSync(mainEntry), "Built out/main/index.js must exist").toBe(true);
      expect(existsSync(preloadSettings), "Built out/preload/settings.cjs must exist").toBe(true);
      expect(existsSync(rendererSettings), "Built out/renderer/settings.html must exist").toBe(true);
      expect(existsSync(resolve(REPO_ROOT, "out/preload/chunks"))).toBe(false);

      const settingsPreloadSrc = await readFile(preloadSettings, "utf8");
      expect(settingsPreloadSrc).toContain("settings:memory-v7-snapshot");
      expect(settingsPreloadSrc).toContain("settings:memory-v7-conflict-resolve");

      const tmpRoot = join(tmpdir(), `astra-v71-prov-e2e-${Date.now()}-${process.pid}`);
      activeTmpRoot = tmpRoot;
      const fakeHome = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const xdgCache = join(tmpRoot, "xdg-cache");
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      const daemonSocket = join(tmpRoot, "daemon.sock");
      const passphrase = "v71-e2e-provenance-passphrase";

      await Promise.all([
        mkdir(fakeHome, { recursive: true }),
        mkdir(xdgConfig, { recursive: true }),
        mkdir(xdgData, { recursive: true }),
        mkdir(xdgCache, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(workspaceDir, { recursive: true }),
      ]);

      // ── Mode B: Forced Offline Headless Daemon Fallback (ASTRA_E2E_FORCE_HEADLESS_DAEMON=1) ──
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: passphrase,
        });
        activeDaemon = daemon;
        await daemon.start();

        const seeded = await seedProvenanceAndConflicts(daemon);
        const ctrl = daemon.getMemoryV7();
        const snap0 = await ctrl.getSnapshot();
        expect(snap0.locked).toBe(false);
        expect(snap0.provenance.countsByBadgeClass.owner_told).toBeGreaterThanOrEqual(4);
        expect(snap0.provenance.countsByBadgeClass.household_member).toBe(1);
        expect(snap0.provenance.countsByBadgeClass.tool_verified).toBe(1);
        expect(snap0.provenance.countsByBadgeClass.quoted_third_party).toBe(1);
        expect(snap0.provenance.countsByBadgeClass.external_untrusted).toBe(1);
        expect(snap0.provenance.countsByBadgeClass.astra_inferred).toBeGreaterThanOrEqual(1);
        expect(snap0.provenance.staleConflicts.length).toBe(3);

        // 1. Keep Owner on tea conflict
        const rKeep = await ctrl.resolveConflict({
          ownerNoteId: seeded.teaOwnerId,
          challengerNoteId: seeded.teaChallengerId,
          decision: "keep_owner",
        });
        expect(rKeep.ok).toBe(true);
        expect(rKeep.resolved).toBe(true);
        expect(rKeep.snapshot?.provenance.staleConflicts.length).toBe(2);
        const mem = daemon.getMemoryStore();
        expect(mem?.get(seeded.teaOwnerId)?.validUntil ?? null).toBeNull();
        expect(mem?.get(seeded.teaChallengerId)?.validUntil).toBeTruthy();

        // 2. Accept Update on editor conflict -> supersedes Emacs with Neovim
        const rAccept = await ctrl.resolveConflict({
          ownerNoteId: seeded.editorOwnerId,
          challengerNoteId: seeded.editorChallengerId,
          decision: "accept",
        });
        expect(rAccept.ok).toBe(true);
        expect(rAccept.resolved).toBe(true);
        expect(rAccept.snapshot?.provenance.staleConflicts.length).toBe(1);
        expect(mem?.get(seeded.editorOwnerId)?.validUntil).toBeTruthy();
        expect(mem?.get(seeded.editorOwnerId)?.supersededById).toBe(seeded.editorChallengerId);
        expect(mem?.get(seeded.editorChallengerId)?.provenanceClass).toBe("owner_direct");

        // 3. Dismiss on OS conflict -> both stand
        const rDismiss = await ctrl.resolveConflict({
          ownerNoteId: seeded.osOwnerId,
          challengerNoteId: seeded.osChallengerId,
          decision: "dismiss",
        });
        expect(rDismiss.ok).toBe(true);
        expect(rDismiss.resolved).toBe(true);
        expect(rDismiss.snapshot?.provenance.staleConflicts.length).toBe(0);
        expect(mem?.get(seeded.osOwnerId)?.validUntil ?? null).toBeNull();
        expect(mem?.get(seeded.osChallengerId)?.validUntil ?? null).toBeNull();

        await daemon.stop();
        activeDaemon = null;

        // Zero plaintext canary scan on encrypted her.db
        const dbBytes = (await readFile(join(dataDir, "her.db"))).toString("latin1");
        for (const canary of seeded.canaries) {
          expect(dbBytes.includes(canary)).toBe(false);
        }
        return;
      }

      // ── Mode A: Live Built Electron 45 CDP Execution on 127.0.0.1 ──
      const seedDaemon = new AstraDaemon({
        dataDirOverride: dataDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: passphrase,
      });
      await seedDaemon.start();
      let seeded: SeededConflicts;
      try {
        seeded = await seedProvenanceAndConflicts(seedDaemon);
      } finally {
        await seedDaemon.stop();
      }

      const cdpPort = await pickEphemeralLoopbackPort();
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        XDG_CACHE_HOME: xdgCache,
        ASTRA_NAVI_DATA_DIR: dataDir,
        ASTRA_NAVI_WORKSPACE: workspaceDir,
        ASTRA_NAVI_DAEMON_SOCKET: daemonSocket,
        ASTRA_NAVI_PASSPHRASE: passphrase,
        ASTRA_NAVI_DISABLE_GPU_COMPOSITING: "1",
        ASTRA_NAVI_DISABLE_VOICE_BOOTSTRAP: "1",
        ELECTRON_ENABLE_LOGGING: "1",
      };
      delete childEnv["ELECTRON_RUN_AS_NODE"];

      const child = spawn(
        electronBin,
        [
          `--remote-debugging-port=${cdpPort}`,
          "--remote-debugging-address=127.0.0.1",
          "--no-sandbox",
          "--disable-gpu-sandbox",
          mainEntry,
        ],
        {
          cwd: REPO_ROOT,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      activeChildren.push(child);

      const stageTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("index.html"),
        30_000,
      );
      const stageWs = stageTarget.webSocketDebuggerUrl;
      if (!stageWs) throw new Error("Missing Stage CDP websocket URL");
      const stageCdp = await LoopbackCdpClient.connect(stageWs);

      let settingsCdp: LoopbackCdpClient | null = null;
      try {
        await stageCdp.waitFor<boolean>("Boolean(window.aichan && window.aichan.openSettings)");
        let settingsTarget: CdpTarget;
        try {
          settingsTarget = await waitForCdpTarget(
            cdpPort,
            (t) => t.type === "page" && t.url.includes("settings.html"),
            8_000,
          );
        } catch {
          await stageCdp.eval("window.aichan.openSettings()");
          settingsTarget = await waitForCdpTarget(
            cdpPort,
            (t) => t.type === "page" && t.url.includes("settings.html"),
            15_000,
          );
        }
        const settingsWs = settingsTarget.webSocketDebuggerUrl;
        if (!settingsWs) throw new Error("Missing Settings CDP websocket URL");
        settingsCdp = await LoopbackCdpClient.connect(settingsWs);

        await openSettingsPages(settingsCdp, "stores");
        // Wait for ESM hydration before interacting with any control!
        await settingsCdp.waitFor<boolean>(
          `Boolean(
            window.aichanSettings &&
            window.aichanSettings.memoryV7 &&
            typeof window.aichanSettings.memoryV7.resolveConflict === 'function' &&
            document.getElementById('memory-v7-provenance-section') &&
            (document.getElementById('memory-v7-status')?.textContent || '').startsWith('Ready (') &&
            document.querySelector('[data-owner-note-id="${seeded.teaOwnerId}"][data-challenger-note-id="${seeded.teaChallengerId}"]')
          )`,
          25_000,
          "Settings Memory v7 Provenance & STALE Conflict Review hydrated",
        );

        await settingsCdp.eval(`(() => {
          const skip = document.getElementById('wiz-skip');
          const wiz = document.getElementById('onboarding-wizard');
          if (wiz && !wiz.hidden && skip) skip.click();
        })()`);

        const initialView = await settingsCdp.eval<{
          summary: string;
          conflictSummary: string;
          badgesText: string;
          conflictCount: number;
        }>(`(() => ({
          summary: document.getElementById('memory-v7-provenance-summary')?.textContent || '',
          conflictSummary: document.getElementById('memory-v7-stale-conflicts-summary')?.textContent || '',
          badgesText: document.getElementById('memory-v7-provenance-badges-list')?.textContent || '',
          conflictCount: document.querySelectorAll('#memory-v7-stale-conflicts-list [data-owner-note-id]').length,
        }))()`);

        expect(initialView.conflictCount).toBe(3);
        expect(initialView.conflictSummary).toContain("3 STALE conflict(s)");
        expect(initialView.summary).toContain("[OWNER:told]");
        expect(initialView.summary).toContain("[HOUSEHOLD:*] 1");
        expect(initialView.summary).toContain("[TOOL:verified] 1");
        expect(initialView.summary).toContain("[QUOTED:third_party] 1");
        expect(initialView.summary).toContain("[EXTERNAL:untrusted] 1");
        expect(initialView.badgesText).toContain("[OWNER:told]");
        expect(initialView.badgesText).toContain("[HOUSEHOLD:aria_01]");
        expect(initialView.badgesText).toContain("[TOOL:verified sha256:a1b2c3d4 @2026-12-18T06:00:00Z]");
        expect(initialView.badgesText).toContain("[QUOTED:third_party]");
        expect(initialView.badgesText).toContain("[EXTERNAL:untrusted mcp://docs/guide.md]");
        expect(initialView.badgesText).toContain("[ASTRA:inferred]");

        // 1. Click "Keep Owner" on tea conflict
        await settingsCdp.eval(`(() => {
          const btn = document.querySelector('[data-owner-note-id="${seeded.teaOwnerId}"][data-challenger-note-id="${seeded.teaChallengerId}"] [data-conflict-action="keep_owner"]');
          if (!btn) throw new Error('Missing Keep Owner button');
          btn.click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          `document.querySelectorAll('#memory-v7-stale-conflicts-list [data-owner-note-id]').length === 2`,
          15_000,
          "Keep Owner reduced STALE conflicts to 2",
        );

        // 2. Click "Accept Update" on editor conflict
        await settingsCdp.eval(`(() => {
          const btn = document.querySelector('[data-owner-note-id="${seeded.editorOwnerId}"][data-challenger-note-id="${seeded.editorChallengerId}"] [data-conflict-action="accept"]');
          if (!btn) throw new Error('Missing Accept Update button');
          btn.click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          `document.querySelectorAll('#memory-v7-stale-conflicts-list [data-owner-note-id]').length === 1`,
          15_000,
          "Accept Update reduced STALE conflicts to 1",
        );

        // 3. Click "Dismiss" on OS conflict
        await settingsCdp.eval(`(() => {
          const btn = document.querySelector('[data-owner-note-id="${seeded.osOwnerId}"][data-challenger-note-id="${seeded.osChallengerId}"] [data-conflict-action="dismiss"]');
          if (!btn) throw new Error('Missing Dismiss button');
          btn.click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          `document.querySelectorAll('#memory-v7-stale-conflicts-list [data-owner-note-id]').length === 0 && (document.getElementById('memory-v7-stale-conflicts-summary')?.textContent || '').includes('0 STALE conflict(s)')`,
          15_000,
          "Dismiss reduced STALE conflicts to 0",
        );

        expect(stageCdp.pageExceptions).toEqual([]);
        expect(settingsCdp.pageExceptions).toEqual([]);
      } finally {
        settingsCdp?.close();
        stageCdp.close();
      }

      // Raw on-disk plaintext canary verification on her.db after live Electron run
      const dbBytes = (await readFile(join(dataDir, "her.db"))).toString("latin1");
      for (const canary of seeded.canaries) {
        expect(dbBytes.includes(canary)).toBe(false);
      }
    },
    testLimit(90_000),
  );
});
