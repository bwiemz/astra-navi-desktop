import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/core/config.ts";
import { PROFILE_STATE_FILES } from "../src/core/profileBackup.ts";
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
