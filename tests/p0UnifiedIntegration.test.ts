import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCachedHardwareProfile } from "../src/cli/customModels.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  CustomBrainModelManager,
  validateEnterpriseEndpointUrl,
} from "../src/core/customBrainModel.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { pickOnDiskAutoBrainFallback } from "../src/core/engine.ts";
import {
  BRAIN_MODELS,
  MOE_WORKSTATION_MODELS,
  pickAutomatically,
  resolveBrain,
} from "../src/core/models.ts";
import { NO_OS_KEYRING_ENV } from "../src/core/secrets.ts";
import { collectConfigRedactionLists } from "../src/core/supportBundle.ts";
import { attachOrStartDaemon } from "../src/daemon/attachedClient.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { resolveUnifiedDesktopKeyring } from "../src/main/safeStorageKeyring.ts";
import { SettingsPatchSchema } from "../src/main/settingsSchema.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import { computeComposedIgnoreMouseEvents } from "../src/renderer/src/conversation.ts";
import {
  classifyEndpointLocality,
  CUSTOM_BRAIN_RPC_METHODS,
  type CustomBrainBindEndpointResponse,
  type CustomBrainBindLocalResponse,
  type CustomBrainListResponse,
  type CustomBrainRemoveResponse,
  type CustomBrainSetActiveResponse,
  type HardwareRecommendProfileResponse,
} from "../src/shared/customBrainIpc.ts";
import { resolveMainWindowIgnoreMouseEvents } from "../src/shared/ipc.ts";
import { makeRig, newDaemon, ipcTokenFile } from "./helpers/zpDataDir.ts";

const tempDirs: string[] = [];
const openDaemons: AstraDaemon[] = [];

