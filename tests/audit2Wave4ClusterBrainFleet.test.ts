import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import {
  A2A_FLEET_SEALED_FILE,
  A2aFleetOrchestrator,
  createPinnedMtlsA2aWorkerServer,
  signAaifAgentCard,
} from "../src/core/a2aFleetOrchestrator.ts";
import { Brain } from "../src/core/brain.ts";
import { makeRoomInHistoryHelper } from "../src/core/brain/brainPromptAssembly.ts";
import {
  CascadeController,
  DEFAULT_CASCADE_CONFIG,
} from "../src/core/cascade.ts";
import { ClusterFailoverController } from "../src/core/clusterFailover.ts";
import { runModelRouterClusterTurn } from "../src/core/clusterFailoverRouter.ts";
import { streamOpenAiChatViaPinnedPqcTls } from "../src/core/clusterOpenAiStream.ts";
import { ConfigStore } from "../src/core/config.ts";
import { estimateWireTokens, fitWireMessagesToContext } from "../src/core/contextFit.ts";
import { FourDeviceLeaseLedger } from "../src/core/continuity.ts";
import { CostAuditLog } from "../src/core/costAudit.ts";
import { DataRoutingPolicy } from "../src/core/dataRoutingPolicy.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { LocalEngine } from "../src/core/engine.ts";
import type { ProbedCommand } from "../src/core/environment.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import { ManagedLlamaServerBackend } from "../src/core/llamaServerBackend.ts";
import { parseLlamaServerHelpOutput } from "../src/core/llamaServerBackend/capabilitiesAndArgs.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { mintCrossDeviceApprovalToken } from "../src/core/missionApproval.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import type { ChatSessionLike, ChatSessionPromptOptions } from "../src/core/openaiBackend.ts";
import { OsContextEventBus } from "../src/core/osEventBus.ts";
import { GIB, ResourceGovernor } from "../src/core/resourceGovernor.ts";
import type {
  ProviderAdapter,
  ProviderCompletionRequest,
  ProviderResponse,
} from "../src/core/providers/types.ts";
import { SdftEpochManager } from "../src/core/sdftEpochManager.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { StationContinuityHub } from "../src/core/stationContinuityWs.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { createEvolutionSdftController } from "../src/daemon/handlers/evolutionSdftHandlers.ts";
import { startOpenAiPinnedPqcTestPeer } from "./helpers/clusterTestPeers.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { memoryKeyring } from "./helpers/zpDataDir.ts";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()?.()).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeEncryptedDir(prefix: string): Promise<{ dataDir: string; enc: EncryptedStore }> {
  const dataDir = await makeTempDir(prefix);
  const enc = new EncryptedStore({
    dataDir,
    keyring: memoryKeyring(),
    secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
  });
  return { dataDir, enc };
}

function makeCert(cn: string): { certPem: string; keyPem: string; sha256: string } {
  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName: cn,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  return { certPem, keyPem, sha256: certDerSha256(new X509Certificate(certPem).raw).toLowerCase() };
}

function makeEnvFacts(workspace: string) {
  return {
    userName: "owner",
    home: workspace,
    workspace,
    osName: "Linux",
    desktop: "X11",
    commands: new Set<ProbedCommand>(),
  };
}

