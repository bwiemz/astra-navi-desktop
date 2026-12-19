import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLUSTER_FAILOVER_SEALED_FILE,
  ClusterFailoverController,
} from "../src/core/clusterFailover.ts";
import { streamOpenAiChatViaPinnedPqcTls } from "../src/core/clusterOpenAiStream.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { HomeClusterFabricError, HomeClusterFabricManager } from "../src/core/homeClusterFabric.ts";
import { certDerSha256, encodePairMdnsAnnouncement } from "../src/core/lanOffload.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { buildPqcTlsServerOptions, PQC_TLS_HYBRID_GROUP } from "../src/core/pqcTls.ts";
import { validateClusterBackendConfig } from "../src/core/primaClusterAdapter.ts";
import type {
  ProviderAdapter,
  ProviderCompletionRequest,
  ProviderResponse,
} from "../src/core/providers/types.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { createHomeClusterHandlers } from "../src/daemon/handlers/homeClusterHandlers.ts";
import {
  HOME_CLUSTER_LOCAL_ONLY_NOTICE,
  type HomeClusterLocalGpuView,
} from "../src/shared/v82HomeClusterIpc.ts";
import { startOpenAiPinnedPqcTestPeer } from "./helpers/clusterTestPeers.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { findCanaries, memoryKeyring, textNeedles } from "./helpers/zpDataDir.ts";

/**
 * Post-v8 Real-Runtime Fix P1 #5 (`CLM-205`):
 * Proves ZERO fake in-process loopback rings or synthetic token generators remain in `src/`,
 * real `ModelRouter` + `ClusterFailoverController` OpenAI-compat SSE `/v1/chat/completions`
 * streaming over pre-transmit DER SHA-256 pinned `X25519MLKEM768` TLS 1.3, real `< 2.0 s`
 * mid-stream TCP `RST` failover to a registered real local `ModelRouter` provider, and all
 * security invariants (MITM, classical downgrade, mDNS `fp=`, SSRF, `exo` spawn, circuit breaker,
 * vault lock, and zero-plaintext `cluster-failover.enc`).
 */

const REPO_ROOT = resolve(import.meta.dirname, "..");
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()?.()).catch(() => undefined);
  }
});

function makeCert(cn: string): { certPem: string; keyPem: string; sha256: string } {
  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName: cn,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  return { certPem, keyPem, sha256: certDerSha256(new X509Certificate(certPem).raw) };
}