afterEach(async () => {
  while (openDaemons.length > 0) {
    const d = openDaemons.pop();
    if (d) await d.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function makeValidGgufBytes(tag: string): Buffer {
  const buf = Buffer.alloc(128, 0);
  buf.write("GGUF", 0, "ascii");
  buf.writeUInt32LE(3, 4);
  buf.write(tag, 16, "utf8");
  return buf;
}

describe("Phase 0 Unified Companion Foundations Integration", () => {
  it("wires ResourceGovernor, CustomBrainModelManager 8 RPCs, BinaryAudioPlane, reverse-RPC, deferred Recovery Key, spatial cursor, and T-1/S-1 chat RPCs end-to-end", async () => {
    const rig = await makeRig("astra-p0-unified-", tempDirs);
    const daemon = newDaemon(rig, { ipc: true });
    openDaemons.push(daemon);
    await daemon.start();

    expect(daemon.getResourceGovernor()).not.toBeNull();
    expect(daemon.getCustomBrainManager()).not.toBeNull();
    expect(daemon.getCompanionState()).not.toBeNull();
    expect(daemon.getSpatialBinder()).not.toBeNull();
    expect(daemon.getIpcServer()?.getBinaryAudioPlane()).not.toBeNull();

    const reverseCalls: string[] = [];
    // Found from the data folder, as the desktop app finds it: the daemon listens where
    // resolveDaemonSocketPath() says, which is a pipe named for the account on Windows, not
    // <data>/daemon.sock (a path the client turns into another pipe nobody listens on).
    const handle = await attachOrStartDaemon({
      dataDir: rig.dataDir,
      tokenFile: ipcTokenFile(rig),
      createEmbeddedDaemon: () => {
        throw new Error("Should attach to running daemon, not spawn embedded");
      },
      reverseHandlers: {
        "ui.browserSearch": async (params) => {
          reverseCalls.push(`ui.browserSearch:${String(params["words"] ?? "")}`);
          return [{ title: "Local Result", url: "https://example.com", snippet: "ok" }];
        },
      },
    });
    expect(handle.mode).toBe("attached");
    if (handle.mode !== "attached") return;

    const { client } = handle;
    try {
      // 1. BinaryAudioPlane attaches over authenticated socket and respects handsOff.set
      const audio = await client.openAudioPlane();
      expect(audio.isConnected()).toBe(true);
      await client.setHandsOff(true);
      expect(daemon.getIpcServer()?.getBinaryAudioPlane()?.isHandsOff()).toBe(true);
      await client.setHandsOff(false);
      expect(daemon.getIpcServer()?.getBinaryAudioPlane()?.isHandsOff()).toBe(false);

      // 2. Deferred Recovery Key prompt stays false on brand-new empty install
      const rkInitial = await client.recoveryKeyStatus();
      expect(rkInitial.pending).toBe(true);
      expect(rkInitial.hasSavedUserData).toBe(false);
      expect(rkInitial.shouldPrompt).toBe(false);

      // 3. Reverse-RPC reaches attached desktop client
      expect(daemon.getIpcServer()?.hasReverseRpcClient()).toBe(true);
      const revRes = await daemon
        .getIpcServer()
        ?.callClient<Array<{ title: string }>>("ui.browserSearch", { words: "astra" });
      expect(revRes?.[0]?.title).toBe("Local Result");
      expect(reverseCalls).toEqual(["ui.browserSearch:astra"]);

      // 4. Spatial cursor IPC update & clear wire into live SpatialContextBinder
      await client.call("spatial.updateCursor", { x: 420, y: 240 });
      await client.call("spatial.clearCursor");

      // 5. T-1 & S-1 daemon RPCs respond cleanly
      const taint = await client.call<{
        tainted: boolean;
        readOutsideText: boolean;
        visualTaint: boolean;
      }>("chat.getContextTaint");
      expect(taint.tainted).toBe(false);
      const cleared = await client.call<{ cleared: boolean }>("chat.clearContextTaint");
      expect(cleared.cleared).toBe(true);
      const forgotten = await client.call<{ ok: boolean; forgotten: boolean }>(
        "chat.forgetCompanionState",
      );
      expect(forgotten.ok).toBe(true);

      // 6. All 8 BYO Custom Brain & ResourceGovernor RPCs match CustomBrainRpcMap 1:1
      const listed0 = await client.call<CustomBrainListResponse>(CUSTOM_BRAIN_RPC_METHODS.list);
      expect(listed0.models).toEqual([]);
      expect(listed0.activeCustomBrainId).toBeNull();

      // importHf MUST refuse without explicit userConsented: true
      await expect(
        client.call(CUSTOM_BRAIN_RPC_METHODS.importHf, {
          source: "hf://org/repo/model-Q4_K_M.gguf",
          userConsented: false,
        }),
      ).rejects.toThrow(/consent/i);

      // bindLocal -> setActive -> remove
      const ggufDir = await mkdtemp(join(tmpdir(), "astra-p0-gguf-"));
      tempDirs.push(ggufDir);
      const ggufPath = join(ggufDir, "LocalTest-Q4_K_M.gguf");
      await writeFile(ggufPath, makeValidGgufBytes("p0-unified"));

      const boundLocal = await client.call<CustomBrainBindLocalResponse>(
        CUSTOM_BRAIN_RPC_METHODS.bindLocal,
        { filePath: ggufPath, label: "Local Test 9B", activate: true },
      );
      expect(boundLocal.entry.kind).toBe("local-gguf");
      expect(daemon.getConfigStore().value.brain).toBe(`custom:${boundLocal.entry.id}`);

      const boundEp = await client.call<CustomBrainBindEndpointResponse>(
        CUSTOM_BRAIN_RPC_METHODS.bindEndpoint,
        {
          baseUrl: "http://127.0.0.1:8080/v1",
          modelId: "qwen3.5-9b",
          label: "Loopback vLLM",
          apiKeyEnv: "VLLM_API_KEY",
        },
      );
      expect(boundEp.entry.kind).toBe("enterprise-openai");
      expect(boundEp.locality?.scope).toBe("local-loopback");

      const deactivated = await client.call<CustomBrainSetActiveResponse>(
        CUSTOM_BRAIN_RPC_METHODS.setActive,
        { id: null },
      );
      expect(deactivated.activeCustomBrainId).toBeNull();
      expect(daemon.getConfigStore().value.brain).toBe("auto");

      const removedLocal = await client.call<CustomBrainRemoveResponse>(
        CUSTOM_BRAIN_RPC_METHODS.remove,
        { id: boundLocal.entry.id },
      );
      expect(removedLocal.removed).toBe(true);
      expect(existsSync(ggufPath)).toBe(true); // user-owned bindLocal file is never deleted

      const profileRes = await client.call<HardwareRecommendProfileResponse>(
        CUSTOM_BRAIN_RPC_METHODS.recommendProfile,
        { vramBudgetProfile: "16gb", cpuRamCapMb: 8192, apply: true },
      );
      expect(profileRes.configuredProfile).toBe("16gb");
      expect(profileRes.configuredCpuRamCapMb).toBe(8192);
      expect(profileRes.recommendation.tier).toBe("16gb");
      expect(profileRes.snapshot.tier).toBe("16gb");

      // Saving a real memory flips Recovery Key prompt readiness to true
      await mkdir(rig.workspace, { recursive: true });
      await daemon.getMemoryStore()?.learn("topic", "Monitor Preferences", [
        "Prefers dark theme on monitors",
      ]);
      const rkAfter = await client.recoveryKeyStatus();
      expect(rkAfter.hasSavedUserData).toBe(true);
      expect(rkAfter.shouldPrompt).toBe(true);
    } finally {
      await handle.dispose();
    }
  });

  it("Blocker 1: ASTRA_NAVI_NO_OS_KEYRING=1 bypasses OS keyring and safeStorage completely", () => {
    const isEncryptionAvailable = vi.fn(() => true);
    const osKeyringFactory = vi.fn();
    const resolved = resolveUnifiedDesktopKeyring({
      dataDir: "/tmp/astra-no-keyring-data",
      keystoreDir: "/tmp/astra-no-keyring-ks",
      platform: "linux",
      env: { [NO_OS_KEYRING_ENV]: "1" },
      safeStorage: {
        isEncryptionAvailable,
        encryptString: vi.fn(),
        decryptString: vi.fn(),
      },
      osKeyringFactory,
    });
    expect(resolved.source).toBe("none");
    expect(resolved.keyring).toBeUndefined();
    expect(resolved.secretBackend.safeStorageAvailable).toBe(false);
    expect(resolved.secretBackend.hasSecretService).toBe(false);
    expect(isEncryptionAvailable).not.toHaveBeenCalled();
    expect(osKeyringFactory).not.toHaveBeenCalled();
  });

  it("Blocker 2 & Minor 8: #custom-hf-preview uses column banner layout and keeps Linux-only & Companion copy accurate", () => {
    const settingsHtml = readFileSync(join(process.cwd(), "src/renderer/settings.html"), "utf8");
    const settingsCss = readFileSync(join(process.cwd(), "src/renderer/src/settings.css"), "utf8");
    expect(settingsHtml).toMatch(/id="custom-hf-preview"[^>]*class="banner banner-column"/);
    expect(settingsCss).toContain(".banner.banner-column");
    expect(settingsCss).toContain("flex-direction: column;");
    expect(settingsHtml).toMatch(/linux[- ]only/i);
    expect(settingsHtml).toContain(
      "Talk, voice and tools. She asks before she acts and watches nothing.",
    );
  });

  it("Blocker 3: 32 GB auto defaults to dense 27B Large (35B-A3B stays explicit opt-in) and prefers compatible on-disk brain", async () => {
    const GIB = 1024 ** 3;
    const picked32 = pickAutomatically(32 * GIB);
    expect(picked32.id).toBe("large");
    expect(picked32.fileName).toBe(BRAIN_MODELS.large.fileName);

    const optInMoe = resolveBrain("qwen3.5-35b-a3b-moe", "/models", 32 * GIB);
    expect(optInMoe.download?.fileName).toBe(MOE_WORKSTATION_MODELS.largeMoe.fileName);

    const modelsDir = await mkdtemp(join(tmpdir(), "astra-p0-auto-ondisk-"));
    tempDirs.push(modelsDir);
    const standardPath = join(modelsDir, BRAIN_MODELS.standard.fileName);
    await writeFile(standardPath, makeValidGgufBytes("9b-disk"));
    const chosen = resolveBrain("auto", modelsDir, 32 * GIB);
    expect(chosen.download?.fileName).toBe(BRAIN_MODELS.large.fileName);
    const fallback = await pickOnDiskAutoBrainFallback({
      chosen,
      modelsDir,
      totalVramBytes: 32 * GIB,
      isDownloadedFn: async (m) => m.path === standardPath && existsSync(m.path),
    });
    expect(fallback?.download?.fileName).toBe(BRAIN_MODELS.standard.fileName);
  });

  it("Blocker 4: click-through never latches from userLock, resets on solid-docked, and disables silhouette pass-through on Linux", () => {
    // Renderer sends pure silhouette/UI state (userLock: false, perchDodging: false),
    // so hovering over avatar/UI while userLock is toggled off never leaves silhouette latched true.
    const overAvatar = computeComposedIgnoreMouseEvents({
      userLock: false,
      perchDodging: false,
      windowMode: "floating",
      overInteractiveUi: false,
      overAvatarSilhouette: true,
      hasModel: true,
    });
    expect(overAvatar.ignore).toBe(false);

    // Linux: automatic silhouette pass-through is disabled (prevents { forward: true } deadlock),
    // while explicit Click-Through Lock and Window Perching dodge remain 100% functional.
    expect(
      resolveMainWindowIgnoreMouseEvents({
        platform: "linux",
        windowMode: "floating",
        userClickThrough: false,
        perchDodging: false,
        silhouettePassThrough: true,
      }),
    ).toEqual({ ignore: false, forward: false, effectiveSilhouettePassThrough: false });

    expect(
      resolveMainWindowIgnoreMouseEvents({
        platform: "linux",
        windowMode: "floating",
        userClickThrough: true,
        perchDodging: false,
        silhouettePassThrough: false,
      }),
    ).toEqual({ ignore: true, forward: true, effectiveSilhouettePassThrough: false });

    expect(
      resolveMainWindowIgnoreMouseEvents({
        platform: "linux",
        windowMode: "floating",
        userClickThrough: false,
        perchDodging: true,
        silhouettePassThrough: false,
      }),
    ).toEqual({ ignore: true, forward: true, effectiveSilhouettePassThrough: false });

    // Windows/macOS floating mode supports silhouette pass-through, and solid-docked resets it.
    expect(
      resolveMainWindowIgnoreMouseEvents({
        platform: "win32",
        windowMode: "floating",
        userClickThrough: false,
        perchDodging: false,
        silhouettePassThrough: true,
      }),
    ).toEqual({ ignore: true, forward: true, effectiveSilhouettePassThrough: true });

    expect(
      resolveMainWindowIgnoreMouseEvents({
        platform: "win32",
        windowMode: "solid-docked",
        userClickThrough: false,
        perchDodging: false,
        silhouettePassThrough: true,
      }),
    ).toEqual({ ignore: false, forward: false, effectiveSilhouettePassThrough: false });
  });

  it("Blocker 5: parseCachedHardwareProfile unwraps { version: 1, benchmarkedAt, profile } cache files", () => {
    const GIB = 1024 ** 3;
    const unwrapped = parseCachedHardwareProfile({
      version: 1,
      benchmarkedAt: "2026-12-07T00:00:00.000Z",
      profile: {
        gpuName: "NVIDIA RTX PRO 4500",
        totalVramBytes: 32 * GIB,
        freeVramBytes: 30 * GIB,
        systemRamBytes: 64 * GIB,
        cpuThreads: 24,
        activeGameOrRender: false,
        platform: "linux",
        gpuVendor: "nvidia",
      },
    });
    expect(unwrapped?.gpuName).toBe("NVIDIA RTX PRO 4500");
    expect(unwrapped?.totalVramBytes).toBe(32 * GIB);
    expect(parseCachedHardwareProfile({ version: 1 })).toBeNull();
  });

  it("Minor 1: voice mute suppresses playMicroFiller cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-p0-voice-mute-"));
    tempDirs.push(dir);
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({ voice: { ...config.value.voice, speak: "always" } });
    const sent: unknown[] = [];
    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () => null,
      sendToWindow: (_ch, payload) => sent.push(payload),
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
    });
    try {
      controller.setMuted({ voice: true });
      expect(controller.muteState().voice).toBe(true);
      expect(controller.playMicroFiller("wake")).toBe(false);
      expect(controller.playMicroFiller("activity")).toBe(false);
      expect(sent.filter((p) => (p as { type?: string })?.type === "audio")).toHaveLength(0);
    } finally {
      controller.dispose();
    }
  });

  it("Minor 3: headless locked-boot serveIpcWhileLocked binds IPC and unlocks live via auth.unlockWithPassphrase without socket collision", async () => {
    const rig = await makeRig("astra-p0-locked-ipc-", tempDirs);
    const passphrase = "phase0-headless-unlock-passphrase";
    const seeder = new EncryptedStore({
      dataDir: rig.dataDir,
      passphrase,
      secretBackend: {
        platform: "linux",
        safeStorageAvailable: false,
        hasSecretService: false,
      },
    });
    seeder.verifyKeyAccess();

    const socketPath = join(rig.dataDir, "daemon.sock");
    const tokenFile = ipcTokenFile(rig);
    const daemon = new AstraDaemon({
      dataDirOverride: rig.dataDir,
      workspaceDirOverride: rig.workspace,
      runtimeDirOverride: join(rig.root, "runtime"),
      cacheDirOverride: join(rig.root, "cache"),
      socketPath,
      tokenFile,
      secretBackend: {
        platform: "linux",
        safeStorageAvailable: false,
        hasSecretService: false,
      },
      serveIpcWhileLocked: true,
      skipBackgroundTimers: true,
    });
    openDaemons.push(daemon);
    await daemon.start();

    expect(daemon.isLocked()).toBe(true);
    expect(daemon.getIpcServer()).not.toBeNull();

    const client = new DaemonIpcClient({ socketPath, tokenFile });
    await client.connect();
    try {
      const before = await client.call<{ unlocked: boolean; state: string }>("auth.unlockStatus");
      expect(before.unlocked).toBe(false);
      expect(before.state).toBe("locked_passphrase_required");

      // Data RPCs fail closed while locked.
      await expect(client.call(CUSTOM_BRAIN_RPC_METHODS.list)).rejects.toThrow(/locked/i);

      // Unlocking live finishes daemon boot reusing the already-bound IPC socket cleanly.
      const unlocked = await client.call<{ ok: boolean; status: { unlocked: boolean } }>(
        "auth.unlockWithPassphrase",
        { passphraseBase64: Buffer.from(passphrase, "utf8").toString("base64") },
      );
      expect(unlocked.ok).toBe(true);
      expect(unlocked.status.unlocked).toBe(true);
      expect(daemon.isLocked()).toBe(false);

      // The exact same live socket immediately serves full daemon RPCs.
      const listed = await client.call<CustomBrainListResponse>(CUSTOM_BRAIN_RPC_METHODS.list);
      expect(listed.models).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("Minor 4 & Minor 7: blocks IPv4-mapped IPv6 SSRF, checks importHf HEAD status, scrubs customBrain baseUrls, and aligns cpuRamCapMb max", async () => {
    for (const blocked of [
      "http://[::ffff:169.254.169.254]/v1",
      "https://[::ffff:a9fe:a9fe]/v1",
      "http://[::ffff:fe80:0]/v1",
      "http://[::ffff:127.0.0.1]:8080/v1",
      "http://[64:ff9b::169.254.169.254]/v1",
    ]) {
      expect(validateEnterpriseEndpointUrl(blocked).ok).toBe(false);
      expect(classifyEndpointLocality(blocked).scope).toBe("invalid");
    }

    const modelsDir = await mkdtemp(join(tmpdir(), "astra-p0-hf-404-"));
    tempDirs.push(modelsDir);
    const cfg = new ConfigStore(join(modelsDir, "config.json"));
    await cfg.load();
    const mgr = new CustomBrainModelManager({
      modelsDir,
      config: {
        getRegistry: () => cfg.value.customBrain,
        setRegistry: async (next) => {
          await cfg.update({ customBrain: next });
        },
      },
      fetchImpl: (async () => new Response(null, { status: 404 })) as typeof fetch,
      dnsLookup: async () => [{ address: "13.35.12.1", family: 4 }],
    });
    await expect(
      mgr.importHf({
        source: "hf://unsloth/nonexistent-repo/model-Q4_K_M.gguf",
        userConsented: true,
        skipDiskCheck: true,
      }),
    ).rejects.toThrow(/HTTP 404/);

    const redacted = collectConfigRedactionLists({
      customBrain: {
        models: [{ baseUrl: "https://vllm.corp-secret.internal:8443/v1" }],
      },
    });
    expect(redacted.identifiers).toContain("https://vllm.corp-secret.internal:8443/v1");

    expect(SettingsPatchSchema.safeParse({ hardware: { cpuRamCapMb: 262_144 } }).success).toBe(
      true,
    );
    expect(SettingsPatchSchema.safeParse({ hardware: { cpuRamCapMb: 262_145 } }).success).toBe(
      false,
    );
  });
});
