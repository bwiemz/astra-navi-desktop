import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { ClusterFailoverController } from "../src/core/clusterFailover.ts";
import { ClusterRoutedChatSession } from "../src/core/clusterChatSession.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { LocalEngine } from "../src/core/engine.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import type { ProviderAdapter } from "../src/core/providers/types.ts";
import { ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { resolvePackagedReflexBinaryPath } from "../src/core/reflexCompiler.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { createRealtimeReflexHandlers } from "../src/daemon/handlers/realtimeReflexHandlers.ts";
import { startOpenAiPinnedPqcTestPeer } from "./helpers/clusterTestPeers.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 2 — Cluster Capability Parity & Truthful Resource Telemetry", () => {
  it(
    "4a. Cluster capability parity: preserves tool execution, beforeModelStep, and approval gating over live PQC-TLS cluster peer",
    async () => {
      const dataDir = makeTempDir("astra-cluster-parity-live-");
      const enc = new EncryptedStore({ dataDir, key: Buffer.alloc(32, 0x51) });
      const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });

      let serverCalls = 0;
      let sawSerializedToolsOnPeer = false;
      const cert = generateSelfSignedCertPem({
        commonName: "pqc-parity-peer",
        ipAddresses: ["127.0.0.1"],
        days: 2,
      });
      const peerServer = await startOpenAiPinnedPqcTestPeer({
        serverCertPem: cert.certPem,
        serverKeyPem: cert.keyPem,
        models: ["qwen3.5-9b"],
        onChatCompletion: (body, socket) => {
          serverCalls += 1;
          if (Array.isArray(body["tools"]) && body["tools"].length > 0) {
            sawSerializedToolsOnPeer = true;
          }
          const lines: string[] = [];
          if (serverCalls === 1) {
            lines.push(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_denied_1",
                          type: "function",
                          function: {
                            name: "protected_action",
                            arguments: JSON.stringify({ target: "prod-db" }),
                          },
                        },
                        {
                          index: 1,
                          id: "call_approved_2",
                          type: "function",
                          function: {
                            name: "safe_lookup",
                            arguments: JSON.stringify({ key: "status" }),
                          },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
              })}\n\n`,
            );
          } else {
            const messages = Array.isArray(body["messages"]) ? body["messages"] : [];
            const sawDeniedMsg = JSON.stringify(messages).includes("APPROVAL_DENIED");
            const sawApprovedMsg = JSON.stringify(messages).includes("SAFE_LOOKUP_OK");
            const replyText =
              sawDeniedMsg && sawApprovedMsg
                ? "Approval parity preserved: protected_action blocked and safe_lookup succeeded."
                : "Missing tool results.";
            lines.push(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: replyText }, finish_reason: "stop" }],
              })}\n\n`,
            );
          }
          lines.push("data: [DONE]\n\n");
          const sseBody = lines.join("");
          socket.write(
            "HTTP/1.1 200 OK\r\n" +
              "Content-Type: text/event-stream\r\n" +
              `Content-Length: ${Buffer.byteLength(sseBody, "utf8")}\r\n` +
              "Connection: close\r\n\r\n" +
              sseBody,
          );
          socket.end();
        },
      });

      try {
        await failover.upsertConfiguredPeer({
          id: "pqc-peer-1",
          label: "Pinned PQC Tool Peer",
          host: "127.0.0.1",
          port: peerServer.port,
          certPinSha256: peerServer.serverCertSha256,
          backend: "llama-server",
          role: "worker",
          modelId: "qwen3.5-9b",
        });

        const router = new ModelRouter({ clusterFailoverController: failover });
        router.registerProvider({
          id: "local-llama",
          locality: "local-gguf",
          getModelSpec: (modelId) => ({
            provider: "local-llama",
            modelId,
            label: modelId,
            locality: "local-gguf",
            supportsTools: true,
            supportsVision: false,
            supportsStructuredOutput: true,
            contextWindow: 8192,
          }),
          isAvailable: async () => ({ ok: true }),
          createSession: () => {
            throw new Error("not used");
          },
          complete: async () => ({
            text: "local fallback unused",
            provider: "local-llama",
            locality: "local-gguf",
            modelId: "qwen3.5-9b",
          }),
        });
        const engine = new LocalEngine({
          modelsDir: join(dataDir, "models"),
          choice: "small",
          contextSize: 8192,
          idleUnloadMs: 60_000,
          modelRouter: router,
          onStatus: () => undefined,
        });

        let protectedExecuted = false;
        let safeExecuted = false;
        let approvalChecks = 0;
        let beforeModelSteps = 0;

        const functions: ChatSessionModelFunctions = {
          protected_action: {
            description: "Protected mutation requiring explicit owner approval",
            params: { type: "object", properties: { target: { type: "string" } } },
            handler: async () => {
              approvalChecks += 1;
              // Simulate Astra's approval gate declining unapproved high-impact action:
              const approved = false;
              if (!approved) return "APPROVAL_DENIED: owner declined protected_action";
              protectedExecuted = true;
              return "MUTATED";
            },
          },
          safe_lookup: {
            description: "Safe read-only status lookup",
            params: { type: "object", properties: { key: { type: "string" } } },
            handler: async () => {
              approvalChecks += 1;
              safeExecuted = true;
              return "SAFE_LOOKUP_OK";
            },
          },
        };

        const session = await engine.session("You are Astra.");
        expect(session).toBeInstanceOf(ClusterRoutedChatSession);

        const reply = await session.prompt("Check status and try protected action", {
          functions,
          beforeModelStep: async () => {
            beforeModelSteps += 1;
          },
        });

        expect(sawSerializedToolsOnPeer).toBe(true);
        expect(serverCalls).toBe(2);
        expect(beforeModelSteps).toBeGreaterThanOrEqual(2);
        expect(approvalChecks).toBe(2);
        expect(protectedExecuted).toBe(false);
        expect(safeExecuted).toBe(true);
        expect(reply).toContain("Approval parity preserved");

        const meta = (session as ClusterRoutedChatSession).getLastRouteMetadata();
        expect(meta?.peerId).toBe("pqc-peer-1");
        expect(meta?.failedOverToLocal).toBe(false);
        expect(meta?.toolStepsExecuted).toBe(1);
        expect(meta?.beforeModelStepCalls).toBeGreaterThanOrEqual(2);

        await engine.dispose();
      } finally {
        await peerServer.close();
      }
    },
    testLimit(20_000),
  );

  it(
    "4b. Cluster capability parity: preserves identical tool execution & approval checks when failing over to local adapter",
    async () => {
      const dataDir = makeTempDir("astra-cluster-parity-failover-");
      const enc = new EncryptedStore({ dataDir, key: Buffer.alloc(32, 0x52) });
      const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });

      await failover.upsertConfiguredPeer({
        id: "unreachable-peer",
        label: "Down Peer",
        host: "127.0.0.1",
        port: 1,
        certPinSha256: "b".repeat(64),
        backend: "llama-server",
        role: "worker",
        modelId: "qwen3.5-9b",
      });

      let localCalls = 0;
      let sawToolsOnLocal = false;
      const localAdapter: ProviderAdapter = {
        id: "local-llama",
        locality: "local-gguf",
        getModelSpec: (modelId) => ({
          provider: "local-llama",
          modelId,
          label: modelId,
          locality: "local-gguf",
          supportsTools: true,
          supportsVision: false,
          supportsStructuredOutput: true,
          contextWindow: 8192,
        }),
        isAvailable: async () => ({ ok: true }),
        createSession: () => {
          throw new Error("not used");
        },
        complete: async (req) => {
          localCalls += 1;
          if (req.tools && Object.keys(req.tools).length > 0) sawToolsOnLocal = true;
          if (localCalls === 1) {
            return {
              text: "",
              provider: "local-llama",
              locality: "local-gguf",
              modelId: "qwen3.5-9b",
              toolCalls: [{ id: "local_tc_1", name: "check_health", params: {} }],
            };
          }
          const sawToolOutput = JSON.stringify(req.messages).includes("LOCAL_TOOL_VERIFIED");
          return {
            text: sawToolOutput ? "Failover tool execution succeeded." : "Missing tool result",
            provider: "local-llama",
            locality: "local-gguf",
            modelId: "qwen3.5-9b",
          };
        },
      };

      const router = new ModelRouter({ clusterFailoverController: failover });
      router.registerProvider(localAdapter);

      const engine = new LocalEngine({
        modelsDir: join(dataDir, "models"),
        choice: "small",
        contextSize: 8192,
        idleUnloadMs: 60_000,
        modelRouter: router,
        onStatus: () => undefined,
      });

      let handlerRuns = 0;
      const session = await engine.session("You are Astra.");
      const reply = await session.prompt("Run health check", {
        functions: {
          check_health: {
            description: "Check local health",
            params: { type: "object", properties: {} },
            handler: async () => {
              handlerRuns += 1;
              return "LOCAL_TOOL_VERIFIED";
            },
          },
        },
      });

      expect(sawToolsOnLocal).toBe(true);
      expect(handlerRuns).toBe(1);
      expect(reply).toContain("Failover tool execution succeeded");
      const meta = (session as ClusterRoutedChatSession).getLastRouteMetadata();
      expect(meta?.failedOverToLocal).toBe(true);
      expect(meta?.toolStepsExecuted).toBe(1);
      await engine.dispose();
    },
    testLimit(20_000),
  );

  it(
    "5. Truthful resource telemetry: distinguishes configured targets from live measured performance across RealtimeReflex & ResourceGovernor",
    async () => {
      const dir = makeTempDir("astra-truthful-telemetry-");
      const config = new ConfigStore(join(dir, "config.json"));
      await config.load();

      const reflexBin = resolvePackagedReflexBinaryPath();
      const reflex = createRealtimeReflexHandlers({
        config,
        isLocked: () => false,
        getResourceGovernor: () => null,
        getGameWatch: () => null,
        ...(reflexBin ? { reflexBinaryPath: reflexBin } : {}),
      });

      try {
        // Before any frame/tick is measured, telemetry MUST NOT present configured 60/15 Hz targets as measured rates!
        const idleStatus = await reflex.getStatus();
        expect(idleStatus.telemetry.sampleCount).toBe(0);
        expect(idleStatus.telemetry.s0CadenceHz).toBe(0);
        expect(idleStatus.telemetry.s1CadenceHz).toBe(0);
        expect(idleStatus.telemetry.configuredTargets).toEqual({
          s0CadenceHz: 60,
          s1CadenceHz: 15,
          captureFps: 60,
        });
        expect(idleStatus.telemetry.measuredPerformance?.hasSamples).toBe(false);
        expect(idleStatus.telemetry.measuredPerformance?.s0CadenceHz).toBeNull();
        expect(idleStatus.telemetry.measuredPerformance?.p2aP50Ms).toBeNull();
        expect(idleStatus.telemetry.measuredPerformance?.lastMeasuredAtMs).toBeNull();

        // After real ticks arrive, measuredPerformance reflects real measured cadence & latency!
        if (reflexBin) {
          const luma = new Uint8Array(32 * 24).fill(128);
          await reflex.feedObservedFrame({ width: 32, height: 24, luma, atMs: Date.now() });
          await new Promise((r) => setTimeout(r, 20));
          await reflex.feedObservedFrame({ width: 32, height: 24, luma, atMs: Date.now() });
          const activeStatus = await reflex.getStatus();
          expect(activeStatus.telemetry.sampleCount).toBeGreaterThanOrEqual(2);
          expect(activeStatus.telemetry.measuredPerformance?.hasSamples).toBe(true);
          expect(activeStatus.telemetry.measuredPerformance?.s0CadenceHz ?? 0).toBeGreaterThan(0);
          expect(activeStatus.telemetry.measuredPerformance?.p2aP50Ms).not.toBeNull();
          expect(activeStatus.telemetry.measuredPerformance?.lastMeasuredAtMs).not.toBeNull();
        }
      } finally {
        await reflex.dispose();
      }

      // ResourceGovernor separates static configured budget targets from live measured hardware readings:
      const gov = new ResourceGovernor({
        hardwareProfile: null,
        vramBudgetProfile: "16gb",
      });
      const unprobedSnap = gov.getSnapshot();
      expect(unprobedSnap.telemetryTruth.configuredTargets.vramTier).toBe("16gb");
      expect(unprobedSnap.telemetryTruth.configuredTargets.nominalVramBytes).toBeGreaterThan(0);
      expect(unprobedSnap.telemetryTruth.measuredPerformance.vramMeasuredFromGpu).toBe(false);
      expect(unprobedSnap.telemetryTruth.measuredPerformance.totalVramBytes).toBeNull();
      expect(unprobedSnap.telemetryTruth.measuredPerformance.liveGpuTempC).toBeNull();
      expect(unprobedSnap.telemetryTruth.measuredPerformance.trackedSlotBytesAreEstimates).toBe(true);
      expect(unprobedSnap.telemetryTruth.measuredPerformance.processRssBytes).toBeGreaterThan(0);

      const thermalSampledAt = Date.now();
      const gpuReading = {
        gpuIndex: 0,
        name: "Test GPU",
        source: "nvml" as const,
        temperatureC: 52,
        vramUsedMiB: 5_120,
        vramTotalMiB: 16_384,
        vramUtilizationPct: 31.25,
        gpuUtilizationPct: 24,
        powerDrawWatts: 45,
        sampledAtMs: thermalSampledAt,
      };
      await gov.applyThermalVramSnapshot({
        sampledAtMs: thermalSampledAt,
        source: "nvml",
        gpus: [gpuReading],
        primary: gpuReading,
        maxTemperatureC: 52,
        maxVramUtilizationPct: 31.25,
      });
      const probedSnap = gov.getSnapshot();
      expect(probedSnap.telemetryTruth.measuredPerformance.liveGpuTempC).toBe(52);
      expect(probedSnap.telemetryTruth.measuredPerformance.liveGpuVramUsedBytes).toBe(5_120 * 1024 * 1024);
      expect(probedSnap.telemetryTruth.measuredPerformance.liveThermalSampledAtMs).not.toBeNull();
    },
    testLimit(20_000),
  );
});