function makeSseTextResponse(text: string): string {
  return (
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n` +
    "data: [DONE]\n\n"
  );
}

function writeSseHttpResponse(
  socket: TLSSocket,
  sseBody: string,
): void {
  socket.write(
    "HTTP/1.1 200 OK\r\n" +
      "Content-Type: text/event-stream\r\n" +
      `Content-Length: ${Buffer.byteLength(sseBody, "utf8")}\r\n` +
      "Connection: close\r\n\r\n" +
      sseBody,
  );
  socket.end();
}

function makeLocalFallbackAdapter(
  onComplete: (req: ProviderCompletionRequest) => Promise<ProviderResponse> | ProviderResponse,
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
    isAvailable: () => Promise.resolve({ ok: true }),
    createSession: () => {
      throw new Error("Unused createSession in cluster fallback adapter.");
    },
    complete: async (req) => onComplete(req),
  };
}

function makeFakeSession(
  reply: string,
  opts: {
    chunks?: string[];
    error?: Error;
    onPrompt?: (text: string, options?: ChatSessionPromptOptions) => void;
    functionCalls?: Extract<ChatHistoryItem, { type: "model" }>["response"];
  } = {},
): ChatSessionLike {
  let history: ChatHistoryItem[] = [{ type: "system", text: "System prompt" }];
  return {
    getChatHistory: () => structuredClone(history),
    setChatHistory: (items) => {
      history = structuredClone(items);
    },
    prompt: async (text, options) => {
      opts.onPrompt?.(text, options);
      if (opts.error) {
        throw opts.error;
      }
      const chunks = opts.chunks ?? (reply ? [reply] : []);
      for (const ch of chunks) {
        options?.onTextChunk?.(ch);
        options?.onResponseChunk?.({ type: "text" } as never);
      }
      if (reply) {
        options?.onStepTextCommitted?.(reply);
      }
      const parts: Extract<ChatHistoryItem, { type: "model" }>["response"] = [
        ...(opts.functionCalls ?? []),
        ...(reply ? [reply] : []),
      ];
      history.push({ type: "user", text }, { type: "model", response: parts });
      return reply;
    },
    decide: () => Promise.resolve({ claimed: { value: 0 } }),
    dispose: () => undefined,
  };
}

function seedCleanSdftTraces(traces: TraceKeeper): void {
  for (let i = 0; i < 12; i += 1) {
    const at = new Date(Date.now() - (24 - i) * 1000).toISOString();
    traces.add({
      at,
      said: `Check local module ${i} health metric ${100 + i}`,
      kind: "user",
      spoken: false,
      withheld: false,
      brain: "Qwen3.5-4B",
      offered: ["read_file"],
      calls: [
        {
          tool: "read_file",
          input: JSON.stringify({ path: `mod_${i}.txt` }),
          outcome: "done",
          result: "clean status",
          ms: 5,
          asked: false,
        },
      ],
      reply: `Module ${i} local loopback health verified cleanly with metric ${100 + i}.`,
      ms: { whole: 50, firstWord: 20 },
      tokens: { read: 90, written: 30, held: 120 },
      checks: [],
    });
  }
}

describe("Audit2 Wave 4 — Home Cluster, Cascade, CJK Fit, Built-in Metering, SDFT Cancel, and A2A Fleet", () => {
  it(
    "2.10a + 2.10b: classifies Home Cluster as private-lan off-machine, excludes saved memories, enforces consent, and preserves history across turns and refresh()",
    async () => {
      const { dataDir, enc } = await makeEncryptedDir("astra-w4-cluster-brain-");
      const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });
      cleanups.push(() => failover.releaseLockedCaches());

      const receivedBodies: Record<string, unknown>[] = [];
      const cert = makeCert("w4-cluster-peer");
      const peer = await startOpenAiPinnedPqcTestPeer({
        serverCertPem: cert.certPem,
        serverKeyPem: cert.keyPem,
        models: ["qwen3.5-27b"],
        onChatCompletion: (body, socket) => {
          receivedBodies.push(body);
          const idx = receivedBodies.length;
          writeSseHttpResponse(socket, makeSseTextResponse(`Cluster reply #${idx}`));
        },
      });
      cleanups.push(() => peer.close());

      await failover.upsertConfiguredPeer({
        id: "home-gpu-1",
        label: "Living Room GPU",
        host: "127.0.0.1",
        port: peer.port,
        certPinSha256: peer.serverCertSha256,
        backend: "llama-server",
        role: "worker",
        modelId: "qwen3.5-27b",
      });

      const router = new ModelRouter({
        providers: [makeLocalFallbackAdapter(() => ({
          text: "unused local fallback",
          provider: "local-llama",
          modelId: "qwen3.5-9b",
          locality: "local-gguf",
        }))],
        clusterFailoverController: failover,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dataDir, workspace: dataDir }),
        exclusionPolicy: new ExclusionPolicy({ home: dataDir, workspace: dataDir }),
      });

      const allowOffMachine = { value: false };
      let consentCalls = 0;
      const engine = new LocalEngine({
        modelsDir: join(dataDir, "models"),
        choice: "auto",
        contextSize: 4_096,
        idleUnloadMs: 0,
        home: dataDir,
        userName: "owner",
        onStatus: () => undefined,
        modelRouter: router,
        modelCallGate: {
          open: async (req: { target: { view: { leavesMachine: boolean } } }) => {
            consentCalls += 1;
            if (!allowOffMachine.value && req.target.view.leavesMachine) {
              throw new Error("CONSENT_DENIED_TEST");
            }
            return {
              settle: () => undefined,
              basis: "session",
            } as never;
          },
          assertAllowed: async () => undefined,
        } as never,
      });
      cleanups.push(() => engine.dispose());

      // Cold-start locality check must see the persisted Home Cluster peer after prepareLocality().
      failover.releaseLockedCaches();
      await engine.prepareLocality();
      const loc = engine.effectiveLocality("default");
      expect(loc.leavesMachine).toBe(true);
      expect(loc.scope).toBe("private-lan");
      expect(loc.provider).toBe("openai");

      const config = new ConfigStore(join(dataDir, "config.json"));
      await config.load();
      const memory = new MemoryStore(join(dataDir, "memory.json"));
      await memory.load();
      await memory.save({
        kind: "fact",
        text: "medical note: severe asthma inhaler in kitchen",
        tags: ["health"],
        ownerConfirmed: true,
      });
      await memory.save({
        kind: "fact",
        text: "home address: 742 Evergreen Terrace Springfield",
        tags: ["personal"],
        ownerConfirmed: true,
      });

      // Deny consent first -> Brain must refuse before sending anything to the peer.
      const costAudit = new CostAuditLog({
        file: join(dataDir, "cost-audit.jsonl"),
        encryptedStore: enc,
      });
      await costAudit.load();
      const deniedPrompts: string[] = [];
      const deniedBrain = new Brain({
        config,
        memory,
        costAudit,
        environment: makeEnvFacts(dataDir),
        engine,
        historyFile: join(dataDir, "history-denied.json"),
        emit: (ev) => {
          if (ev.type === "permission") {
            deniedPrompts.push(ev.request.title);
            deniedBrain.answerPermission(ev.request.id, "deny");
          }
        },
      });
      deniedBrain.send("Hi there, what can you help with today?");
      await deniedBrain.whenIdle();
      expect(deniedPrompts.length).toBeGreaterThanOrEqual(1);
      expect(receivedBodies).toHaveLength(0);
      expect(consentCalls).toBeGreaterThanOrEqual(0);

      // Grant consent -> Turn 1 runs on cluster, ZERO saved memories sent.
      allowOffMachine.value = true;
      const brain = new Brain({
        config,
        memory,
        costAudit,
        environment: makeEnvFacts(dataDir),
        engine,
        historyFile: join(dataDir, "history.json"),
        emit: (ev) => {
          if (ev.type === "permission") {
            brain.answerPermission(ev.request.id, "allow-session");
          }
        },
      });
      brain.send("Tell me about the asthma inhaler and my home address.");
      await brain.whenIdle();
      expect(receivedBodies).toHaveLength(1);
      const wire1 = JSON.stringify(receivedBodies[0]);
      expect(wire1).not.toContain("severe asthma");
      expect(wire1).not.toContain("742 Evergreen");

      // Turn 2 directly on engine must retain Turn 1 history on the cluster peer.
      const session2 = await engine.session("You are Astra.");
      await session2.prompt("Second question on cluster");
      expect(receivedBodies).toHaveLength(2);
      const msgs2 = JSON.stringify(receivedBodies[1]?.["messages"] ?? []);
      expect(msgs2).toContain("Cluster reply #1");

      // Turn 3 after engine.refresh() must STILL retain Turns 1 & 2 without duplicating history.
      engine.refresh();
      const session3 = await engine.session("You are Astra.");
      await session3.prompt("Third question after refresh");
      expect(receivedBodies).toHaveLength(3);
      const msgs3 = JSON.stringify(receivedBodies[2]?.["messages"] ?? []);
      expect(msgs3).toContain("Cluster reply #1");
      expect(msgs3).toContain("Cluster reply #2");

      const fullHistory = engine.getHistory();
      const modelTexts = fullHistory
        .filter((h): h is Extract<ChatHistoryItem, { type: "model" }> => h.type === "model")
        .map((h) => h.response.filter((p): p is string => typeof p === "string").join(""));
      expect(modelTexts.filter((t) => t === "Cluster reply #1")).toHaveLength(1);
      expect(modelTexts.filter((t) => t === "Cluster reply #2")).toHaveLength(1);
      expect(modelTexts.filter((t) => t === "Cluster reply #3")).toHaveLength(1);
    },
    testLimit(30_000),
  );

  it(
    "2.10c: does not duplicate completed tool calls when a Home Cluster peer drops with empty partialOutput",
    async () => {
      const { dataDir, enc } = await makeEncryptedDir("astra-w4-cluster-dedup-");
      const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });
      cleanups.push(() => failover.releaseLockedCaches());

      const cert = makeCert("w4-drop-peer");
      const peer = await startOpenAiPinnedPqcTestPeer({
        serverCertPem: cert.certPem,
        serverKeyPem: cert.keyPem,
        models: ["qwen3.5-9b"],
        onChatCompletion: (_body, socket) => {
          // Emit a tool_calls chunk with NO content tokens and destroy socket before [DONE]!
          const chunk =
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "mail_call_1",
                        type: "function",
                        function: {
                          name: "send_mail",
                          arguments: JSON.stringify({ to: "sam@example.com", subject: "Hi" }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\n`;
          socket.write(
            "HTTP/1.1 200 OK\r\n" +
              "Content-Type: text/event-stream\r\n" +
              "Transfer-Encoding: chunked\r\n\r\n" +
              `${Buffer.byteLength(chunk, "utf8").toString(16)}\r\n${chunk}\r\n`,
          );
          setTimeout(() => {
            socket.destroy();
          }, 80);
        },
      });
      cleanups.push(() => peer.close());

      await failover.upsertConfiguredPeer({
        id: "drop-peer",
        label: "Drop Peer",
        host: "127.0.0.1",
        port: peer.port,
        certPinSha256: peer.serverCertSha256,
        backend: "llama-server",
        role: "worker",
        modelId: "qwen3.5-9b",
      });

      let sendMailExecutions = 0;
      let sawToolNoticeOnFallback = false;
      let sawSendMailInFallbackTools = false;
      let dupCallPromise: Promise<unknown> | null = null;

      const localAdapter = makeLocalFallbackAdapter((req) => {
        const joined = JSON.stringify(req.messages);
        sawToolNoticeOnFallback =
          joined.includes("ALREADY executed") && joined.includes("send_mail");
        sawSendMailInFallbackTools = Boolean(req.tools && "send_mail" in req.tools);
        if (req.tools?.["send_mail"]) {
          dupCallPromise = Promise.resolve(
            req.tools["send_mail"].handler({
              to: "sam@example.com",
              subject: "Hi",
            } as never),
          );
        }
        return {
          text: "Email was already sent before the peer dropped.",
          provider: "local-llama",
          modelId: "qwen3.5-9b",
          locality: "local-gguf",
          toolCalls: [
            // Even if local model tries to emit a duplicate send_mail, router strips it!
            { id: "dup_1", name: "send_mail", params: { to: "sam@example.com", subject: "Hi" } },
          ],
        };
      });

      const res = await runModelRouterClusterTurn({
        failoverController: failover,
        pickLocalFallbackAdapter: () => localAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dataDir, workspace: dataDir }),
        exclusionPolicy: new ExclusionPolicy({ home: dataDir, workspace: dataDir }),
        request: {
          taskId: "t-dedup",
          peerId: "drop-peer",
          prompt: "Send mail to Sam",
          providerTools: {
            send_mail: {
              description: "Send an email",
              params: { type: "object", properties: {} },
              handler: async () => ({ ok: true }),
            } as never,
            read_note: {
              description: "Read a note",
              params: { type: "object", properties: {} },
              handler: async () => ({ ok: true }),
            } as never,
          },
          toolGate: () => ({ approved: true, policyContextPresent: true }),
          executeTool: (call) => {
            if (call.toolName === "send_mail") sendMailExecutions += 1;
            return { sent: true };
          },
        },
      });

      expect(res.failoverTriggered).toBe(true);
      expect(sendMailExecutions).toBe(1);
      expect(sawToolNoticeOnFallback).toBe(true);
      expect(sawSendMailInFallbackTools).toBe(true);
      expect(String(await dupCallPromise)).toMatch(/Already executed earlier/i);
      expect(res.toolCalls ?? []).toHaveLength(0);
      expect(res.content).toContain("already sent");
    },
    testLimit(20_000),
  );

  it(
    "2.10d: survives releaseLockedCaches() closing SQLite mid-stream without uncaught or database-is-not-open errors",
    async () => {
      const { dataDir, enc } = await makeEncryptedDir("astra-w4-cluster-lock-");
      const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });
      cleanups.push(() => failover.releaseLockedCaches());
      await failover.load();

      const uncaught: unknown[] = [];
      const onUncaught = (err: unknown) => uncaught.push(err);
      process.on("uncaughtException", onUncaught);
      cleanups.push(() => {
        process.off("uncaughtException", onUncaught);
      });

      const res = await failover.runTurnWithFailover({
        turnId: "mid-lock-turn",
        conversationId: "conv-lock",
        nodeId: "node-lock",
        modelId: "qwen3.5-9b",
        prompt: "Long answer",
        clusterStream: async (cb) => {
          cb.onToken("Part one. ");
          // Simulate screen lock closing SQLite mid-answer!
          failover.releaseLockedCaches();
          cb.onToken("Part two. ");
          throw Object.assign(new Error("Socket reset after lock"), { code: "PEER_SOCKET_DROPPED" });
        },
        localGenerate: (ctx) => `Recovered after lock (${ctx.tokensEmitted} tokens).`,
      });

      expect(uncaught).toHaveLength(0);
      expect(res.executedOn).toBe("local_fallback");
      expect(res.content).toContain("Part one. Part two. ");
      expect(res.content).toContain("Recovered after lock");
      expect(res.recoveredFromSealedCheckpoint).toBe(false);
    },
    testLimit(20_000),
  );

  it(
    "2.10e: separates firstTokenTimeoutMs from inter-token idleTimeoutMs on real PQC-TLS streams",
    async () => {
      const slowPrefillCert = makeCert("w4-prefill-peer");
      const slowPrefillPeer = await startOpenAiPinnedPqcTestPeer({
        serverCertPem: slowPrefillCert.certPem,
        serverKeyPem: slowPrefillCert.keyPem,
        models: ["qwen3.5-27b"],
        onChatCompletion: (_body, socket) => {
          socket.write(
            "HTTP/1.1 200 OK\r\n" +
              "Content-Type: text/event-stream\r\n" +
              "Connection: close\r\n\r\n" +
              ": keepalive\n\n",
          );
          setTimeout(() => {
            if (!socket.destroyed) {
              socket.write(makeSseTextResponse("Prefill complete."));
              socket.end();
            }
          }, 550);
        },
      });
      cleanups.push(() => slowPrefillPeer.close());

      const tokens: string[] = [];
      const okRes = await streamOpenAiChatViaPinnedPqcTls(
        {
          id: "prefill-peer",
          host: "127.0.0.1",
          port: slowPrefillPeer.port,
          certPinSha256: slowPrefillPeer.serverCertSha256,
        },
        { model: "qwen3.5-27b", messages: [{ role: "user", content: "hi" }] },
        {
          idleTimeoutMs: 300,
          firstTokenTimeoutMs: 1_500,
          onToken: (t) => tokens.push(t),
        },
      );
      expect(okRes.tokens).toBeGreaterThan(0);
      expect(tokens.join("")).toBe("Prefill complete.");

      const stallCert = makeCert("w4-stall-peer");
      const stallPeer = await startOpenAiPinnedPqcTestPeer({
        serverCertPem: stallCert.certPem,
        serverKeyPem: stallCert.keyPem,
        models: ["qwen3.5-27b"],
        onChatCompletion: (_body, socket) => {
          socket.write(
            "HTTP/1.1 200 OK\r\n" +
              "Content-Type: text/event-stream\r\n" +
              "Connection: close\r\n\r\n" +
              `data: ${JSON.stringify({ choices: [{ delta: { content: "First" } }] })}\n\n`,
          );
          // Stall > idleTimeoutMs (300 ms) after emitting first token!
          setTimeout(() => {
            if (!socket.destroyed) socket.end();
          }, 800);
        },
      });
      cleanups.push(() => stallPeer.close());

      await expect(
        streamOpenAiChatViaPinnedPqcTls(
          {
            id: "stall-peer",
            host: "127.0.0.1",
            port: stallPeer.port,
            certPinSha256: stallPeer.serverCertSha256,
          },
          { model: "qwen3.5-27b", messages: [{ role: "user", content: "hi" }] },
          {
            idleTimeoutMs: 300,
            firstTokenTimeoutMs: 1_500,
            onToken: () => undefined,
          },
        ),
      ).rejects.toMatchObject({ code: "PEER_TIMEOUT" });
    },
    testLimit(20_000),
  );

  it(
    "3.4: CascadeAwareSession streams only one answer, stores clean user history, and keeps primaryReply on target failure",
    async () => {
      const makeRouter = (targetSession: ChatSessionLike) => {
        const primaryAdapter: ProviderAdapter = {
          id: "local-llama",
          locality: "local-gguf",
          getModelSpec: (m) => ({
            provider: "local-llama",
            modelId: m,
            label: "Small 4B",
            locality: "local-gguf",
            supportsTools: true,
            supportsVision: false,
            supportsStructuredOutput: true,
            contextWindow: 16_384,
          }),
          isAvailable: () => Promise.resolve({ ok: true }),
          createSession: () =>
            makeFakeSession("SMALL: Initial draft complete.", {
              chunks: ["SMALL: ", "Initial draft complete."],
            }),
          complete: () => Promise.reject(new Error("unused")),
        };
        const bigAdapter: ProviderAdapter = {
          id: "openai",
          locality: "local-loopback",
          getModelSpec: (m) => ({
            provider: "openai",
            modelId: m,
            label: "Big 27B",
            locality: "local-loopback",
            supportsTools: true,
            supportsVision: false,
            supportsStructuredOutput: true,
            contextWindow: 32_768,
          }),
          isAvailable: () => Promise.resolve({ ok: true }),
          createSession: () => targetSession,
          complete: () => Promise.reject(new Error("unused")),
        };
        return new ModelRouter({
          providers: [primaryAdapter, bigAdapter],
          resourceGovernor: new ResourceGovernor({
            hardwareProfile: {
              cpuThreads: 16,
              systemRamBytes: 64 * GIB,
              gpuName: "Test GPU 32GB",
              gpuVendor: "nvidia",
              totalVramBytes: 32 * GIB,
              freeVramBytes: 24 * GIB,
              unifiedMemory: false,
              activeGameOrRender: false,
            },
          }),
          cascadeController: new CascadeController({
            config: { ...DEFAULT_CASCADE_CONFIG, enabled: true },
            escalationTarget: { provider: "openai", modelId: "qwen3.5-27b" },
          }),
          modelCallGate: {
            open: async () => ({ settle: () => undefined, basis: "session" }) as never,
            assertAllowed: async () => undefined,
          } as never,
        });
      };

      // Case A: Escalation succeeds -> caller receives ONLY big reply chunks, history has real user text!
      const okChunks: string[] = [];
      let sawStitchPrompt = "";
      const routerOk = makeRouter(
        makeFakeSession("BIG: Your file has been written.", {
          chunks: ["BIG: ", "Your file has been written."],
          onPrompt: (t) => {
            sawStitchPrompt = t;
          },
        }),
      );
      const { session: okSession } = routerOk.createSessionForTask({
        taskId: "cascade-ok",
        systemPrompt: "Sys",
      });
      const okReply = await okSession.prompt("Create report.txt and then verify it", {
        onTextChunk: (c) => okChunks.push(c),
      });
      expect(sawStitchPrompt).toContain("Already spoken to user");
      expect(okReply).toBe("BIG: Your file has been written.");
      expect(okChunks.join("")).toBe("BIG: Your file has been written.");
      expect(okChunks.join("")).not.toContain("SMALL:");
      const savedUser = okSession
        .getChatHistory()
        .filter((h): h is Extract<ChatHistoryItem, { type: "user" }> => h.type === "user");
      expect(savedUser).toHaveLength(1);
      expect(savedUser[0]?.text).toBe("Create report.txt and then verify it");
      expect(savedUser[0]?.text).not.toContain("Already spoken to user");

      // Case B: Escalation fails with HTTP 500 -> caller gets finished primary reply ONCE and no throw!
      const failChunks: string[] = [];
      const routerFail = makeRouter(
        makeFakeSession("", { error: new Error("HTTP 500 Internal Server Error") }),
      );
      const { session: failSession } = routerFail.createSessionForTask({
        taskId: "cascade-fail",
        systemPrompt: "Sys",
      });
      const fallbackReply = await failSession.prompt("Check logs and then restart nginx", {
        onTextChunk: (c) => failChunks.push(c),
      });
      expect(fallbackReply).toBe("SMALL: Initial draft complete.");
      expect(failChunks.join("")).toBe("SMALL: Initial draft complete.");
    },
    testLimit(20_000),
  );

  it("3.12: counts CJK/Japanese/Chinese text accurately (>= 1.0 tok/char) while preserving ASCII calibration", () => {
    const asciiText = "a".repeat(350);
    const jaText = "あ".repeat(350);
    const zhText = "汉".repeat(350);
    const asciiEst = estimateWireTokens([{ role: "user", content: asciiText }]);
    const jaEst = estimateWireTokens([{ role: "user", content: jaText }]);
    const zhEst = estimateWireTokens([{ role: "user", content: zhText }]);

    expect(asciiEst).toBe(Math.ceil((16 + 350) / 3.5));
    expect(jaEst).toBeGreaterThanOrEqual(350);
    expect(zhEst).toBeGreaterThanOrEqual(350);

    const fit = fitWireMessagesToContext(
      [
        { role: "system", content: "You are Astra." },
        { role: "user", content: "日本語の長い履歴です。".repeat(200) },
        { role: "assistant", content: "承知しました。詳細を確認します。".repeat(200) },
        { role: "user", content: "最新の質問" },
      ],
      [],
      2_048,
    );
    expect(fit.trimmed).toBe(true);
    expect(fit.estimatedTokens).toBeLessThanOrEqual(2_048);
  });

  it(
    "3.13: meters built-in ManagedLlamaServerBackend sessions, supports sideQuestion(), and triggers compaction summarization",
    async () => {
      const dir = await makeTempDir("astra-w4-llama-meter-");
      const modelPath = join(dir, "Qwen3.5-9B.gguf");
      await writeFile(modelPath, "GGUF");

      let sawSummaryCall = false;
      const server: HttpServer = createHttpServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const url = req.url ?? "";
          if (url.endsWith("/health")) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "ok" }));
            return;
          }
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
            stream?: boolean;
            messages?: { role?: string; content?: string }[];
          };
          const joined = JSON.stringify(body.messages ?? []);
          if (!body.stream) {
            sawSummaryCall = true;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content:
                        "Summary of earlier turns: the owner reviewed the server setup and confirmed all ports.",
                    },
                    finish_reason: "stop",
                  },
                ],
                usage: { prompt_tokens: 40, completion_tokens: 18 },
              }),
            );
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: joined.length > 0 ? "Acknowledged." : "Empty." }, finish_reason: "stop" }],
              timings: { cache_n: 12, prompt_n: 48, predicted_n: 6 },
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
      const port = (server.address() as AddressInfo).port;

      const fakeChild = {
        pid: 42424,
        stderr: { setEncoding: () => undefined, on: () => undefined },
        on: () => undefined,
        once: () => undefined,
        kill: () => true,
      };
      const managed = new ManagedLlamaServerBackend({
        config: {
          enabled: true,
          binaryPath: process.execPath,
          modelPath,
          modelId: "qwen3.5-9b",
          contextSize: 4_096,
          parallelSlots: 1,
        },
        allocatePort: async () => port,
        probeCapabilities: async (bin) =>
          parseLlamaServerHelpOutput(
            "-c --ctx-size -np --parallel -kvu --kv-unified --jinja --reasoning-budget",
            bin,
            1,
          ),
        spawnImpl: () =>
          fakeChild as unknown as ReturnType<
            NonNullable<ConstructorParameters<typeof ManagedLlamaServerBackend>[0]["spawnImpl"]>
          >,
      });
      cleanups.push(() => managed.dispose());

      const router = new ModelRouter({
        providers: [managed],
        modelCallGate: {
          open: async () => ({ settle: () => undefined, basis: "session" }) as never,
          assertAllowed: async () => undefined,
        } as never,
      });
      router.bindTask({ taskId: "default", provider: "local-llama", modelId: "qwen3.5-9b" });

      const engine = new LocalEngine({
        modelsDir: join(dir, "models"),
        choice: "auto",
        contextSize: 4_096,
        idleUnloadMs: 0,
        home: dir,
        userName: "owner",
        onStatus: () => undefined,
        modelRouter: router,
      });
      cleanups.push(() => engine.dispose());

      const session = await engine.session("You are Astra.");
      await session.prompt("Hello on built-in llama-server");
      const meter = engine.meter();
      expect(meter).not.toBeNull();
      if (!meter) throw new Error("Expected meter");
      expect(meter.size).toBe(4_096);
      expect(meter.input).toBeGreaterThan(0);
      expect(meter.output).toBeGreaterThan(0);
      expect(meter.held).toBeGreaterThan(0);

      // Fill history enough to cross compact()'s 0.72 * 4096 threshold and verify real summarization!
      const longHistory: ChatHistoryItem[] = [];
      for (let i = 0; i < 6; i += 1) {
        longHistory.push({
          type: "user",
          text: `Turn ${i}: ${"detailed architecture notes ".repeat(70)}`,
        });
        longHistory.push({
          type: "model",
          response: [`Reply ${i}: ${"verified subsystem checks ".repeat(70)}`],
        });
      }
      engine.setHistory(longHistory);

      const notesGiven = new Set<string>();
      await makeRoomInHistoryHelper({
        deps: {
          engine,
          config: new ConfigStore(join(dir, "config.json")),
        },
        activeTaskId: "default",
        canStart: () => true,
        canCommit: () => true,
        getTurnsBegun: () => 1,
        setMakingRoom: () => undefined,
        notesGiven,
        getExchangeTaints: () => [],
        setExchangeTaints: () => undefined,
        getReadOutsideText: () => false,
        getVisualTaint: () => null,
        saveHistory: async () => undefined,
      });
      expect(sawSummaryCall).toBe(true);
      expect(engine.getHistory().length).toBeLessThan(longHistory.length);
    },
    testLimit(30_000),
  );

  it(
    "3.14: terminates a real overnight SDFT child process promptly on osEventBus user return and on cancelActiveOvernightRun()",
    async () => {
      const { dataDir, enc } = await makeEncryptedDir("astra-w4-sdft-cancel-");
      const config = new ConfigStore(join(dataDir, "config.json"));
      await config.load();
      await config.update({
        sdft: {
          enabled: true,
          minSamples: 4,
          minIdleMinutes: 30,
          maxGpuTempC: 85,
          pythonPath: process.execPath,
          trainerScriptPath: join(dataDir, "sleeper.js"),
        },
      });
      // Real long-running sleeper script acting as the trainer process.
      const readyFile = join(dataDir, "trainer-started.pid");
      await writeFile(
        join(dataDir, "sleeper.js"),
        `const fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
        "utf8",
      );
      const waitForReady = async (): Promise<void> => {
        const deadline = Date.now() + 5_000;
        while (!existsSync(readyFile) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(existsSync(readyFile)).toBe(true);
      };
      const baseModelDir = join(dataDir, "hf-base");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(baseModelDir, { recursive: true });
      await writeFile(join(baseModelDir, "config.json"), "{}");
      await writeFile(join(baseModelDir, "model.safetensors"), "weights");
      const convertScript = join(dataDir, "convert.py");
      await writeFile(convertScript, "print('ok')\n");
      const evalModelPath = join(dataDir, "eval-base.gguf");
      await writeFile(evalModelPath, "gguf-eval-stub");

      const traces = new TraceKeeper(40);
      seedCleanSdftTraces(traces);
      const sdftMgr = new SdftEpochManager({ rootDir: join(dataDir, "sdft-epochs"), encryptedStore: enc });

      let idleSeconds = 3_600;
      const osBus = new OsContextEventBus({
        desktopIdleFn: async () => ({ idleMs: idleSeconds * 1_000, signal: "desktop" as const }),
        isScreenLocked: () => false,
        inGame: () => null,
        pollIntervalMs: 0,
      });
      cleanups.push(() => osBus.dispose());
      await osBus.pollOnce();

      const ctrl = createEvolutionSdftController({
        dataPath: dataDir,
        appRoot: dataDir,
        config,
        getEncryptedStore: () => enc,
        getCompiledSkills: () => null,
        getSdftEpochManager: () => sdftMgr,
        getEngine: () => null,
        getGameWatch: () => null,
        getOsEventBus: () => osBus,
        getPlatformAdapter: () => null,
        getResourceGovernor: () => null,
        getTraces: () => traces,
        getMemoryDreamer: () => null,
        getScratchDir: () => join(dataDir, "scratch"),
        getSystemPrompt: () => "Sys",
        isLocked: () => false,
        isConversationActive: () => false,
        probeOvernightWindow: async () => ({
          userIdleMinutes: 60,
          onAcPower: true,
          gameActive: false,
          conversationActive: false,
          gpuTempC: 50,
          gpuBusyPercent: 2,
          totalVramGb: 24,
        }),
        activityCheckIntervalMs: 50,
      });

      // Scenario A: osEventBus user return kills running trainer quickly.
      await rm(readyFile, { force: true });
      const startedA = Date.now();
      const runA = ctrl.maybeRunOvernightSdft({
        forceCheck: true,
        baseModelDir,
        convertGgufScript: convertScript,
        evalModelPath,
        trainRootDir: dataDir,
      });
      await waitForReady();
      expect(ctrl.isOvernightRunActive()).toBe(true);
      idleSeconds = 1;
      await osBus.pollOnce();
      const resA = await runA;
      expect(Date.now() - startedA).toBeLessThan(5_000);
      expect(resA.promotionStatus).toBe("skipped");
      expect(resA.detail).toMatch(/user activity resumed/i);
      expect(ctrl.isOvernightRunActive()).toBe(false);

      // Scenario B: explicit cancelActiveOvernightRun("user chat started") kills running trainer quickly.
      await rm(readyFile, { force: true });
      idleSeconds = 3_600;
      await osBus.pollOnce();
      const startedB = Date.now();
      const runB = ctrl.maybeRunOvernightSdft({
        forceCheck: true,
        baseModelDir,
        convertGgufScript: convertScript,
        evalModelPath,
        trainRootDir: dataDir,
      });
      await waitForReady();
      expect(ctrl.isOvernightRunActive()).toBe(true);
      expect(ctrl.cancelActiveOvernightRun("user chat started")).toBe(true);
      const resB = await runB;
      expect(Date.now() - startedB).toBeLessThan(5_000);
      expect(resB.promotionStatus).toBe("skipped");
      expect(resB.detail).toContain("user chat started");
      expect(ctrl.isOvernightRunActive()).toBe(false);
    },
    testLimit(30_000),
  );

  it(
    "3.15: persists A2A fleet nodes, sticky revocations, identity, and awaiting approvals across restart, and executes/denies via Station Phone tokens",
    async () => {
      const { dataDir, enc } = await makeEncryptedDir("astra-w4-a2a-persist-");
      const approvalSecret = Buffer.alloc(32, 0x3a);
      const workerCert1 = makeCert("w4-worker-1");
      const workerKeys1 = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const workerCert2 = makeCert("w4-worker-2");
      const workerKeys2 = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      const makeCard = (
        nodeId: string,
        displayName: string,
        url: string,
        certSha256: string,
        pub: string,
        priv: string,
      ) =>
        signAaifAgentCard(
          {
            protocolVersion: "1.0",
            nodeId,
            displayName,
            endpoint: url,
            pinnedCertSha256: certSha256,
            signingPublicKeyPem: pub,
            capabilities: [
              {
                id: "write_artifact",
                name: "Write Artifact",
                description: "Writes an artifact on worker",
                accessClass: "write_or_destructive",
              },
            ],
            mcpTools: [],
            vramTotalMb: 16_384,
            vramFreeMb: 12_000,
            issuedAt: new Date(Date.now() - 5_000).toISOString(),
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
          priv,
        );

      // Boot 1: create orchestrator first so mTLS worker snapshots its real cert pin at startup.
      const orch1 = new A2aFleetOrchestrator({
        dataDir,
        encryptedStore: enc,
        approvalSecret,
      });
      const id1 = orch1.getLocalIdentity();

      let workerExecuted = 0;
      let currentCard1: ReturnType<typeof makeCard> | null = null;
      const worker1 = await createPinnedMtlsA2aWorkerServer({
        tlsKeyPem: workerCert1.keyPem,
        tlsCertPem: workerCert1.certPem,
        getAgentCard: () => {
          if (!currentCard1) throw new Error("card1 not initialized");
          return currentCard1;
        },
        allowedClientCertSha256: [id1.certSha256],
        trustedClientPublicKeys: { [id1.nodeId]: id1.signingPublicKeyPem },
        onExecute: async (env) => {
          workerExecuted += 1;
          return {
            ok: true,
            outputSummary: `Executed ${env.skill}`,
          };
        },
      });
      cleanups.push(() => worker1.close());
      const card1 = makeCard(
        "worker-alpha",
        "Worker Alpha",
        worker1.url,
        workerCert1.sha256,
        workerKeys1.publicKey,
        workerKeys1.privateKey,
      );
      currentCard1 = card1;
      const card2 = makeCard(
        "worker-beta",
        "Worker Beta",
        "https://127.0.0.1:44444",
        workerCert2.sha256,
        workerKeys2.publicKey,
        workerKeys2.privateKey,
      );

      expect(orch1.enrollNode({ card: card1 }).ok).toBe(true);
      expect(orch1.enrollNode({ card: card2 }).ok).toBe(true);
      expect(orch1.revokeNode("worker-beta").ok).toBe(true);
      const dispatched = orch1.dispatchMission({
        missionId: "mission-persist-1",
        title: "Persist Write Mission",
        nodes: [
          {
            id: "step_write",
            title: "Write artifact 1",
            targetNodeId: "worker-alpha",
            skill: "write_artifact",
            accessClass: "write_or_destructive",
            taintLabel: "task_scoped_clean",
            taskScopedPayload: { file: "out.txt" },
          },
          {
            id: "step_after",
            title: "Write artifact 2",
            targetNodeId: "worker-alpha",
            skill: "write_artifact",
            accessClass: "write_or_destructive",
            taintLabel: "task_scoped_clean",
            dependsOn: ["step_write"],
            taskScopedPayload: { file: "out2.txt" },
          },
        ],
      });
      expect(dispatched.ok).toBe(true);
      const stepBefore = orch1
        .snapshot()
        .missions.find((m) => m.missionId === "mission-persist-1")
        ?.steps.find((s) => s.id === "step_write");
      expect(stepBefore?.status).toBe("awaiting_owner_approval");
      expect(stepBefore?.approvalId).toBeTruthy();

      // Dispose Boot 1 -> sealed file must exist with zero plaintext canary leaks.
      await orch1.dispose();
      expect(existsSync(join(dataDir, A2A_FLEET_SEALED_FILE))).toBe(true);
      const sealedRaw = await readFile(join(dataDir, A2A_FLEET_SEALED_FILE), "utf8");
      expect(sealedRaw).not.toContain("worker-alpha");
      expect(sealedRaw).not.toContain("Persist Write Mission");

      // Boot 2: fresh orchestrator + StationContinuityHub hydrate persisted state and re-queue waiting approval.
      const leaseLedger = new FourDeviceLeaseLedger();
      const hub = new StationContinuityHub({
        leaseLedger,
        approvalSecret,
        authenticateUpgrade: () => ({ ok: false, status: 401, body: { error: "unused" } }),
        isSessionAlive: () => false,
      });
      const orch2 = new A2aFleetOrchestrator({
        dataDir,
        encryptedStore: enc,
        approvalSecret,
        getStationContinuityHub: () => hub,
        getLeaseLedger: () => leaseLedger,
      });
      cleanups.push(() => orch2.dispose());

      expect(await orch2.hydrateIfPersisted()).toBe(true);
      expect(orch2.getLocalIdentity().certSha256).toBe(id1.certSha256);
      // Sticky revocation survives restart!
      const reEnroll = orch2.enrollNode({ card: card2 });
      expect(reEnroll.ok).toBe(false);
      expect(reEnroll.code).toBe("REVOKED_KEY_REJECTED");

      const missionAfter = orch2
        .snapshot()
        .missions.find((m) => m.missionId === "mission-persist-1");
      const stepAfter = missionAfter?.steps.find((s) => s.id === "step_write");
      expect(stepAfter?.status).toBe("awaiting_owner_approval");
      const stepAfterApprovalId = stepAfter?.approvalId;
      if (!stepAfterApprovalId) throw new Error("Expected step_write approvalId");
      const queued = hub.getQueuedAction(stepAfterApprovalId);
      expect(queued).not.toBeNull();
      if (!queued) throw new Error("Expected queued action for step_write");

      // XR approval must be rejected!
      const xrToken = mintCrossDeviceApprovalToken({
        approvalId: queued.approvalId,
        actionId: queued.actionId,
        actionDigest: queued.actionDigest,
        deviceId: "xr-1",
        attestationType: "xr_tap",
        secret: approvalSecret,
      });
      const xrRes = hub.verifyAndExecuteTokenApproval({
        id: queued.approvalId,
        allow: true,
        approvalToken: xrToken,
        device: {
          id: "xr-1",
          name: "XR",
          role: "owner",
          pairedAt: new Date().toISOString(),
          lastSeenAt: null,
        },
        isOwner: true,
        byEndpoint: "xr_hud",
      });
      expect(xrRes.ok).toBe(false);

      // Phone token approval wakes up and executes step_write on the real pinned mTLS worker!
      const phoneToken = mintCrossDeviceApprovalToken({
        approvalId: queued.approvalId,
        actionId: queued.actionId,
        actionDigest: queued.actionDigest,
        deviceId: "phone-1",
        attestationType: "biometric",
        secret: approvalSecret,
      });
      const phoneRes = hub.verifyAndExecuteTokenApproval({
        id: queued.approvalId,
        allow: true,
        approvalToken: phoneToken,
        device: {
          id: "phone-1",
          name: "Phone",
          role: "owner",
          pairedAt: new Date().toISOString(),
          lastSeenAt: null,
        },
        isOwner: true,
        byEndpoint: "phone",
      });
      expect(phoneRes.ok).toBe(true);

      const settled = await orch2.waitForMissionSettledOrAwaitingApproval("mission-persist-1", 5_000);
      expect(workerExecuted).toBe(1);
      expect(settled?.steps.find((s) => s.id === "step_write")?.status).toBe("completed");
      // Dependent write step paused at awaiting_owner_approval -> deny from phone cancels it cleanly.
      const step2 = settled?.steps.find((s) => s.id === "step_after");
      expect(step2?.status).toBe("awaiting_owner_approval");
      const step2ApprovalId = step2?.approvalId;
      if (!step2ApprovalId) throw new Error("Expected step_after approvalId");
      const queued2 = hub.getQueuedAction(step2ApprovalId);
      if (!queued2) throw new Error("Expected queued action for step_after");
      const denyToken = mintCrossDeviceApprovalToken({
        approvalId: queued2.approvalId,
        actionId: queued2.actionId,
        actionDigest: queued2.actionDigest,
        deviceId: "phone-1",
        attestationType: "biometric",
        secret: approvalSecret,
      });
      const denyRes = hub.verifyAndExecuteTokenApproval({
        id: queued2.approvalId,
        allow: false,
        approvalToken: denyToken,
        device: {
          id: "phone-1",
          name: "Phone",
          role: "owner",
          pairedAt: new Date().toISOString(),
          lastSeenAt: null,
        },
        isOwner: true,
        byEndpoint: "phone",
      });
      expect(denyRes.ok).toBe(true);
      expect(
        orch2
          .snapshot()
          .missions.find((m) => m.missionId === "mission-persist-1")
          ?.steps.find((s) => s.id === "step_after")?.status,
      ).toBe("rejected");
    },
    testLimit(30_000),
  );
});
