import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  AMBIENT_HA_FORBIDDEN_BUNDLE_FIELDS,
  AMBIENT_HA_SECRET_KEY,
} from "../src/core/ambientPresence.ts";
import { ConfigSchema } from "../src/core/config.ts";
import {
  collectConfigSecrets,
  maskConfigSecrets,
  MASKED_SECRET,
  SEALED_CONFIG_PATHS,
} from "../src/core/configSecrets.ts";
import { PROFILE_STATE_FILES } from "../src/core/profileBackup.ts";
import {
  buildRedactedSupportBundle,
  collectConfigRedactionLists,
  FORBIDDEN_BUNDLE_FIELDS,
  formatSupportBundleJson,
  scrubCredentialTokens,
} from "../src/core/supportBundle.ts";
import { ThermalVramArbiter } from "../src/core/thermalVramArbiter.ts";
import {
  verifyWorkflowActionLog,
  WasmWorkflowRunner,
  type WasmStepExecutor,
} from "../src/core/wasmWorkflowRunner.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  MagneticChatWindow,
  type MagneticChatBrowserWindowLike,
} from "../src/main/magneticChatWindow.ts";
import type { NativeThemeLike, WindowsBackdropMaterial } from "../src/main/nativeSurfaces.ts";
import { SettingsPatchSchema } from "../src/main/settingsSchema.ts";
import { ALL_OPENAI_SERVER_PRESET_IDS, OPENAI_SERVER_PRESETS } from "../src/shared/openaiPresets.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

class FakeNativeTheme extends EventEmitter implements NativeThemeLike {
  prefersReducedTransparency = false;
  shouldUseHighContrastColors = false;
  shouldUseDarkColors = true;
}