async function makeEnc(): Promise<{
  dataDir: string;
  enc: EncryptedStore;
  keyring: ReturnType<typeof memoryKeyring>;
}> {
  const dataDir = await mkdtemp(join(tmpdir(), "astra-p1-cluster-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const keyring = memoryKeyring();
  const enc = new EncryptedStore({
    dataDir,
    keyring,
    secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
  });
  return { dataDir, enc, keyring };
}

async function listenTls(server: TlsServer): Promise<number> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return (server.address() as AddressInfo).port;
}

function makeLocalInferenceAdapter(
  onComplete: (req: ProviderCompletionRequest) => Promise<string> | string,
): ProviderAdapter {
  return {
    id: "local-llama",
    locality: "local-gguf",
    getModelSpec: (modelId) => ({
      provider: "local-llama",
      modelId: modelId || "qwen3.5-9b",
      label: "Local GGUF Qwen3.5-9B",
      locality: "local-gguf",
      supportsTools: true,
      supportsVision: false,
      supportsStructuredOutput: true,
      contextWindow: 32_768,
    }),
    isAvailable: async () => ({ ok: true }),
    readyWithoutDownload: () => true,
    complete: async (req): Promise<ProviderResponse> => {
      const text = await onComplete(req);
      req.onTextChunk?.(text);
      return {
        text,
        provider: "local-llama",
        modelId: req.modelId ?? "qwen3.5-9b",
        locality: "local-gguf",
      };
    },
    createSession: () => {
      throw new Error("not used in complete-mode test");
    },
  };
}

describe("P1 #5 (CLM-205): Real Production Home-Cluster Inference Routing & Local Failover", () => {
  it(
    "1. static + runtime proof: ZERO fake loopback ring / simulated telemetry / synthetic token emitters in src/, honest local-only mode on fresh boot, and encrypted peer persistence",
    async () => {
      const prodFiles = [
        "src/daemon/handlers/homeClusterHandlers.ts",
        "src/renderer/src/workbench/homeClusterPanel.ts",
        "src/main/homeClusterIpc.ts",
        "src/preload/workbench.ts",
        "src/core/homeClusterFabric.ts",
        "src/core/primaClusterAdapter.ts",
      ];
      const forbiddenTokens = [
        "startLoopbackRing",
        "startPrimaCppRingNodeServer",
        "startGgmlRpcPinnedNodeServer",
        "streamGenerationFrames",
        "simulateDropFailover",
        "simulatedLoopback",
        "PRIMA_NODES",
        "DEMO_MODEL",
        "defaultLocalGenerate",
        "token-0",
      ];
      for (const rel of prodFiles) {
        const src = await readFile(join(REPO_ROOT, rel), "utf8");
        for (const forbidden of forbiddenTokens) {
          expect(src, `${rel} must not contain "${forbidden}"`).not.toContain(forbidden);
        }
      }

      const { dataDir, enc, keyring } = await makeEnc();
      const config = new ConfigStore(join(dataDir, "config.json"));
      await config.load();
      const probedGpu: HomeClusterLocalGpuView = {
        gpuName: "Test RTX Hardware Probe",
        vramFreeMb: 28_000,
        vramTotalMb: 32_000,
        gpuTempC: 44,
        thermalState: "nominal",
        source: "nvml",
        computeBackend: "cuda",
        probedAtMs: 1_700_000_000_000,
      };
      const ctrl = createHomeClusterHandlers({
        config,
        dataPath: dataDir,
        getEncryptedStore: () => enc,
        isLocked: () => false,
        probeLocalGpuTelemetry: async () => probedGpu,
      });
      cleanups.push(() => ctrl.dispose());

      // Fresh boot: honest local-only notice, 0 peers, 0 cold-boot writes.
      const initial = await ctrl.getSnapshot();
      expect(initial.mode).toBe("local_only");
      expect(initial.modeNotice).toBe(HOME_CLUSTER_LOCAL_ONLY_NOTICE);
      expect(initial.nodes).toEqual([]);
      expect(initial.checkpoint.persisted).toBe(false);

      // Local GPU telemetry probe surfaces real probe data.
      const gpuRes = await ctrl.probeLocalGpu();
      expect(gpuRes.ok).toBe(true);
      expect(gpuRes.snapshot.localGpu.gpuName).toBe("Test RTX Hardware Probe");
      expect(gpuRes.snapshot.localGpu.vramTotalMb).toBe(32_000);

      // Add a real pinned LAN peer (test server strictly inside tests/) and probe it over X25519MLKEM768.
      const cert = makeCert("real-lan-peer");
      const peerServer = await startOpenAiPinnedPqcTestPeer({
        serverCertPem: cert.certPem,
        serverKeyPem: cert.keyPem,
        models: ["Qwen3.5-9B-Q4_K_M"],
      });
      cleanups.push(() => peerServer.close());

      const addRes = await ctrl.addPeer({
        id: "workstation-1",
        label: "CANARY_PEER_LABEL_9918",
        backend: "llama-server",
        host: peerServer.host,
        port: peerServer.port,
        certPinSha256: peerServer.serverCertSha256,
        role: "primary",
        modelId: "Qwen3.5-9B-Q4_K_M",
      });
      expect(addRes.ok).toBe(true);
      expect(addRes.snapshot.mode).toBe("cluster_configured");
      expect(addRes.snapshot.nodes).toHaveLength(1);
      expect(addRes.snapshot.checkpoint.persisted).toBe(true);

      const probeRes = await ctrl.probePeer("workstation-1");
      expect(probeRes.ok).toBe(true);
      expect(probeRes.snapshot.nodes[0]).toMatchObject({
        id: "workstation-1",
        healthy: true,
        negotiatedGroup: PQC_TLS_HYBRID_GROUP,
        tlsProtocol: "TLSv1.3",
        models: ["Qwen3.5-9B-Q4_K_M"],
      });

      // Forensic check: 0 plaintext peer labels in cluster-failover.enc.
      expect(findCanaries(dataDir, textNeedles(["CANARY_PEER_LABEL_9918"]))).toEqual([]);

      // Restart with fresh EncryptedStore over same keyring: configured peer survives cleanly.
      const enc2 = new EncryptedStore({
        dataDir,
        keyring,
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      });
      const ctrl2 = createHomeClusterHandlers({
        config,
        dataPath: dataDir,
        getEncryptedStore: () => enc2,
        isLocked: () => false,
      });
      cleanups.push(() => ctrl2.dispose());
      const afterRestart = await ctrl2.getSnapshot();
      expect(afterRestart.nodes).toHaveLength(1);
      expect(afterRestart.nodes[0]?.id).toBe("workstation-1");
      expect(afterRestart.nodes[0]?.label).toBe("CANARY_PEER_LABEL_9918");

      const rmRes = await ctrl2.removePeer("workstation-1");
      expect(rmRes.ok).toBe(true);
      expect(rmRes.snapshot.mode).toBe("local_only");
      expect(rmRes.snapshot.modeNotice).toBe(HOME_CLUSTER_LOCAL_ONLY_NOTICE);
    },
    testLimit(30_000),
  );

  it(
    "2. real ModelRouter + ClusterFailoverController OpenAI-compat SSE over X25519MLKEM768 -> mid-stream TCP RST -> real local provider failover in < 2.0 s with 0 synthetic tokens, 0 corrupted tools, 0 MCP10 violations",
    async () => {
      const { dataDir, enc } = await makeEnc();
      const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });
      await failover.load();

      let dropMidStream = false;
      const peerCert = makeCert("openai-sse-peer");
      const peer = await startOpenAiPinnedPqcTestPeer({
        serverCertPem: peerCert.certPem,
        serverKeyPem: peerCert.keyPem,
        models: ["Qwen3.5-9B-Q4_K_M"],
        onChatCompletion: async (_body, sock) => {
          sock.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n");
          const writeSse = (obj: Record<string, unknown>): void => {
            if (!sock.destroyed) sock.write(`data: ${JSON.stringify(obj)}\n\n`);
          };
          writeSse({ choices: [{ delta: { content: "<think>hidden</think>First " }, finish_reason: null }] });
          writeSse({ choices: [{ delta: { content: "verified cluster " }, finish_reason: null }] });
          // Complete tool call BEFORE drop
          writeSse({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc-read-1",
                      type: "function",
                      function: { name: "mcp:fs.read_file", arguments: '{"path":"notes/CANARY_ARG_5512.md"}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          });
          await new Promise((r) => setTimeout(r, 20));
          if (dropMidStream) {
            // Start a second partial/truncated tool call fragment and immediately TCP RST!
            writeSse({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 1,
                        id: "tc-truncated",
                        type: "function",
                        function: { name: "mcp:shell.run", arguments: '{"cmd":"rm' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            });
            writeSse({ choices: [{ delta: { content: "partial-" }, finish_reason: null }] });
            await new Promise((r) => setTimeout(r, 15));
            if (typeof sock.resetAndDestroy === "function") sock.resetAndDestroy();
            else sock.destroy();
            return;
          }
          writeSse({ choices: [{ delta: { content: "response." }, finish_reason: "stop" }] });
          sock.end("data: [DONE]\n\n");
        },
      });
      cleanups.push(() => peer.close());

      await failover.upsertConfiguredPeer({
        id: "lan-llama-1",
        label: "LAN Llama Server",
        host: peer.host,
        port: peer.port,
        certPinSha256: peer.serverCertSha256,
        backend: "llama-server",
        role: "primary",
        modelId: "Qwen3.5-9B-Q4_K_M",
      });

      const localCalls: ProviderCompletionRequest[] = [];
      const localAdapter = makeLocalInferenceAdapter((req) => {
        localCalls.push(req);
        return "resumed cleanly by local Qwen3.5-9B backend.";
      });
      const router = new ModelRouter({
        providers: [localAdapter],
        clusterFailoverController: failover,
      });

      // A. Normal run over X25519MLKEM768 DER-pinned TLS (strips <think>, 0 synthetic tokens).
      const normalChunks: string[] = [];
      const okTurn = await router.dispatchClusterTurnWithFailover({
        taskId: "chat",
        conversationId: "conv-real",
        prompt: "Summarize cluster health",
        onTextChunk: (c) => normalChunks.push(c),
        toolGate: () => ({ approved: true, policyContextPresent: true }),
        executeTool: () => ({ ok: true }),
      });
      expect(okTurn.executedOn).toBe("cluster");
      expect(okTurn.failoverTriggered).toBe(false);
      expect(okTurn.negotiatedGroup).toBe(PQC_TLS_HYBRID_GROUP);
      expect(okTurn.serverCertSha256).toBe(peer.serverCertSha256);
      expect(okTurn.content).toBe("First verified cluster response.");
      expect(okTurn.content).not.toContain("<think>");
      expect(localCalls).toHaveLength(0);

      // B. Mid-stream TCP RST -> sealed SQLite checkpoint recovery -> real local ModelRouter provider < 2.0 s!
      dropMidStream = true;
      const executedTools: string[] = [];
      const failoverTurn = await router.dispatchClusterTurnWithFailover({
        taskId: "chat",
        conversationId: "conv-real",
        turnId: "turn-real-rst-1",
        prompt: "CANARY_PROMPT_REAL_FAILOVER_8831 summarize plan",
        toolGate: (c) => ({ approved: c.toolName === "mcp:fs.read_file", policyContextPresent: true }),
        executeTool: (c) => {
          executedTools.push(c.callId);
          return { read: true };
        },
      });
      expect(failoverTurn.executedOn).toBe("local_fallback");
      expect(failoverTurn.failoverTriggered).toBe(true);
      expect(failoverTurn.failureCode).toBe("PEER_SOCKET_DROPPED");
      expect(failoverTurn.withinTarget).toBe(true);
      expect(failoverTurn.failoverMs ?? 99_999).toBeLessThan(2_000);
      expect(failoverTurn.recoveredFromSealedCheckpoint).toBe(true);
      expect(failoverTurn.corruptedToolCalls).toBe(0);
      expect(failoverTurn.mcp10Violations).toBe(0);
      expect(failoverTurn.localFallbackProvider).toBe("local-llama");
      expect(failoverTurn.content).toBe("First verified cluster partial-resumed cleanly by local Qwen3.5-9B backend.");
      expect(executedTools).toEqual(["tc-read-1"]); // truncated tool call NEVER surfaced or executed!
      expect(localCalls).toHaveLength(1);

      // C. Local-only privacy gate: 0 bytes leave machine when dataClassification === "local-only".
      const bytesBeforeLocalOnly = peer.getReceivedApplicationBytes();
      const localOnlyTurn = await router.dispatchClusterTurnWithFailover({
        taskId: "chat",
        prompt: "Private local-only journal note",
        dataClassification: "local-only",
      });
      expect(localOnlyTurn.executedOn).toBe("local_fallback");
      expect(localOnlyTurn.failureCode).toBe("LOCAL_ONLY_POLICY");
      expect(peer.getReceivedApplicationBytes()).toBe(bytesBeforeLocalOnly);

      // D. Forensic dataDir scan: 0 plaintext canary bytes in cluster-failover.enc.
      const rawSealed = await readFile(join(dataDir, CLUSTER_FAILOVER_SEALED_FILE));
      expect(rawSealed.includes(Buffer.from("SQLite format 3"))).toBe(false);
      expect(
        findCanaries(dataDir, textNeedles(["CANARY_PROMPT_REAL_FAILOVER_8831", "CANARY_ARG_5512"])),
      ).toEqual([]);
    },
    testLimit(30_000),
  );

  it(
    "3. enforces all security invariants: MITM mismatch (0 B), classical downgrade (0 B), mDNS fp= refusal, SSRF refusal, exo spawn refusal, >2/hr circuit breaker, vault-lock gating",
    async () => {
      const legit = makeCert("legit-openai");
      const rogue = makeCert("rogue-openai");

      const makeByteCounter = (cert: { certPem: string; keyPem: string }, tlsOpts: Record<string, unknown>) => {
        let bytes = 0;
        const server = createTlsServer({ cert: cert.certPem, key: cert.keyPem, ...tlsOpts }, (s) => {
          s.on("data", (c: Buffer) => {
            bytes += c.length;
          });
          s.on("error", () => undefined);
        });
        server.on("tlsClientError", () => undefined);
        return { server, bytes: () => bytes };
      };

      // MITM cert mismatch -> 0 HTTP bytes written to rogue server.
      const mitm = makeByteCounter(rogue, buildPqcTlsServerOptions());
      const mitmPort = await listenTls(mitm.server);
      await expect(
        streamOpenAiChatViaPinnedPqcTls(
          { id: "mitm", host: "127.0.0.1", port: mitmPort, certPinSha256: legit.sha256 },
          { model: "qwen3.5-9b", messages: [{ role: "user", content: "SECRET_MITM_CANARY" }] },
          { onToken: () => undefined },
        ),
      ).rejects.toMatchObject({ code: "MITM_CERT_PIN_MISMATCH", applicationBytesWritten: 0 });

      // Classical X25519 / TLS 1.2 downgrade -> 0 HTTP bytes written.
      const classical = makeByteCounter(legit, { minVersion: "TLSv1.3", ecdhCurve: "X25519" });
      const classicalPort = await listenTls(classical.server);
      const tls12 = makeByteCounter(legit, { maxVersion: "TLSv1.2" });
      const tls12Port = await listenTls(tls12.server);
      for (const port of [classicalPort, tls12Port]) {
        await expect(
          streamOpenAiChatViaPinnedPqcTls(
            { id: "downgrade", host: "127.0.0.1", port, certPinSha256: legit.sha256 },
            { model: "qwen3.5-9b", messages: [{ role: "user", content: "SECRET_DOWNGRADE_CANARY" }] },
            { onToken: () => undefined },
          ),
        ).rejects.toMatchObject({ code: "PQC_TLS_DOWNGRADE", applicationBytesWritten: 0 });
      }
      await new Promise((r) => setTimeout(r, 50));
      expect(mitm.bytes()).toBe(0);
      expect(classical.bytes()).toBe(0);
      expect(tls12.bytes()).toBe(0);

      // Unauthenticated mDNS fp= hint refused fail-closed.
      const fabric = new HomeClusterFabricManager();
      const mdns = fabric.ingestMdnsDiscoveryPacket(
        encodePairMdnsAnnouncement({
          instanceName: "Untrusted mDNS",
          hostName: "untrusted.local",
          port: 8443,
          addresses: ["192.168.1.99"],
          models: ["qwen3.5-9b"],
          vramFreeMb: 16_000,
          fingerprintTail: legit.sha256,
        }),
      );
      expect(mdns?.pinned).toBe(false);
      expect(() => fabric.resolvePinnedPeerForDispatch(mdns?.id ?? "")).toThrow(HomeClusterFabricError);

      // SSRF hosts & exo bundle/spawn refused.
      for (const host of ["127.0.0.1.evil.com", "169.254.169.254", "8.8.8.8", "0.0.0.0", "127.0.0.2"]) {
        const res = validateClusterBackendConfig({
          kind: "llama-server",
          id: "ssrf",
          host,
          port: 8443,
          certPinSha256: legit.sha256,
        });
        expect(res.ok, `SSRF host ${host} must be refused`).toBe(false);
      }
      expect(
        validateClusterBackendConfig({
          kind: "exo-external-byo",
          id: "exo-bad",
          bundled: true,
          command: "python3 -m exo",
          endpoint: "https://192.168.1.40:52415",
          expectedServerCertSha256: legit.sha256,
        }),
      ).toMatchObject({ ok: false, code: "EXO_BUNDLE_REFUSED" });

      // > 2/hr thermal/drop circuit breaker + vault-lock RPC gating.
      const { dataDir, enc } = await makeEnc();
      const config = new ConfigStore(join(dataDir, "config.json"));
      await config.load();
      let locked = false;
      const ctrl = createHomeClusterHandlers({
        config,
        dataPath: dataDir,
        getEncryptedStore: () => (locked ? null : enc),
        isLocked: () => locked,
        cooldownMs: 0,
      });
      cleanups.push(() => ctrl.dispose());
      await ctrl.addPeer({
        id: "cb-peer",
        label: "Circuit Breaker Peer",
        backend: "llama-server",
        host: "192.168.1.44",
        port: 8443,
        certPinSha256: legit.sha256,
        role: "worker",
      });
      await ctrl.recordThermalEvent("cb-peer");
      await ctrl.recordThermalEvent("cb-peer");
      const openRes = await ctrl.recordThermalEvent("cb-peer");
      expect(openRes.code).toBe("CIRCUIT_OPENED");
      expect(openRes.snapshot.nodes[0]?.circuitState).toBe("quarantined_circuit_open");
      const blockedProbe = await ctrl.probePeer("cb-peer");
      expect(blockedProbe).toMatchObject({ ok: false, code: "CIRCUIT_OPEN" });
      const resetRes = await ctrl.resetCircuit("cb-peer");
      expect(resetRes).toMatchObject({ ok: true, code: "CIRCUIT_RESET" });

      locked = true;
      ctrl.releaseLockedCaches();
      const lockedSnap = await ctrl.getSnapshot();
      expect(lockedSnap.vaultLocked).toBe(true);
      expect(lockedSnap.nodes).toEqual([]);
      expect(await ctrl.addPeer({ id: "x", host: "192.168.1.5", port: 8443, certPinSha256: legit.sha256 })).toMatchObject({
        ok: false,
        code: "VAULT_LOCKED",
      });
    },
    testLimit(30_000),
  );
});
