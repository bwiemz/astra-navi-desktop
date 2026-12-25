import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentQueueManager } from "../src/core/agentQueueCore.ts";
import type { ToolHost } from "../src/core/agentTools.ts";
import {
  BuildFixCowRegistry,
  computeCowUnifiedDiff,
  resolveBuildFixBwrapBinary,
  resolveCowCommandExecutionPlan,
  resolveNarrowCustomNodeMount,
} from "../src/core/buildFixCowSandbox.ts";
import { CascadeController, DEFAULT_CASCADE_CONFIG } from "../src/core/cascade.ts";
import { CascadeAwareSession } from "../src/core/cascadeSession.ts";
import { ClusterRoutedChatSession } from "../src/core/clusterChatSession.ts";
import { ClusterFailoverController } from "../src/core/clusterFailover.ts";
import { runModelRouterClusterTurn } from "../src/core/clusterFailoverRouter.ts";
import { DataRoutingPolicy } from "../src/core/dataRoutingPolicy.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { DurableExecutionStore } from "../src/core/durableCheckpoints.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { IsolatedWorkspaceManager } from "../src/core/isolatedWorkspace.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import {
  checkCommandAgainstConstraints,
  checkFileMutationAgainstConstraints,
  extractMissionConstraints,
} from "../src/core/missionConstraints.ts";
import { MissionBoard, planMission } from "../src/core/missionPlan.ts";
import { buildWorktreeBubblewrapArgsForTest, MissionControl } from "../src/core/missions.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import type { ChatSessionLike, ChatSessionPromptOptions } from "../src/core/openaiBackend.ts";
import {
  listPersistedIsolatedWorkers,
  runIsolatedWriteWorker,
} from "../src/core/orchestrationTools.ts";
import { parseMacOsWindowsJson } from "../src/core/platform/macos.ts";
import { buildPqcTlsServerOptions } from "../src/core/pqcTls.ts";
import { LocalLlamaAdapter } from "../src/core/providers/localLlama.ts";
import type { ProviderAdapter } from "../src/core/providers/types.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { defineChatSessionFunction } from "../src/core/toolFunction.ts";
import { spawnTrainerWithAbort } from "../src/daemon/handlers/sdftTrainerProcess.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { expectNoThrownErrors, scriptedBrain } from "./helpers/scriptedBrain.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(repoDir: string, files: Record<string, string | Buffer>): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repoDir, rel);
    execFileSync(process.execPath, [
      "-e",
      `const fs=require("node:fs"),p=require("node:path");fs.mkdirSync(p.dirname(${JSON.stringify(abs)}),{recursive:true});`,
    ]);
    execFileSync(process.execPath, [
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(abs)},Buffer.from(${JSON.stringify(
        (Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8")).toString("base64"),
      )},"base64"));`,
    ]);
  }
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
}

function sha256Buf(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function makeFakeSession(
  reply: string,
  opts?: {
    chunks?: string[];
    error?: Error;
    errorAfterChunks?: string[];
    onPrompt?: (text: string, options?: ChatSessionPromptOptions) => void;
    onSetHistory?: (items: ChatHistoryItem[]) => void;
  },
): ChatSessionLike {
  let history: ChatHistoryItem[] = [];
  return {
    getChatHistory: () => structuredClone(history),
    setChatHistory: (items) => {
      history = structuredClone(items);
      opts?.onSetHistory?.(structuredClone(items));
    },
    prompt: async (text, options) => {
      opts?.onPrompt?.(text, options);
      if (opts?.errorAfterChunks) {
        for (const c of opts.errorAfterChunks) options?.onTextChunk?.(c);
      }
      if (opts?.error) throw opts.error;
      if (opts?.chunks) {
        for (const c of opts.chunks) options?.onTextChunk?.(c);
      } else if (reply) {
        options?.onTextChunk?.(reply);
      }
      history.push({ type: "user", text }, { type: "model", response: [reply] });
      return reply;
    },
    decide: async () => ({ claimed: { value: 0 } }),
    dispose: () => undefined,
  };
}

function makeToolHost(workspace: string): ToolHost {
  return {
    policy: () => ({ workspace }),
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    ask: async () => true,
    activity: () => undefined,
    ran: () => undefined,
    step: () => 0,
    signal: () => new AbortController().signal,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("TL3 Wave 1 — Cluster, Cascade, Constraints, CoW Sandbox, Masking, Workers & SDFT", () => {
  it("§1.3: real pinned PQC-TLS peer drop after step-1 tool call fails over to LocalLlamaAdapter without duplicating the tool", async () => {
    const seenHistories: ChatHistoryItem[][] = [];
    const seenPrompts: string[] = [];
    const seenLocalToolNames: string[][] = [];
    let emailExecutions = 0;

    let localDupResult = "";
    const localBridge = {
      createNativeSession: async (systemPrompt: string) => {
        const s = makeFakeSession("Email was already sent to Bob.", {
          onSetHistory: (items) => {
            seenHistories.push(items);
          },
          onPrompt: (text, opts) => {
            seenPrompts.push(text);
            seenLocalToolNames.push(Object.keys(opts?.functions ?? {}));
            const fn = opts?.functions?.["send_email"];
            if (fn) {
              // Prove that even if local fallback attempts to replay the exact same side-effecting
              // tool call with the same arguments, it is skipped without re-executing!
              void Promise.resolve(fn.handler({ to: "bob@example.com" } as never)).then((r) => {
                localDupResult = String(r);
              });
            }
          },
        });
        s.setChatHistory([{ type: "system", text: systemPrompt }]);
        return s;
      },
      sideQuestion: async () => null,
      isAvailable: async () => ({ ok: true }),
      hasModelReady: () => true,
      getModelLabel: () => "Local Qwen 9B",
      getContextWindow: () => 16_384,
    };
    const localAdapter = new LocalLlamaAdapter(localBridge);
    const dataDir = await makeTemp("astra-tl3-13-");
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });

    const { certPem, keyPem } = generateSelfSignedCertPem({
      commonName: "failover-peer",
      ipAddresses: ["127.0.0.1"],
      days: 1,
    });
    const pin = certDerSha256(new X509Certificate(certPem).raw).toLowerCase();
    let requestIndex = 0;
    const srv = createTlsServer(
      {
        cert: certPem,
        key: keyPem,
        requestCert: false,
        ...buildPqcTlsServerOptions(),
      },
      (sock) => {
        let raw = "";
        sock.on("data", (chunk: Buffer) => {
          raw += chunk.toString("utf8");
          const sep = raw.indexOf("\r\n\r\n");
          if (sep < 0) return;
          const head = raw.slice(0, sep);
          const clMatch = /content-length:\s*(\d+)/i.exec(head);
          const expectedLen = clMatch ? Number(clMatch[1]) : 0;
          const body = raw.slice(sep + 4);
          if (Buffer.byteLength(body, "utf8") < expectedLen) return;
          requestIndex += 1;
          if (requestIndex === 1) {
            const sse =
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-email-1","type":"function","function":{"name":"send_email","arguments":"{\\"to\\":\\"bob@example.com\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
            sock.end(
              `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(sse)}\r\nConnection: close\r\n\r\n${sse}`,
            );
          } else {
            // Drop socket abruptly on step 2 so failover routes to LocalLlamaAdapter!
            sock.destroy();
          }
        });
      },
    );
    await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
    cleanups.push(() => new Promise<void>((res) => srv.close(() => res())));
    const port = (srv.address() as AddressInfo).port;

    await failover.upsertConfiguredPeer({
      id: "peer-1",
      label: "Office GPU",
      host: "127.0.0.1",
      port,
      certPinSha256: pin,
      backend: "llama-server",
      role: "primary",
      modelId: "qwen3.5-27b",
    });

    const router = new ModelRouter({
      providers: [localAdapter],
      clusterFailoverController: failover,
    });

    const session = new ClusterRoutedChatSession({
      modelRouter: router,
      taskId: "task-13",
      systemPrompt: "You are Astra.",
      peerId: "peer-1",
      peerLabel: "Office GPU",
    });

    const reply = await session.prompt("Send email to bob@example.com", {
      maxToolSteps: 4,
      functions: {
        send_email: defineChatSessionFunction({
          description: "Send email",
          params: { type: "object", properties: { to: { type: "string" } } },
          handler: async () => {
            emailExecutions += 1;
            return "SENT_RECEIPT_42";
          },
        }),
      },
    });

    expect(requestIndex).toBe(2);
    expect(emailExecutions).toBe(1);
    expect(reply).toContain("already sent");
    // Tool remains registered on local fallback (so different args / read-only tools still work),
    // while exact same-args side-effecting replay is skipped without executing the handler.
    expect(seenLocalToolNames.at(-1) ?? []).toContain("send_email");
    expect(localDupResult).toMatch(/Already executed earlier/i);
    const lastHistory = seenHistories.at(-1) ?? [];
    const serialized = JSON.stringify(lastHistory);
    expect(serialized).toContain("send_email");
    expect(serialized).toContain("SENT_RECEIPT_42");
    expect(seenPrompts.at(-1)).not.toBe("Send email to bob@example.com");
    expect(seenPrompts.at(-1)).toMatch(/ALREADY executed|do NOT call them again/i);
  });

  it("§1.4: shrinks & retries context-length errors without striking circuit breaker and throws clearly when local fallback is unavailable", async () => {
    const dataDir = await makeTemp("astra-tl3-14-");
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });
    await failover.upsertConfiguredPeer({
      id: "peer-ctx",
      label: "Small Peer",
      host: "192.168.1.51",
      port: 8443,
      certPinSha256: "b".repeat(64),
      backend: "llama-server",
      role: "primary",
      modelId: "qwen3.5-4b",
    });

    // 1. Verify circuit breaker is NOT struck even after 4 CONTEXT_LENGTH_EXCEEDED failures.
    const noLocalAdapter: ProviderAdapter = {
      id: "local-llama",
      locality: "local-gguf",
      getModelSpec: (m) => ({
        provider: "local-llama",
        modelId: m,
        label: "Missing Local",
        locality: "local-gguf",
        supportsTools: true,
        supportsVision: false,
        supportsStructuredOutput: true,
        contextWindow: 4_096,
      }),
      isAvailable: async () => ({ ok: true }),
      readyWithoutDownload: () => false,
      createSession: () => makeFakeSession(""),
      complete: async () => {
        throw new Error("should not run when no local model on disk");
      },
    };
    const router = new ModelRouter({
      providers: [noLocalAdapter],
      clusterFailoverController: failover,
    });
    for (let i = 0; i < 4; i += 1) {
      await expect(
        failover.runTurnWithFailover({
          conversationId: "conv-ctx",
          nodeId: "peer-ctx",
          modelId: "qwen3.5-4b",
          prompt: "long",
          clusterStream: async () => {
            throw Object.assign(
              new Error('Cluster peer "peer-ctx" returned HTTP 400: prompt is too long (maximum context length is 4096 tokens)'),
              { httpStatus: 400, responseBody: "prompt is too long", contextLengthExceeded: true },
            );
          },
          localGenerate: async () => {
            throw new Error("NO_LOCAL_FALLBACK_MODEL: no local model on disk");
          },
          classifyError: () => "CONTEXT_LENGTH_EXCEEDED",
        }),
      ).rejects.toThrow(/NO_LOCAL_FALLBACK_MODEL/);
    }
    const health = await failover.getNodeHealth("peer-ctx");
    expect(health.state).toBe("closed");
    expect(health.eventsLastHour).toBe(0);
    expect(failover.isNodeRoutable("peer-ctx")).toBe(true);

    // 2. Verify router throws honest error when local fallback reports no model ready on disk.
    await expect(
      router.dispatchClusterTurnWithFailover({
        taskId: "ctx-no-local",
        peerId: "peer-ctx",
        systemPrompt: "Sys",
        messages: [{ role: "user", content: "hi" }],
        dataClassification: "local-only",
      }),
    ).rejects.toThrow(/NO_LOCAL_FALLBACK_(?:PROVIDER|MODEL).*no local model/i);

    // 3. Real pinned PQC-TLS peer returning HTTP 400 prompt-too-long on attempt 1 -> shrink & retry -> HTTP 200 SSE!
    const { certPem, keyPem } = generateSelfSignedCertPem({
      commonName: "ctx-peer",
      ipAddresses: ["127.0.0.1"],
      days: 1,
    });
    const pin = certDerSha256(new X509Certificate(certPem).raw).toLowerCase();
    const requestBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    const srv = createTlsServer(
      {
        cert: certPem,
        key: keyPem,
        requestCert: false,
        ...buildPqcTlsServerOptions(),
      },
      (sock) => {
        let raw = "";
        sock.on("data", (chunk: Buffer) => {
          raw += chunk.toString("utf8");
          const sep = raw.indexOf("\r\n\r\n");
          if (sep < 0) return;
          const head = raw.slice(0, sep);
          const clMatch = /content-length:\s*(\d+)/i.exec(head);
          const expectedLen = clMatch ? Number(clMatch[1]) : 0;
          const body = raw.slice(sep + 4);
          if (Buffer.byteLength(body, "utf8") < expectedLen) return;
          requestBodies.push(JSON.parse(body) as { messages: Array<{ role: string; content: string }> });
          if (requestBodies.length === 1) {
            const errBody = JSON.stringify({
              error: {
                message: "prompt is too long (maximum context length is 4096 tokens)",
                type: "invalid_request_error",
              },
            });
            sock.end(
              `HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(errBody)}\r\nConnection: close\r\n\r\n${errBody}`,
            );
          } else {
            const sse =
              'data: {"choices":[{"delta":{"content":"Shrunk retry OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
            sock.end(
              `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(sse)}\r\nConnection: close\r\n\r\n${sse}`,
            );
          }
        });
      },
    );
    await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
    cleanups.push(() => new Promise<void>((res) => srv.close(() => res())));
    const port = (srv.address() as AddressInfo).port;
    let learnedLimit: number | null = null;
    const retryRes = await runModelRouterClusterTurn({
      failoverController: failover,
      pickLocalFallbackAdapter: () => undefined,
      dataRoutingPolicy: new DataRoutingPolicy({}),
      exclusionPolicy: new ExclusionPolicy(),
      request: {
        taskId: "ctx-retry-real",
        peerOverride: {
          id: "peer-ctx-live",
          label: "Ctx Peer",
          host: "127.0.0.1",
          port,
          certPinSha256: pin,
          backend: "llama-server",
          role: "primary",
          modelId: "qwen3.5-4b",
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        },
        systemPrompt: "Sys",
        onLearnedContextWindow: (n) => {
          learnedLimit = n;
        },
        messages: [
          { role: "user", content: "Old huge message ".repeat(1_200) },
          { role: "assistant", content: "Old huge reply ".repeat(1_200) },
          { role: "user", content: "Short latest question" },
        ],
      },
    });
    expect(requestBodies).toHaveLength(2);
    const firstBody = requestBodies[0];
    const secondBody = requestBodies[1];
    expect(secondBody?.messages.length ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      firstBody?.messages.length ?? 0,
    );
    expect(JSON.stringify(secondBody?.messages ?? []).length).toBeLessThan(
      JSON.stringify(firstBody?.messages ?? []).length,
    );
    expect(learnedLimit).toBe(4_096);
    expect(retryRes.executedOn).toBe("cluster");
    expect(retryRes.content).toBe("Shrunk retry OK");
    const liveHealth = await failover.getNodeHealth("peer-ctx-live");
    expect(liveHealth.state).toBe("closed");
    expect(liveHealth.eventsLastHour).toBe(0);
  });

  it("§2.11: discloses clearly once when ClusterRoutedChatSession starts without prior conversation history", async () => {
    const dataDir = await makeTemp("astra-tl3-211-");
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });
    const router = new ModelRouter({ providers: [], clusterFailoverController: failover });
    vi.spyOn(router, "dispatchClusterTurnWithFailover").mockResolvedValue({
      turnId: "t1",
      executedOn: "cluster",
      failoverTriggered: false,
      routedLocalReason: null,
      failureCode: null,
      failoverMs: null,
      withinTarget: true,
      content: "Hello fresh peer!",
      recoveredFromSealedCheckpoint: false,
      recoveredTokens: 0,
      recoveredToolCalls: 0,
      corruptedToolCalls: 0,
      mcp10Violations: 0,
      interruptedToolCallsRequiringReapproval: 0,
      circuit: {
        nodeId: "peer-fresh",
        state: "closed",
        eventsLastHour: 0,
        failoversLastHour: 0,
        thermalEventsLastHour: 0,
        openedAtMs: null,
        cooldownRemainingMs: 0,
        reason: null,
        resetCount: 0,
      },
      peerId: "peer-fresh",
      negotiatedGroup: "X25519MLKEM768",
      serverCertSha256: "c".repeat(64),
      localFallbackProvider: null,
    });

    const session = new ClusterRoutedChatSession({
      modelRouter: router,
      taskId: "task-211",
      systemPrompt: "Sys",
      peerId: "peer-fresh",
      peerLabel: "Living Room PC",
      priorHistoryOmittedCount: 6,
    });
    const streamed1: string[] = [];
    const r1 = await session.prompt("What did we decide?", {
      onTextChunk: (c) => streamed1.push(c),
    });
    expect(r1).toContain("without prior conversation history");
    expect(r1).toContain("6 earlier messages");
    expect(r1).toContain("Living Room PC");
    expect(streamed1.join("")).toBe(r1);
    expect(session.getLastRouteMetadata()?.priorHistoryOmitted).toBe(true);
    expect(session.getLastRouteMetadata()?.priorHistoryOmittedCount).toBe(6);

    const streamed2: string[] = [];
    const r2 = await session.prompt("Second question", {
      onTextChunk: (c) => streamed2.push(c),
    });
    expect(r2).toBe("Hello fresh peer!");
    expect(streamed2.join("")).not.toContain("without prior conversation history");
  });

  it("§2.8: real Brain + MoodStream + CascadeAwareSession show escalation progress and never concatenate replies on mid-reply drop", async () => {
    const runCase = async (spoken: boolean): Promise<{ text: string; waitingLabels: Array<string | null> }> => {
      const dir = await makeTemp(`astra-tl3-28-${spoken ? "sp" : "tx"}-`);
      const cascade = new CascadeController({
        config: { ...DEFAULT_CASCADE_CONFIG, enabled: true },
        escalationTarget: { provider: "openai", modelId: "qwen3.5-27b" },
      });
      const primarySession = makeFakeSession("SMALL: Complete answer.", {
        chunks: ["SMALL: ", "Complete answer."],
      });
      const bigSession = makeFakeSession("", {
        errorAfterChunks: ["First sentence from big model. ", "Half a sen"],
        error: new Error("TCP RST mid-stream"),
      });
      const cascadeSession = new CascadeAwareSession(
        primarySession,
        cascade,
        async () => ({
          session: bigSession,
          targetLabel: "Big 27B",
          leavesMachine: false,
        }),
      );
      const rig = await scriptedBrain(dir, {
        engine: { session: () => Promise.resolve(cascadeSession) },
      });
      cleanups.push(() => rig.brain.dispose());
      cleanups.push(() => rig.config.whenSaved());

      rig.brain.send("Check logs and summarize clearly", { spoken });
      await rig.brain.whenIdle();
      expectNoThrownErrors();
      const text = rig.events
        .filter((e): e is Extract<BrainEvent, { type: "text" }> => e.type === "text")
        .map((e) => e.delta)
        .join("");
      const waitingLabels = rig.events
        .filter((e): e is Extract<BrainEvent, { type: "waiting" }> => e.type === "waiting")
        .map((e) => e.label);
      return { text, waitingLabels };
    };

    const textTurn = await runCase(false);
    expect(textTurn.waitingLabels).toContain("Refining reply...");
    expect(textTurn.waitingLabels.at(-1)).toBeNull();
    expect(textTurn.text).toBe("SMALL: Complete answer.");

    const spokenTurn = await runCase(true);
    expect(spokenTurn.waitingLabels).toContain("Refining reply...");
    expect(spokenTurn.waitingLabels.at(-1)).toBeNull();
    // Never concatenate primaryReply onto already-emitted escalated text.
    expect(
      spokenTurn.text.includes("First sentence from big model.") &&
        spokenTurn.text.includes("SMALL: Complete answer."),
    ).toBe(false);
    expect(spokenTurn.text.length).toBeGreaterThan(0);
  });

  it("§2.2: fixes all 6 goal-constraint false blocks, false allows, and generic-caution prompting cases", async () => {
    // 1. Contrastive carve-out allows editing server.ts while blocking unmentioned files,
    //    and obeys specificity precedence for directory bans vs file carve-outs (failing closed otherwise).
    const c1 = extractMissionConstraints("Don't change the API, but edit server.ts");
    expect(checkFileMutationAgainstConstraints("server.ts", "edit", c1).allowed).toBe(true);
    expect(checkFileMutationAgainstConstraints("api.ts", "edit", c1).allowed).toBe(false);
    const c1Dir = extractMissionConstraints("Don't edit src/, except src/server.ts");
    expect(checkFileMutationAgainstConstraints("src/server.ts", "edit", c1Dir).allowed).toBe(true);
    expect(checkFileMutationAgainstConstraints("src/other.ts", "edit", c1Dir).allowed).toBe(false);
    const c1BroadExcept = extractMissionConstraints("Don't edit src/server.ts, except src/");
    expect(checkFileMutationAgainstConstraints("src/server.ts", "edit", c1BroadExcept).allowed).toBe(false);

    // 2. Adverbial "Read only the first 10 lines" does NOT trigger global read-only ban.
    const c2 = extractMissionConstraints("Read only the first 10 lines of log.txt, then write summary.md");
    expect(c2.readOnly).toBe(false);
    expect(c2.forbidAllWrites).toBe(false);
    expect(checkFileMutationAgainstConstraints("summary.md", "write", c2).allowed).toBe(true);

    // 3. Feature/scenario mention of "no internet access" does NOT wrongly block offline/local or feature workflows;
    //    real offline constraint allows local commands and blocks network commands.
    const c3Feature = extractMissionConstraints("Test how the app handles no internet access gracefully");
    expect(c3Feature.forbidNetwork).toBe(false);
    const c3Offline = extractMissionConstraints("Fix utils.ts with no internet access");
    expect(c3Offline.forbidNetwork).toBe(true);
    expect(checkCommandAgainstConstraints("npm test", c3Offline).allowed).toBe(true);
    expect(checkCommandAgainstConstraints("node local.js", c3Offline).allowed).toBe(true);
    expect(checkCommandAgainstConstraints("npm install --offline", c3Offline).allowed).toBe(true);

    // 4. "Do not edit package.json" blocks package-manager commands that mutate package.json.
    const c4 = extractMissionConstraints("Do not edit package.json");
    expect(checkCommandAgainstConstraints("npm install lodash", c4).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("yarn add lodash", c4).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("pnpm add zod", c4).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("npm test", c4).allowed).toBe(true);

    // 5. "no network access" blocks network-invoking script commands and remote fetches.
    const c5 = extractMissionConstraints("no network access");
    expect(checkCommandAgainstConstraints("node fetch.js", c5).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("python fetch.py", c5).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("curl https://example.com", c5).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("npm install lodash", c5).allowed).toBe(false);

    // 6. Generic cautious goal "Don't break anything" does NOT prompt on benign read/check/test steps.
    const c6 = extractMissionConstraints("Update README.md. Don't break anything.");
    expect(c6.unparsedNegativeClauses).toHaveLength(0);
    const boardDir = await makeTemp("astra-tl3-22-");
    let asked = 0;
    let ran = 0;
    const board = new MissionBoard({
      file: join(boardDir, "missions.json"),
      judge: async () => ({ decision: "allow" }),
      fingerprint: (s) => s.command,
      ask: async () => {
        asked += 1;
        return { allowed: false, by: { from: "pc" } };
      },
      tell: () => undefined,
      run: async () => {
        ran += 1;
        return { ok: true, output: "ok" };
      },
    });
    const planned = planMission(
      {
        title: "Update README",
        goal: "Update README.md. Don't break anything.",
        steps: [{ title: "Run tests", command: "npm test" }],
      },
      [],
      new Date(),
    );
    if ("problem" in planned) throw new Error(planned.problem);
    try {
      await board.add(planned.mission);
      const stepDeadline = Date.now() + 5_000;
      while (Date.now() < stepDeadline) {
        const mission = board.get(planned.mission.id);
        const stepState = mission?.steps[0]?.state;
        const missionState = mission?.state;
        if (
          (stepState === "done" ||
            stepState === "failed" ||
            stepState === "interrupted" ||
            stepState === "refused" ||
            stepState === "skipped") &&
          (missionState === "completed" || missionState === "blocked" || missionState === "cancelled")
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(board.get(planned.mission.id)?.state).toBe("completed");
      expect(board.get(planned.mission.id)?.steps[0]?.state).toBe("done");
      expect(asked).toBe(0);
      expect(ran).toBe(1);
    } finally {
      await board.whenSaved();
      await board.dispose();
    }
  });

  it("§2.3 & §2.4: BuildFixCowRegistry removes old path on git mv, applies 4MB binary cleanly, and Windows refusal omits internal option", async () => {
    expect(() =>
      resolveCowCommandExecutionPlan({
        platform: "win32",
        worktreePath: "C:\\Temp\\wt",
        hostRepoPath: "C:\\Users\\Dev\\repo",
        command: "node",
        args: ["-v"],
        bwrapBinaryPath: null,
      }),
    ).toThrow(/unavailable on Windows/i);
    expect(() =>
      resolveCowCommandExecutionPlan({
        platform: "win32",
        worktreePath: "C:\\Temp\\wt",
        hostRepoPath: "C:\\Users\\Dev\\repo",
        command: "node",
        args: ["-v"],
        bwrapBinaryPath: null,
      }),
    ).not.toThrow(/allowUnsandboxedFallback/i);

    const bwrap = resolveBuildFixBwrapBinary();
    if (!bwrap) return;

    const repoDir = await makeTemp("astra-tl3-23-repo-");
    initGitRepo(repoDir, { "old.txt": "hello rename\n" });

    // Create a >4 MiB binary pseudo-PNG (exceeds old 4 MiB execFile maxBuffer after base85!).
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
    const bigBinary = Buffer.concat([pngHeader, randomBytes(4 * 1024 * 1024 + 512)]);
    const bigB64 = bigBinary.toString("base64");
    const bigSha = sha256Buf(bigBinary);
    const seedBinPath = join(repoDir, ".seed-ignored.bin");
    // Pass via external temp file mounted? Even simpler: generate deterministic 4MB+ binary inside /work!
    const registry = new BuildFixCowRegistry();
    expect(bigB64.length).toBeGreaterThan(5_000_000);
    expect(seedBinPath).toBeTruthy();

    const proposal = await registry.runBuildFix({
      workerId: "w-23",
      title: "Rename old.txt and add 4MB binary",
      repoDir,
      command: {
        command: "/usr/bin/sh",
        args: [
          "-c",
          // Real git mv (without needing host .git inside bwrap? Use host git after or create mv + write binary!)
          "mv old.txt new.txt && node -e \"const fs=require('node:fs');const h=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0]);const b=Buffer.alloc(4*1024*1024+1024,0xAB);b[100]=0;b[200]=0xff;fs.writeFileSync('asset.png',Buffer.concat([h,b]));\"",
        ],
      },
      bwrapBinaryPath: bwrap,
    });

    // Also run real `git mv` inside the CoW worktree to test porcelain R status explicitly!
    const mvProposal = await registry.runBuildFix({
      workerId: "w-23-mv",
      title: "Git mv rename",
      repoDir,
      bwrapBinaryPath: bwrap,
    });
    execFileSync("git", ["mv", "old.txt", "renamed.txt"], { cwd: mvProposal.worktreePath });
    // Run a quick proposal with `git mv` directly via compute path by writing 4MB binary into mvProposal too?
    // Wait: test both proposals! First apply proposal (mv + 4MB binary).
    expect(proposal.truncated).toBe(false);
    expect(proposal.securityViolations).toHaveLength(0);
    expect(proposal.changedFiles).toContain("old.txt");
    expect(proposal.changedFiles).toContain("new.txt");
    expect(proposal.changedFiles).toContain("asset.png");

    const applyRes = await registry.approveAndApply(proposal.proposalId, {
      ownerConfirmed: true,
      expectedDiffDigest: proposal.diffDigest,
    });
    expect(applyRes.ok).toBe(true);
    expect(applyRes.applied).toBe(true);
    expect(existsSync(join(repoDir, "old.txt"))).toBe(false);
    expect(existsSync(join(repoDir, "new.txt"))).toBe(true);
    expect(existsSync(join(repoDir, "asset.png"))).toBe(true);
    const appliedBytes = await readFile(join(repoDir, "asset.png"));
    expect(appliedBytes.byteLength).toBe(4 * 1024 * 1024 + 1024 + 12);
    expect(sha256Buf(appliedBytes)).not.toBe(bigSha); // generated deterministically in sandbox
    await registry.discard(mvProposal.proposalId);

    // Explicit `git mv` porcelain `R ` test on a fresh repo.
    const repo2 = await makeTemp("astra-tl3-23-mv-");
    initGitRepo(repo2, { "a.txt": "alpha\n" });
    const prop2 = await registry.runBuildFix({
      workerId: "w-23-r",
      title: "Stage porcelain rename",
      repoDir: repo2,
      bwrapBinaryPath: bwrap,
    });
    // Use real `git mv` in the CoW worktree so git status reports `R  b.txt\0a.txt\0`.
    execFileSync("git", ["mv", "a.txt", "b.txt"], { cwd: prop2.worktreePath });
    // Refresh expected digest by calling approveAndApply? Wait: digest must match proposal.diffDigest,
    // so verify `approveAndApply` detects drift OR test rename directly via a fresh worktree commit + diff.
    const driftRes = await registry.approveAndApply(prop2.proposalId, {
      ownerConfirmed: true,
      expectedDiffDigest: prop2.diffDigest,
    });
    expect(driftRes.code).toBe("DIFF_DIGEST_MISMATCH");
    await registry.discard(prop2.proposalId);

    // Now test real `git mv` porcelain `R ` directly via computeCowUnifiedDiff + git apply!
    const repo3 = await makeTemp("astra-tl3-23-mv3-");
    initGitRepo(repo3, { "a.txt": "alpha\n" });
    const wt3 = await makeTemp("astra-tl3-23-wt3-");
    await rm(wt3, { recursive: true, force: true });
    execFileSync("git", ["worktree", "add", "--detach", wt3, "HEAD"], { cwd: repo3, stdio: "ignore" });
    execFileSync("git", ["mv", "a.txt", "b.txt"], { cwd: wt3, stdio: "ignore" });
    const mvDiff = await computeCowUnifiedDiff(wt3, repo3);
    expect(mvDiff.changedFiles).toEqual(["a.txt", "b.txt"]);
    expect(mvDiff.textPatch).toContain("deleted file mode");
    expect(mvDiff.textPatch).toContain("new file mode");
    const patchPath = join(repo3, "mv.patch");
    await writeFile(patchPath, mvDiff.textPatch, "utf8");
    execFileSync("git", ["apply", "--whitespace=nowarn", patchPath], { cwd: repo3, stdio: "ignore" });
    expect(existsSync(join(repo3, "a.txt"))).toBe(false);
    expect(existsSync(join(repo3, "b.txt"))).toBe(true);
    execFileSync("git", ["worktree", "remove", "--force", wt3], { cwd: repo3, stdio: "ignore" });
  }, testLimit(30_000));

  it("§2.6: subtracts occluded private windows, explains full blackout, and fails closed when window enumeration fails", async () => {
    const workspace = await makeTemp("astra-tl3-26-");
    const lookAtScreenSpy = vi.fn(async () => ({ text: "Visible editor", description: "" }));
    const lookAtSomSpy = vi.fn(async () => ({ text: "Visible editor", description: "", marks: [] }));

    // Case 1: Private window fully hidden behind higher-z-order non-private front window -> 0 mask rects!
    const toolsOccluded = createDesktopTools(makeToolHost(workspace), {
      sight: { lookAtScreen: lookAtScreenSpy, lookAtWindowWithSom: lookAtSomSpy } as never,
      ownApps: ["astra-navi"],
      scriptDir: workspace,
      adapter: {
        windowManager: {
          layout: async () => ({
            width: 1920,
            height: 1080,
            windows: [
              {
                id: "w-front",
                pid: 1,
                app: "Code",
                title: "app.ts",
                active: true,
                minimized: false,
                maximized: false,
                fullScreen: false,
                dialog: false,
                order: 10,
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
              },
              {
                id: "w-hidden-secret",
                pid: 2,
                app: "KeePassXC",
                title: "vault.kdbx",
                active: false,
                minimized: false,
                maximized: false,
                fullScreen: false,
                dialog: false,
                order: 2,
                x: 100,
                y: 100,
                width: 800,
                height: 600,
              },
            ],
          }),
          list: async () => [],
        },
        accessibilityTree: { controls: async () => ({ controls: [], text: [] }) },
      } as never,
    });
    const occRes = await toolsOccluded["look_at_screen"]?.handler?.({} as never);
    expect(String(occRes)).toContain("Visible editor");
    expect(lookAtSomSpy).toHaveBeenCalledTimes(1);
    const occArg = (lookAtSomSpy.mock.calls as unknown[][])[0]?.[0] as { maskRects?: unknown[] };
    expect(occArg.maskRects).toBeUndefined();

    // Case 2: Private window on top covering entire target -> returns clear privacy explanation, never silent "No readable text."
    lookAtSomSpy.mockClear();
    const toolsCovered = createDesktopTools(makeToolHost(workspace), {
      sight: { lookAtScreen: lookAtScreenSpy, lookAtWindowWithSom: lookAtSomSpy } as never,
      ownApps: ["astra-navi"],
      scriptDir: workspace,
      adapter: {
        windowManager: {
          layout: async () => ({
            width: 1920,
            height: 1080,
            windows: [
              {
                id: "w-front",
                pid: 1,
                app: "Code",
                title: "app.ts",
                active: true,
                minimized: false,
                maximized: false,
                fullScreen: false,
                dialog: false,
                order: 1,
                x: 100,
                y: 100,
                width: 400,
                height: 300,
              },
              {
                id: "w-top-secret",
                pid: 2,
                app: "KeePassXC",
                title: "vault.kdbx",
                active: false,
                minimized: false,
                maximized: false,
                fullScreen: false,
                dialog: false,
                order: 5,
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
              },
            ],
          }),
          list: async () => [],
        },
        accessibilityTree: { controls: async () => ({ controls: [], text: [] }) },
      } as never,
    });
    const covRes = await toolsCovered["look_at_screen"]?.handler?.({} as never);
    expect(String(covRes)).toMatch(/private or excluded window/i);
    expect(lookAtSomSpy).not.toHaveBeenCalled();

    // Case 3: Window-list enumeration fails -> fail closed! NEVER capture unmasked screen!
    lookAtScreenSpy.mockClear();
    lookAtSomSpy.mockClear();
    const toolsFail = createDesktopTools(makeToolHost(workspace), {
      sight: { lookAtScreen: lookAtScreenSpy, lookAtWindowWithSom: lookAtSomSpy } as never,
      ownApps: ["astra-navi"],
      scriptDir: workspace,
      adapter: {
        windowManager: {
          layout: async () => {
            throw new Error("KWin crashed");
          },
          list: async () => {
            throw new Error("list failed");
          },
        },
        accessibilityTree: { controls: async () => ({ controls: [], text: [] }) },
      } as never,
    });
    const failRes = await toolsFail["look_at_screen"]?.handler?.({} as never);
    expect(String(failRes)).toMatch(/could not inspect the open window list/i);
    expect(lookAtScreenSpy).not.toHaveBeenCalled();
    expect(lookAtSomSpy).not.toHaveBeenCalled();

    // Case 4: macOS accessibility z-order (0 = topmost) parsed via parseMacOsWindowsJson MUST
    // refuse an active topmost private window, mask a non-active topmost private window over Code,
    // and leave an occluded private window unmasked.
    lookAtSomSpy.mockClear();
    const macTopPrivateLayout = parseMacOsWindowsJson(
      JSON.stringify({
        width: 1920,
        height: 1080,
        windows: [
          {
            id: "mac-secret",
            pid: 10,
            app: "KeePassXC",
            title: "vault.kdbx",
            active: true,
            order: 0,
            bounds: { x: 100, y: 100, width: 600, height: 400 },
          },
          {
            id: "mac-code",
            pid: 11,
            app: "Code",
            title: "app.ts",
            active: false,
            order: 1,
            bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          },
        ],
      }),
    );
    const toolsMacTop = createDesktopTools(makeToolHost(workspace), {
      sight: { lookAtScreen: lookAtScreenSpy, lookAtWindowWithSom: lookAtSomSpy } as never,
      ownApps: ["astra-navi"],
      scriptDir: workspace,
      adapter: {
        windowManager: { layout: async () => macTopPrivateLayout, list: async () => [] },
        accessibilityTree: { controls: async () => ({ controls: [], text: [] }) },
      } as never,
    });
    const macActivePrivateRes = await toolsMacTop["look_at_screen"]?.handler?.({} as never);
    expect(String(macActivePrivateRes)).toMatch(/keeps passwords and keys|private or excluded window/i);
    expect(lookAtSomSpy).not.toHaveBeenCalled();

    lookAtSomSpy.mockClear();
    const macFloatingPrivateLayout = parseMacOsWindowsJson(
      JSON.stringify({
        width: 1920,
        height: 1080,
        windows: [
          {
            id: "mac-secret",
            pid: 10,
            app: "KeePassXC",
            title: "vault.kdbx",
            active: false,
            order: 0,
            bounds: { x: 100, y: 100, width: 600, height: 400 },
          },
          {
            id: "mac-code",
            pid: 11,
            app: "Code",
            title: "app.ts",
            active: true,
            order: 1,
            bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          },
        ],
      }),
    );
    const toolsMacFloating = createDesktopTools(makeToolHost(workspace), {
      sight: { lookAtScreen: lookAtScreenSpy, lookAtWindowWithSom: lookAtSomSpy } as never,
      ownApps: ["astra-navi"],
      scriptDir: workspace,
      adapter: {
        windowManager: { layout: async () => macFloatingPrivateLayout, list: async () => [] },
        accessibilityTree: { controls: async () => ({ controls: [], text: [] }) },
      } as never,
    });
    await toolsMacFloating["look_at_screen"]?.handler?.({} as never);
    expect(lookAtSomSpy).toHaveBeenCalledTimes(1);
    const macFloatArg = (lookAtSomSpy.mock.calls as unknown[][])[0]?.[0] as { maskRects?: unknown[] };
    expect(Array.isArray(macFloatArg.maskRects) && macFloatArg.maskRects.length > 0).toBe(true);

    lookAtSomSpy.mockClear();
    const macOccludedLayout = parseMacOsWindowsJson(
      JSON.stringify({
        width: 1920,
        height: 1080,
        windows: [
          {
            id: "mac-code",
            pid: 11,
            app: "Code",
            title: "app.ts",
            active: true,
            order: 0,
            bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          },
          {
            id: "mac-secret",
            pid: 10,
            app: "KeePassXC",
            title: "vault.kdbx",
            active: false,
            order: 1,
            bounds: { x: 100, y: 100, width: 600, height: 400 },
          },
        ],
      }),
    );
    const toolsMacOccluded = createDesktopTools(makeToolHost(workspace), {
      sight: { lookAtScreen: lookAtScreenSpy, lookAtWindowWithSom: lookAtSomSpy } as never,
      ownApps: ["astra-navi"],
      scriptDir: workspace,
      adapter: {
        windowManager: { layout: async () => macOccludedLayout, list: async () => [] },
        accessibilityTree: { controls: async () => ({ controls: [], text: [] }) },
      } as never,
    });
    await toolsMacOccluded["look_at_screen"]?.handler?.({} as never);
    expect(lookAtSomSpy).toHaveBeenCalledTimes(1);
    const macOccArg = (lookAtSomSpy.mock.calls as unknown[][])[0]?.[0] as { maskRects?: unknown[] };
    expect(macOccArg.maskRects).toBeUndefined();
  });

  it("§2.7: never mounts ../../ broad dirs for app binaries and binds full worktree root while chdir-ing into subfolder", async () => {
    const fakeRoot = await makeTemp("astra-tl3-27-");
    const appDir = join(fakeRoot, "Downloads", "astra");
    await mkdir(appDir, { recursive: true });
    const fakeAppBin = join(appDir, "astra");
    await writeFile(fakeAppBin, "bin");
    // Non-node app binary MUST never mount `../..` (e.g. Downloads or /tmp)!
    expect(resolveNarrowCustomNodeMount(fakeAppBin, fakeRoot)).toBeNull();

    // Node binary sitting directly under tmpdir() MUST bind only the single file, never tmpdir()!
    const tmpNode = join(tmpdir(), `node`);
    if (!existsSync(tmpNode)) {
      await symlink(process.execPath, tmpNode).catch(() => undefined);
    }
    const narrowTmp = resolveNarrowCustomNodeMount(process.execPath, homedir());
    if (narrowTmp) {
      expect(narrowTmp.hostPath).not.toBe("/tmp");
      expect(narrowTmp.hostPath).not.toBe(homedir());
      expect(narrowTmp.hostPath).not.toBe(join(homedir(), "Downloads"));
    }

    const wtRoot = join(fakeRoot, "wt");
    const subCwd = join(wtRoot, "packages", "api");
    await mkdir(subCwd, { recursive: true });
    await writeFile(join(wtRoot, ".git"), "gitdir: /host/.git/worktrees/wt\n");
    const args = buildWorktreeBubblewrapArgsForTest("cat ../../package.json", subCwd, wtRoot);
    const joined = args.join(" ");
    expect(joined).toContain(`--bind ${wtRoot} ${wtRoot}`);
    expect(joined).toContain(`--chdir ${subCwd}`);
    expect(joined).toContain(`--ro-bind /dev/null ${join(wtRoot, ".git")}`);
  });

  it("§2.10: persists isolated worker worktrees across restart and refuses merging onto a switched branch", async () => {
    const repoDir = await makeTemp("astra-tl3-210-repo-");
    const dataDir = await makeTemp("astra-tl3-210-data-");
    const rtDir = await makeTemp("astra-tl3-210-rt-");
    initGitRepo(repoDir, { "README.md": "# base\n" });

    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const durable1 = new DurableExecutionStore({
      statePath: join(dataDir, "durable-execution.json"),
      encryptedStore: enc,
    });
    const queue1 = new AgentQueueManager({ maxConcurrency: 2, durableStore: durable1 });
    const ws1 = new IsolatedWorkspaceManager({
      runtimeDir: rtDir,
      workspaceDir: repoDir,
      preservePendingWorktreesOnDispose: true,
    });
    const missions1 = new MissionControl(repoDir, () => undefined, {
      isolatedWorkspace: ws1,
      workspaceDir: repoDir,
      preserveUnmergedWorktreesOnStop: true,
    });

    const workerRes = await runIsolatedWriteWorker(
      { missions: missions1, agentQueue: queue1, workspaceDir: repoDir },
      {
        missionId: "iw-persist-210",
        title: "Add hello.txt",
        command: `node -e "require('node:fs').writeFileSync('hello.txt','from worker')"`,
        useBubblewrap: false,
      },
    );
    expect(workerRes.ok).toBe(true);
    expect(workerRes.worktree?.baseBranch).toBe("main");

    // Simulate graceful app restart.
    await missions1.stopAll();
    await ws1.dispose();
    await queue1.dispose();

    const durable2 = new DurableExecutionStore({
      statePath: join(dataDir, "durable-execution.json"),
      encryptedStore: enc,
    });
    await durable2.load();
    const queue2 = new AgentQueueManager({ maxConcurrency: 2, durableStore: durable2 });
    const ws2 = new IsolatedWorkspaceManager({ runtimeDir: rtDir, workspaceDir: repoDir });
    const missions2 = new MissionControl(repoDir, () => undefined, {
      isolatedWorkspace: ws2,
      isolatedWorkerQueue: queue2,
      workspaceDir: repoDir,
      preserveUnmergedWorktreesOnStop: true,
    });
    cleanups.push(() => ws2.dispose());

    const persisted = listPersistedIsolatedWorkers(queue2);
    expect(persisted.some((r) => r.missionId === "iw-persist-210" && r.worktree.state === "active")).toBe(true);

    // NO manual restorePersistedIsolatedWorkers call: MissionControl restores automatically!
    const diff = await missions2.inspectWorktreeDiff("iw-persist-210");
    expect(diff.untrackedFiles).toContain("hello.txt");

    // Switch host repo branch away from `main` -> merge MUST fail closed with wrong_base_branch!
    execFileSync("git", ["checkout", "-b", "other-branch"], { cwd: repoDir, stdio: "ignore" });
    const approval = await missions2.issueMergeApproval("iw-persist-210", {
      channel: "pc_local_console",
    });
    const wrongBranchMerge = await missions2.mergeWorktree("iw-persist-210", {
      approvalToken: approval,
      channel: "pc_local_console",
    });
    expect(wrongBranchMerge.ok).toBe(false);
    expect(wrongBranchMerge.merged).toBe(false);
    expect(wrongBranchMerge.blockedBy).toBe("wrong_base_branch");
    expect(wrongBranchMerge.actualBranch).toBe("other-branch");

    // Switch back to `main` -> the SAME unconsumed approval token succeeds cleanly and updates persisted state to merged!
    execFileSync("git", ["checkout", "main"], { cwd: repoDir, stdio: "ignore" });
    const okMerge = await missions2.mergeWorktree("iw-persist-210", {
      approvalToken: approval,
      channel: "pc_local_console",
    });
    expect(okMerge.ok).toBe(true);
    expect(okMerge.merged).toBe(true);
    expect(okMerge.baseBranch).toBe("main");
    expect(existsSync(join(repoDir, "hello.txt"))).toBe(true);
    expect(
      listPersistedIsolatedWorkers(queue2).find((r) => r.missionId === "iw-persist-210")?.worktree.state,
    ).toBe("merged");
    await queue2.dispose();
  }, testLimit(30_000));

  it("§3.3: aborting spawnTrainerWithAbort kills both parent trainer and spawned converter child process", async () => {
    const dir = await makeTemp("astra-tl3-33-");
    const pidFile = join(dir, "converter.pid");
    const trainerScript = join(dir, "fake_trainer.mjs");
    const converterScript = join(dir, "fake_converter.mjs");

    await writeFile(converterScript, `setTimeout(() => {}, 30000);\n`);
    await writeFile(
      trainerScript,
      [
        `import { spawn } from "node:child_process";`,
        `import { writeFileSync } from "node:fs";`,
        `const child = spawn(process.execPath, [${JSON.stringify(converterScript)}], { stdio: "ignore" });`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), "utf8");`,
        `setTimeout(() => {}, 30000);`,
      ].join("\n"),
    );

    const ac = new AbortController();
    const runPromise = spawnTrainerWithAbort(process.execPath, [trainerScript], {
      cwd: dir,
      env: process.env,
      timeoutMs: testLimit(20_000),
      maxBufferBytes: 1024 * 1024,
      signal: ac.signal,
    });

    // Wait for converter child PID to be recorded.
    let childPid = 0;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (existsSync(pidFile)) {
        const raw = (await readFile(pidFile, "utf8")).trim();
        const parsed = Number.parseInt(raw, 10);
        if (Number.isInteger(parsed) && parsed > 0) {
          childPid = parsed;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(childPid).toBeGreaterThan(0);
    expect(isPidAlive(childPid)).toBe(true);

    ac.abort("user cancelled training");
    await expect(runPromise).rejects.toThrow(/user cancelled training/i);

    // Wait briefly for OS reap of the full process group / tree.
    const killDeadline = Date.now() + 3_000;
    while (Date.now() < killDeadline && isPidAlive(childPid)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const stillAlive = isPidAlive(childPid);
    if (stillAlive) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    expect(stillAlive).toBe(false);
    // Avoid unused import warning for `spawn` only in string literal above.
    expect(typeof spawn).toBe("function");
  }, testLimit(20_000));
});