describe("Phase 6 Stage 2 Integration Wiring", () => {
  it("exposes vllm-omni in settings.html and accepts it across ConfigSchema, SettingsPatchSchema, and presets", async () => {
    expect(ALL_OPENAI_SERVER_PRESET_IDS).toContain("vllm-omni");
    expect(OPENAI_SERVER_PRESETS["vllm-omni"].defaultUrl).toBe("https://127.0.0.1:8091/v1");

    const settingsHtml = await readFile(join(REPO_ROOT, "src/renderer/settings.html"), "utf8");
    expect(settingsHtml).toContain('<option value="vllm-omni">');

    const cfg = ConfigSchema.parse({
      inference: {
        provider: "openai-compatible",
        preset: "vllm-omni",
        baseUrl: "https://127.0.0.1:8091/v1",
        model: "Qwen/Qwen3-Omni-30B-A3B-Instruct",
      },
    });
    expect(cfg.inference.preset).toBe("vllm-omni");

    const patch = SettingsPatchSchema.parse({
      inference: {
        preset: "vllm-omni",
        baseUrl: "https://127.0.0.1:8091/v1",
      },
    });
    expect(patch.inference?.preset).toBe("vllm-omni");
  });

  it("wires attachNativeSurfaceController strictly to Settings & MagneticChat chrome windows and never transparent overlays", async () => {
    const fakeTheme = new FakeNativeTheme();
    const materialCalls: WindowsBackdropMaterial[] = [];
    let destroyed = false;
    const winEmitter = new EventEmitter();
    let currentBounds = { x: 0, y: 0, width: 360, height: 460 };

    const fakeWin: MagneticChatBrowserWindowLike = {
      webContents: {
        send: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
      },
      isDestroyed: () => destroyed,
      setBounds: (b) => {
        currentBounds = { ...b };
      },
      getBounds: () => ({ ...currentBounds }),
      setAlwaysOnTop: vi.fn(),
      show: vi.fn(),
      showInactive: vi.fn(),
      hide: vi.fn(),
      close: vi.fn(),
      destroy: () => {
        destroyed = true;
        winEmitter.emit("closed");
      },
      once: (event, listener) => winEmitter.once(event, listener),
      on: (event, listener) => winEmitter.on(event, listener),
      off: (event, listener) => winEmitter.off(event, listener),
      setBackgroundMaterial: (mat) => {
        materialCalls.push(mat);
      },
      loadURL: vi.fn(),
    };

    const chatWin = new MagneticChatWindow({
      appOrigin: "astranavi://app",
      isPackaged: true,
      getDisplays: () => [
        { id: "primary", x: 0, y: 0, width: 1920, height: 1040, scaleFactor: 1, primary: true },
      ],
      createWindow: () => fakeWin,
      nativeSurfaceOptions: {
        platform: "win32",
        release: "10.0.22621",
        nativeTheme: fakeTheme,
      },
    });
    cleanups.push(() => chatWin.dispose());

    chatWin.openDetached({
      chatBounds: { x: 400, y: 120, width: 360, height: 460 },
      stageBounds: { x: 800, y: 120, width: 320, height: 480 },
      preferredStageEdge: "left",
    });

    expect(chatWin.getNativeSurfaceState()?.applied).toBe("win32-material");
    expect(chatWin.getNativeSurfaceState()?.material).toBe("acrylic");
    expect(fakeTheme.listenerCount("updated")).toBe(1);

    // Honors prefersReducedTransparency reactively
    fakeTheme.prefersReducedTransparency = true;
    fakeTheme.emit("updated");
    expect(chatWin.getNativeSurfaceState()?.applied).toBe("downgraded");
    expect(chatWin.getNativeSurfaceState()?.reason).toBe("prefers-reduced-transparency");

    fakeTheme.prefersReducedTransparency = false;
    fakeTheme.emit("updated");
    expect(chatWin.getNativeSurfaceState()?.applied).toBe("win32-material");

    // Honors GameMode yield
    chatWin.setGameModeYield(true);
    expect(chatWin.getNativeSurfaceState()?.reason).toBe("game-mode-yield");
    expect(materialCalls.at(-1)).toBe("none");

    chatWin.setGameModeYield(false);
    expect(chatWin.getNativeSurfaceState()?.material).toBe("acrylic");

    // Disposes cleanly with zero leaked nativeTheme listeners
    chatWin.dispose();
    expect(fakeTheme.listenerCount("updated")).toBe(0);
    expect(chatWin.getNativeSurfaceState()).toBeNull();

    // Settings chrome attaches native surface; transparent overlays strictly refuse / omit it
    const settingsIpcSrc = await readFile(join(REPO_ROOT, "src/main/settingsIpc.ts"), "utf8");
    const coachSrc = await readFile(join(REPO_ROOT, "src/main/guidedCoachOverlay.ts"), "utf8");
    const subtitlesSrc = await readFile(join(REPO_ROOT, "src/main/subtitlesOverlay.ts"), "utf8");
    const mainSrc = await readFile(join(REPO_ROOT, "src/main/index.ts"), "utf8");
    expect(settingsIpcSrc).toContain('windowRole: "settings"');
    expect(settingsIpcSrc).toContain("isTransparentOverlay: false");
    expect(coachSrc).not.toContain("attachNativeSurfaceController");
    expect(subtitlesSrc).not.toContain("attachNativeSurfaceController");
    expect(mainSrc).not.toContain("attachNativeSurfaceController");
  });

  it("synchronously aborts active WasmWorkflowRunner runs in AstraDaemon.setHandsOff(true) before config disk fsync", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-p6-wire-handsoff-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    let stepStartedResolve!: () => void;
    const stepStarted = new Promise<void>((r) => {
      stepStartedResolve = r;
    });
    const order: string[] = [];

    const executor: WasmStepExecutor = async (req) => {
      stepStartedResolve();
      return await new Promise((resolveStep) => {
        req.signal.addEventListener(
          "abort",
          () => {
            order.push("workflow-aborted");
            resolveStep({ ok: false, aborted: true, error: "aborted" });
          },
          { once: true },
        );
      });
    };

    const runner = new WasmWorkflowRunner({ executor });
    const runPromise = runner.run({
      id: "wf-handsoff-wire",
      steps: [
        { id: "wait-step", pluginId: "test-plugin", action: "noop", capabilities: ["pure_compute"] },
      ],
    });
    await stepStarted;

    // Wrap config.update to prove workflow abort fires synchronously before disk fsync settles.
    const cfg = (
      daemon as unknown as { config: { update: (patch: Record<string, unknown>) => Promise<unknown> } }
    ).config;
    const origUpdate = cfg.update.bind(cfg);
    cfg.update = async (patch) => {
      order.push("config-update-enter");
      return await origUpdate(patch);
    };

    await daemon.setHandsOff(true);
    const result = await runPromise;

    expect(order[0]).toBe("workflow-aborted");
    expect(order).toContain("config-update-enter");
    expect(result.status).toBe("aborted");
    expect(result.reasonCode).toBe("ABORTED_HANDS_OFF");
    expect(verifyWorkflowActionLog(result.actionLog, result.hmacKey).valid).toBe(true);
  });

  it("keeps ThermalVramArbiter strictly lazy with zero boot timers and PROFILE_STATE_FILES <= 36", () => {
    const arbiter = new ThermalVramArbiter();
    cleanups.push(() => arbiter.dispose());
    expect(arbiter.isRunning()).toBe(false);
    expect(arbiter.getState()).toBe("nominal");
    expect(PROFILE_STATE_FILES.length).toBeLessThanOrEqual(36);
  });
});

