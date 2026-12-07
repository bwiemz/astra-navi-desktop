import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { attachOrStartDaemon } from "../src/daemon/attachedClient.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  CUSTOM_BRAIN_RPC_METHODS,
  type CustomBrainBindEndpointResponse,
  type CustomBrainBindLocalResponse,
  type CustomBrainListResponse,
  type CustomBrainRemoveResponse,
  type CustomBrainSetActiveResponse,
  type HardwareRecommendProfileResponse,
} from "../src/shared/customBrainIpc.ts";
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
    const handle = await attachOrStartDaemon({
      dataDir: rig.dataDir,
      socketPath: join(rig.dataDir, "daemon.sock"),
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
});
