import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CrashHealthStore } from "../src/core/crashReport.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { InterruptionTelemetryStore } from "../src/core/interruptionTelemetry.ts";
import { SignedUpdater } from "../src/core/signedUpdater.ts";

const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  },
}));

const { BETA_TELEMETRY_IPC_CHANNELS, registerBetaTelemetryIpc } = await import(
  "../src/main/betaTelemetryIpc.ts"
);

const tempDirs: string[] = [];

afterEach(async () => {
  handlers.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("betaTelemetryIpc trusted-window and locked-storage enforcement", () => {
  it("rejects untrusted senders and locked storage mutations while serving GPU quant, updater, crash preview, and interruption telemetry", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-beta-ipc-"));
    tempDirs.push(root);
    const enc = new EncryptedStore({ dataDir: join(root, "data"), key: randomBytes(32) });

    const updater = new SignedUpdater({
      encryptedStore: enc,
      currentVersion: "1.0.0-beta.2",
      stagingDir: join(root, "updates"),
      env: {},
      exists: () => false,
    });
    const crashStore = new CrashHealthStore({ encryptedStore: enc });
    const interruptionStore = new InterruptionTelemetryStore({ encryptedStore: enc });

    let locked = false;
    registerBetaTelemetryIpc({
      fromTrustedWindow: (ev) => (ev as { trusted?: boolean }).trusted === true,
      assertDataUnlocked: (label) => {
        if (locked) throw new Error(`Locked before ${label}`);
      },
      signedUpdater: () => updater,
      crashHealthStore: () => crashStore,
      interruptionTelemetry: () => interruptionStore,
      detectGpuOverride: async () => ({
        available: true,
        hasBlackwellSm120: true,
        gpus: [
          {
            name: "NVIDIA RTX PRO 4500 Blackwell",
            computeCapMajor: 12,
            computeCapMinor: 0,
            computeCap: "12.0",
            smArch: "sm_120",
            memoryTotalMiB: 32623,
            driverVersion: "620.85.02",
            isBlackwellSm120: true,
          },
        ],
        primaryGpu: {
          name: "NVIDIA RTX PRO 4500 Blackwell",
          computeCapMajor: 12,
          computeCapMinor: 0,
          computeCap: "12.0",
          smArch: "sm_120",
          memoryTotalMiB: 32623,
          driverVersion: "620.85.02",
          isBlackwellSm120: true,
        },
      }),
      probeFp4Override: async () => ({
        probed: true,
        binaryPath: "/usr/local/lib/ollama/llama-server",
        version: "0.4.1-dev",
        cudaBackendPath: "/usr/local/lib/ollama/cuda_v13/libggml-cuda.so",
        mxfp4Supported: true,
        nvfp4Supported: true,
        blackwellNativeFp4Compiled: true,
        quantizeMxfp4MoeSupported: true,
        evidence: ["BLACKWELL_NATIVE_FP4"],
        reason: "probed",
      }),
    });

    const invoke = (channel: string, event: unknown, arg?: unknown) => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler ${channel}`);
      return arg === undefined ? fn(event) : fn(event, arg);
    };

    const untrusted = { trusted: false };
    const trusted = { trusted: true };

    await expect(invoke(BETA_TELEMETRY_IPC_CHANNELS.updaterStatus, untrusted)).rejects.toThrow(
      "Not allowed from here.",
    );

    // Omitting artifactAvailable fails closed even if evalNonRegressionVerified=true!
    const gpuFailClosed = (await invoke(BETA_TELEMETRY_IPC_CHANNELS.gpuQuantStatus, trusted, {
      preferredQuant: "NVFP4",
      optInFp4: true,
      evalNonRegressionVerified: true,
    })) as { resolution: { effectiveQuant: string; fallbackOccurred: boolean; promotionGatePassed: boolean } };
    expect(gpuFailClosed.resolution.effectiveQuant).toBe("Q4_K_M");
    expect(gpuFailClosed.resolution.fallbackOccurred).toBe(true);
    expect(gpuFailClosed.resolution.promotionGatePassed).toBe(false);

    const gpuRes = (await invoke(BETA_TELEMETRY_IPC_CHANNELS.gpuQuantStatus, trusted, {
      preferredQuant: "NVFP4",
      optInFp4: true,
      evalNonRegressionVerified: false,
    })) as { resolution: { effectiveQuant: string; fallbackOccurred: boolean } };
    expect(gpuRes.resolution.effectiveQuant).toBe("Q4_K_M");
    expect(gpuRes.resolution.fallbackOccurred).toBe(true);

    locked = true;
    await expect(
      invoke(BETA_TELEMETRY_IPC_CHANNELS.updaterSetChannel, trusted, { channel: "beta" }),
    ).rejects.toThrow("Locked before changing the update channel");
    locked = false;

    const betaStatus = (await invoke(BETA_TELEMETRY_IPC_CHANNELS.updaterSetChannel, trusted, {
      channel: "beta",
    })) as { channel: string };
    expect(betaStatus.channel).toBe("beta");

    // Crash report preview + export flow via IPC
    const crash = await crashStore.recordCrash({
      error: new Error("Failed at /home/alice/test.ts 192.168.50.14"),
      appVersion: "1.0.0-beta.2",
      channel: "beta",
    });
    await invoke(BETA_TELEMETRY_IPC_CHANNELS.crashReportsSetEnabled, trusted, {
      enabled: true,
    });
    const preview = (await invoke(BETA_TELEMETRY_IPC_CHANNELS.crashReportPreview, trusted, {
      crashId: crash.id,
    })) as { approvalDigest: string; piiAudit: { passed: boolean } };
    expect(preview.piiAudit.passed).toBe(true);
    const exported = (await invoke(BETA_TELEMETRY_IPC_CHANNELS.crashReportExport, trusted, {
      approvalDigest: preview.approvalDigest,
    })) as { ok: boolean };
    expect(exported.ok).toBe(true);

    // Interruption telemetry reaction & JSONL export via IPC
    await interruptionStore.recordInterruption({
      triggerKind: "agenda",
      foregroundApp: "SecretDoc - Code",
      gameModeActive: false,
      attentionState: "idle_at_desk",
      decision: "deliver_desktop",
    });
    await invoke(BETA_TELEMETRY_IPC_CHANNELS.interruptionRecordReaction, trusted, {
      reaction: "engaged",
    });
    const jsonl = (await invoke(
      BETA_TELEMETRY_IPC_CHANNELS.interruptionExportJsonl,
      trusted,
    )) as string;
    expect(jsonl).toContain('"userReaction":"engaged"');
    expect(jsonl).not.toContain("SecretDoc");
  });
});