describe("Phase 6 Stage 3 Integration Wiring", () => {
  it("seals AMBIENT_HA_SECRET_KEY in configSecrets and scrubs HA tokens, JWTs & URLs from support bundles", () => {
    expect(SEALED_CONFIG_PATHS[AMBIENT_HA_SECRET_KEY]).toBe("string");
    for (const field of AMBIENT_HA_FORBIDDEN_BUNDLE_FIELDS) {
      expect(FORBIDDEN_BUNDLE_FIELDS).toContain(field);
    }

    const fakeJwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJoYS10ZXN0LWNhbmFyeSJ9.sigCanaryHaSecret998877";
    const haUrl = "https://homeassistant.private-lan.internal:8123";
    const cfg = ConfigSchema.parse({
      ambientPresence: {
        enabled: true,
        homeAssistantUrl: haUrl,
        homeAssistantToken: fakeJwt,
        certSha256: "a".repeat(64),
      },
    });

    const collected = collectConfigSecrets(cfg as unknown as Record<string, unknown>);
    expect(collected[AMBIENT_HA_SECRET_KEY]).toBe(fakeJwt);

    const masked = maskConfigSecrets(cfg as unknown as Record<string, unknown>) as {
      ambientPresence: { homeAssistantToken: string };
    };
    expect(masked.ambientPresence.homeAssistantToken).toBe(MASKED_SECRET);

    const redaction = collectConfigRedactionLists(cfg);
    expect(redaction.credentials).toContain(fakeJwt);
    expect(redaction.identifiers).toContain(haUrl);

    const bundle = buildRedactedSupportBundle({
      appVersion: "1.0.0-rc.1",
      edition: "community",
      platform: "linux",
      arch: "x64",
      nodeVersion: process.version,
      credentialLiterals: redaction.credentials,
      extraSecretLiterals: redaction.identifiers,
      recentErrors: [
        `HA dispatch failed to ${haUrl}/api/services/scene/turn_on with Authorization: Bearer ${fakeJwt}`,
        `{"ambientPresence.homeAssistantToken":"myRawHaSecret443322"}`,
        `homeAssistantToken=inlineHaToken998811`,
      ],
    });
    const json = formatSupportBundleJson(bundle);
    expect(json).not.toContain(fakeJwt);
    expect(json).not.toContain("myRawHaSecret443322");
    expect(json).not.toContain("inlineHaToken998811");
    expect(json).not.toContain("homeassistant.private-lan.internal");
    expect(scrubCredentialTokens(`Authorization: Bearer ${fakeJwt}`)).not.toContain(fakeJwt);
  });

  it("propagates synchronous <50ms handsOff & lock kill-switches to ANCS, AmbientPresenceEngine & AsyncLongBuildTracker and streams progress to MissionInboxStore", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-p6-s3-kill-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const p6 = daemon.getP6AmbientAndAncs();
    expect(p6).not.toBeNull();
    expect(p6?.ancs.status().running).toBe(false);
    expect(p6?.ambient.isEnabled).toBe(false);

    const tracker = daemon.getLongBuildTracker();
    const order: string[] = [];
    let cancelledReason = "";
    const started = tracker.startBuild({
      buildId: "ue5-stage3-wire",
      tool: "unreal",
      projectName: "ResonantHorizon",
      workspace: dir,
      onCancel: (reason) => {
        cancelledReason = reason;
        order.push("build-cancelled");
      },
    });
    tracker.ingestOutputLine(started.buildId, "[12/24] Compile Module.Core.cpp");

    await vi.waitFor(() => {
      const snap = daemon.getMissionInbox()?.snapshot();
      const item = snap?.items.find((i) => i.taskId === `build:${started.buildId}`);
      expect(item?.status).toBe("running");
      expect(item?.progress).toContain("50%");
    });

    const cfg = (
      daemon as unknown as { config: { update: (patch: Record<string, unknown>) => Promise<unknown> } }
    ).config;
    const origUpdate = cfg.update.bind(cfg);
    cfg.update = async (patch) => {
      order.push(
        `config-update:ancs=${String(p6?.ancs.status().handsOff)}:ambient=${String(p6?.ambient.isHandsOff)}`,
      );
      return await origUpdate(patch);
    };

    const t0 = performance.now();
    await daemon.setHandsOff(true);
    const elapsedHandsOffMs = performance.now() - t0;

    expect(order[0]).toBe("build-cancelled");
    expect(order[1]).toBe("config-update:ancs=true:ambient=true");
    expect(cancelledReason).toBe("hands-off");
    expect(tracker.getBuild(started.buildId)?.status).toBe("cancelled");
    expect(elapsedHandsOffMs).toBeLessThan(1_000);

    // Synchronous <50ms lock propagation via both setP6Locked and OsContextEventBus.setScreenLocked
    const tLock0 = performance.now();
    daemon.setP6Locked(true);
    const lockElapsedMs = performance.now() - tLock0;
    expect(lockElapsedMs).toBeLessThan(50);
    expect(p6?.ancs.status().locked).toBe(true);
    expect(p6?.ambient.isLocked).toBe(true);

    daemon.setP6Locked(false);
    expect(p6?.ancs.status().locked).toBe(false);
    expect(p6?.ambient.isLocked).toBe(false);

    daemon.getOsEventBus()?.setScreenLocked(true);
    expect(p6?.ancs.status().locked).toBe(true);
    expect(p6?.ambient.isLocked).toBe(true);
  });

  it("enforces macro-only ambient transitions (rejecting mood_turn) and never hooks moodChannel to ambientContinuity", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-p6-s3-macro-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const controller = daemon.getAmbientContinuity();
    const moodRes = await controller.forwardSignal({
      kind: "mood_turn",
      mood: "excited",
      actorRole: "owner",
    });
    expect(moodRes?.triggered).toBe(false);
    expect(moodRes?.reason).toBe("mood-strobing-forbidden");

    // Disabled by default: macro transitions evaluate cleanly without network dispatch
    const gameRes = await controller.onGameTransition(true);
    expect(gameRes?.triggered).toBe(false);
    expect(gameRes?.reason).toBe("disabled");

    const focusRes = await controller.onAttentionTransition("deep_focus");
    expect(focusRes?.triggered).toBe(false);
    expect(focusRes?.reason).toBe("disabled");

    const awayRes = await controller.onPhonePresenceTransition("away", false);
    expect(awayRes?.triggered).toBe(false);
    expect(awayRes?.reason).toBe("disabled");

    // Static invariant: runtime.ts never hooks moodChannel or turnHooks into ambientContinuity
    const runtimeSrc = await readFile(join(REPO_ROOT, "src/daemon/runtime.ts"), "utf8");
    expect(runtimeSrc).not.toMatch(/moodChannel[\s\S]{0,120}ambientContinuity/);
    expect(runtimeSrc).not.toMatch(/turnHooks[\s\S]{0,120}ambientContinuity/);
  });

  it("passes opt-in ideBridge.remoteWorkspaceMap (default []) dynamically through AstraDaemon to IdeBridgeServer", async () => {
    expect(ConfigSchema.parse({}).ideBridge.remoteWorkspaceMap).toEqual([]);

    const root = await mkdtemp(join(tmpdir(), "astra-p6-s3-ide-map-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    const wsDir = join(root, "workspace");
    await mkdir(join(wsDir, "src"), { recursive: true });
    const localFile = join(wsDir, "src", "mapped.ts");
    await writeFile(localFile, "export const mapped = true;\n", "utf8");

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: wsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      enableIdeBridge: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    await daemon.configSet("ideBridge.remoteWorkspaceMap", [
      {
        remoteAuthority: "ssh-remote+workstation",
        remoteRoot: "/srv/repo",
        localRoot: wsDir,
      },
    ]);

    const bridge = daemon.getIdeBridgeServer();
    if (!bridge) throw new Error("Expected IdeBridgeServer to be running");
    expect(bridge.port).toBeGreaterThan(0);
    const token = bridge.getRedactionConfig().ideBridge.token;

    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Astra-Ide-Client": "vscode",
      },
    });
    cleanups.push(
      () =>
        new Promise<void>((resolveClose) => {
          if (ws.readyState === WebSocket.CLOSED) return resolveClose();
          ws.once("close", () => resolveClose());
          ws.close();
        }),
    );

    const mappedUri = "vscode-remote://ssh-remote+workstation/srv/repo/src/mapped.ts";
    const unmappedUri = "vscode-remote://ssh-remote+evil/srv/repo/src/secret.ts";
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.once("error", rejectOpen);
      ws.once("open", () => {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "ide/hello",
            params: {
              clientId: "stage3-wire-test",
              ide: "vscode",
              protocolVersion: 1,
              workspaces: [
                "vscode-remote://ssh-remote+workstation/srv/repo",
                "vscode-remote://ssh-remote+evil/srv/repo",
              ],
              capabilities: ["diagnostics"],
            },
          }),
        );
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { method?: string };
        if (msg.method === "bridge/welcome") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "ide/diagnosticsChanged",
              params: {
                fullSync: true,
                diagnostics: [
                  {
                    file: mappedUri,
                    uri: mappedUri,
                    line: 1,
                    column: 1,
                    severity: "error",
                    message: "MAPPED_REMOTE_OK",
                  },
                  {
                    file: unmappedUri,
                    uri: unmappedUri,
                    line: 1,
                    column: 1,
                    severity: "error",
                    message: "UNMAPPED_MUST_DROP",
                  },
                ],
              },
            }),
          );
          resolveOpen();
        }
      });
    });

    await vi.waitFor(() => {
      const ctx = bridge.getContext({ workspace: wsDir });
      expect(ctx.diagnostics.length).toBe(1);
      expect(ctx.diagnostics[0]?.file).toBe(localFile);
      expect(ctx.diagnostics[0]?.message).toBe("MAPPED_REMOTE_OK");
    });
  });
});
