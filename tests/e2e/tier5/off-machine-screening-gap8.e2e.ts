import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeContractTarget,
  probeTargetModule,
  type E2eSandbox,
} from "../harness.ts";

interface DataRoutingModuleLike extends Record<string, unknown> {
  DataRoutingPolicy?: new (options?: Record<string, unknown>) => unknown;
}

interface ExclusionPolicyLike {
  addRule(rule: Record<string, unknown>): unknown;
}

interface ExclusionPolicyModuleLike extends Record<string, unknown> {
  ExclusionPolicy?: new (options?: Record<string, unknown>) => ExclusionPolicyLike;
}

interface ProvidersModuleLike extends Record<string, unknown> {
  LocalLlamaAdapter?: new (bridge: Record<string, unknown>, defaultModelId?: string) => unknown;
  AnthropicAdapter?: new (options: Record<string, unknown>) => unknown;
}

interface ModelRouterModuleLike extends Record<string, unknown> {
  ModelRouter?: new (options?: Record<string, unknown>) => {
    dispatch(req: Record<string, unknown>): Promise<{ provider: string; text: string }>;
    createSessionForTask(opts: Record<string, unknown>): {
      session: { prompt(text: string): Promise<string> };
    };
  };
}

interface QuarantinedReaderModuleLike extends Record<string, unknown> {
  QuarantinedReader?: new (options: Record<string, unknown>) => {
    summarizeUntrusted(req: Record<string, unknown>): Promise<{
      ok: boolean;
      summary: string;
      provenance: { provider?: string };
    }>;
    extract(req: Record<string, unknown>): Promise<{
      ok: boolean;
      data: unknown;
      provenance: { provider?: string };
    }>;
  };
  DefaultUntrustedSummarySchema?: unknown;
}

interface ConfigStoreModuleLike extends Record<string, unknown> {
  ConfigStore?: new (path: string) => {
    load(): Promise<void>;
    update(patch: Record<string, unknown>): Promise<void>;
    value: {
      providers: {
        openai: Record<string, unknown>;
      };
    };
  };
}

interface DaemonIpcModuleLike extends Record<string, unknown> {
  DaemonIpcClient?: new (options: { socketPath?: string; tokenFile?: string }) => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
    close(): Promise<void>;
  };
}

interface AstraDaemonLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  getMemoryStore(): {
    getExclusionPolicy(): ExclusionPolicyLike | null;
  } | null;
  getEngine(): {
    getModelRouter(): {
      dispatch(req: Record<string, unknown>): Promise<{ provider: string; text: string }>;
    } | null;
    sideQuestion(instructions: string, text: string): Promise<string | null>;
  } | null;
}

interface DaemonRuntimeModuleLike extends Record<string, unknown> {
  AstraDaemon?: new (options: Record<string, unknown>) => AstraDaemonLike;
}

/**
 * A turn whose text names something private is kept on the local model by the router. The
 * e2e daemon has no model, so a stand-in answers for it and records what it was asked:
 * loading llama.cpp here would use the graphics card and start a model download.
 */
function standInForLocalModel(daemon: AstraDaemonLike): string[] {
  const prompts: string[] = [];
  const engine = daemon.getEngine() as unknown as {
    nativeLocalSession: (systemPrompt: string) => Promise<unknown>;
    isDownloaded: () => Promise<boolean>;
  } | null;
  if (!engine) throw new Error("Expected daemon engine.");
  engine.isDownloaded = () => Promise.resolve(true);
  engine.nativeLocalSession = (systemPrompt: string) => {
    let history: unknown[] = [{ type: "system", text: systemPrompt }];
    return Promise.resolve({
      getChatHistory: () => [...history],
      setChatHistory: (items: unknown[]) => {
        history = [...items];
      },
      prompt: (text: string, options?: { onTextChunk?: (delta: string) => void }) => {
        prompts.push(text);
        const reply = "[[neutral]] Local reply.";
        options?.onTextChunk?.(reply);
        history.push({ type: "user", text }, { type: "model", response: [reply] });
        return Promise.resolve(reply);
      },
      decide: () => Promise.resolve({ claimed: { value: 0 } }),
      dispose: () => undefined,
    });
  };
  return prompts;
}

interface EngineModuleLike extends Record<string, unknown> {
  LocalEngine?: new (options: Record<string, unknown>) => {
    sideQuestion(instructions: string, text: string): Promise<string | null>;
  };
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

describe("Tier 5 Adversarial — GAP-8A..8C Off-Machine Screening, Omitted Locality & Local-Only Dispatch", () => {
  it("GAP-8A..8C: blocks @/%40+encoded domains, fail-closes omitted QuarantinedReader locality & local-only, and downgrades task-routed local-only dispatch", async () => {
    const sb = await makeSandbox("t5-gap8-direct");
    const routingMod = await probeContractTarget<DataRoutingModuleLike>(
      CONTRACT_TARGETS.dataRoutingPolicy,
    );
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    const providersMod = await probeContractTarget<ProvidersModuleLike>(
      CONTRACT_TARGETS.providersIndex,
    );
    const routerMod = await probeContractTarget<ModelRouterModuleLike>(
      CONTRACT_TARGETS.modelRouter,
    );
    const qrMod = await probeTargetModule<QuarantinedReaderModuleLike>(
      "src/core/quarantinedReader.ts",
      "QuarantinedReader",
      ["QuarantinedReader", "DefaultUntrustedSummarySchema"],
    );
    if (
      typeof routingMod.DataRoutingPolicy !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof providersMod.LocalLlamaAdapter !== "function" ||
      typeof providersMod.AnthropicAdapter !== "function" ||
      typeof routerMod.ModelRouter !== "function" ||
      typeof qrMod.QuarantinedReader !== "function"
    ) {
      throw new Error("Missing required GAP-8 E2E module exports.");
    }

    const cloudBodies: string[] = [];
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        cloudBodies.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        const replyText = body.includes('"max_tokens":900')
          ? JSON.stringify({
              summary: "Cloud benign summary",
              keyPoints: [],
              containsSuspiciousInstructions: false,
            })
          : "Cloud GAP-8 benign synthesis.";
        res.end(
          JSON.stringify({
            content: [{ type: "text", text: replyText }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    sb.onDispose(
      () =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    );
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("Expected numeric loopback port.");
    const srvOrigin = `http://127.0.0.1:${addr.port}`;

    let localCalls = 0;
    const localAdapter = new providersMod.LocalLlamaAdapter(
      {
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => {
            localCalls += 1;
            return "local-draft";
          },
          decide: async () => ({ claimed: { value: 0 } }),
          dispose: () => undefined,
        }),
        sideQuestion: async () => {
          localCalls += 1;
          return JSON.stringify({
            summary: "Local downgraded summary",
            keyPoints: [],
            containsSuspiciousInstructions: false,
          });
        },
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Local 9B",
        getContextWindow: () => 16_384,
      },
      "local-9b",
    );
    const cloudAdapter = new providersMod.AnthropicAdapter({
      apiKey: "sk-ant-t5-gap8-e2e",
      fetchImpl: (url: string | URL | Request, init?: RequestInit) => {
        const raw = typeof url === "string" ? url : url.toString();
        return fetch(raw.replace("https://api.anthropic.com", srvOrigin), init);
      },
    });

    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
    });
    exclusionPolicy.addRule({
      urls: ["secret-corp.internal"],
    });
    const dataRoutingPolicy = new routingMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
    });

    const router = new routerMod.ModelRouter({
      providers: [localAdapter, cloudAdapter],
      dataRoutingPolicy,
      exclusionPolicy,
      home: sb.homeDir,
      initialBindings: [
        {
          taskId: "quarantined_extract",
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          pinnedAt: new Date().toISOString(),
        },
        {
          taskId: "local",
          provider: "local-llama",
          modelId: "local-9b",
          pinnedAt: new Date().toISOString(),
        },
      ],
      escalationTarget: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
      cascadeConfig: {
        enabled: true,
        confidenceThreshold: 0.72,
        escalateOnMultiStep: true,
        escalateOnHighImpact: true,
        escalateOnClaimFlag: true,
      },
    });

    const gap8aVectors = [
      "Email alice@example.com about ch%61se.com/login",
      "Contact alice@example.com re secret-corp%2einternal/admin",
      "User%40host check ch%61se.com/account",
    ];

    // GAP-8A: ModelRouter.dispatch + CascadeAwareSession block @/%40 + encoded domains
    for (const vec of gap8aVectors) {
      await expect(
        router.dispatch({
          taskId: "quarantined_extract",
          providerOverride: "anthropic",
          messages: [{ role: "user", content: vec }],
          dataClassification: "workspace",
        }),
      ).rejects.toThrow(/Data routing policy blocked|Excluded/i);

      const { session } = router.createSessionForTask({ taskId: "local", systemPrompt: "sys" });
      expect(await session.prompt(`${vec} step by step`), vec).toBe("local-draft");
    }

    // GAP-8C: task-routed dispatch + router-backed QuarantinedReader downgrade local-only to local-llama
    const callsBeforeDowngrade = localCalls;
    const downgradedDispatch = await router.dispatch({
      taskId: "quarantined_extract",
      messages: [{ role: "user", content: "Local-only workspace summary" }],
      dataClassification: "local-only",
    });
    expect(downgradedDispatch.provider).toBe("local-llama");
    expect(localCalls).toBe(callsBeforeDowngrade + 1);

    const qrRouter = new qrMod.QuarantinedReader({
      client: router,
      dataRoutingPolicy,
      exclusionPolicy,
      home: sb.homeDir,
    });
    const downgradedQr = await qrRouter.summarizeUntrusted({
      source: "file",
      content: "Private local notes",
      classification: "local-only",
    });
    expect(downgradedQr.ok).toBe(true);
    expect(downgradedQr.provenance.provider).toBe("local-llama");

    // GAP-8B: direct ProviderAdapter with omitted .locality fails closed on excluded & local-only, and scrubs PII
    const directCaptured: string[] = [];
    const directReader = new qrMod.QuarantinedReader({
      home: sb.homeDir,
      client: {
        complete: async (req: { messages: readonly { content: string }[] }) => {
          directCaptured.push(req.messages[0]?.content ?? "");
          return {
            text: JSON.stringify({
              summary: "Direct ok",
              keyPoints: [],
              containsSuspiciousInstructions: false,
            }),
            provider: "openai",
            modelId: "gpt-4.1",
            locality: "remote-internet",
          };
        },
      },
    });
    const blockedDirectChase = await directReader.summarizeUntrusted({
      source: "email",
      content: "Login at https://chase.com/login with ~/.ssh/id_rsa",
    });
    expect(blockedDirectChase.ok).toBe(false);
    const blockedDirectAt = await directReader.summarizeUntrusted({
      source: "email",
      content: "Email alice@example.com about ch%61se.com/login",
    });
    expect(blockedDirectAt.ok).toBe(false);
    const blockedDirectLocalOnly = await directReader.summarizeUntrusted({
      source: "file",
      content: "Private local draft",
      classification: "local-only",
    });
    expect(blockedDirectLocalOnly.ok).toBe(false);
    expect(directCaptured).toHaveLength(0);

    // Benign @ + domain control routes cleanly and scrubs email
    const benignDirect = await directReader.summarizeUntrusted({
      source: "email",
      content: "Email alice@example.com about example.com/docs",
    });
    expect(benignDirect.ok).toBe(true);
    expect(directCaptured).toHaveLength(1);
    expect(directCaptured[0]).not.toContain("alice@example.com");

    expect(cloudBodies).toHaveLength(0);

    const benignCloud = await router.dispatch({
      taskId: "quarantined_extract",
      providerOverride: "anthropic",
      messages: [{ role: "user", content: "Email alice@example.com about example.com/docs" }],
      dataClassification: "workspace",
    });
    expect(benignCloud.provider).toBe("anthropic");
    expect(cloudBodies).toHaveLength(1);
    expect(cloudBodies[0]).not.toContain("alice@example.com");
  });

  it("GAP-8A: AstraDaemon chat.send RPC and sideQuestion block @/%40 + percent-encoded excluded domains while allowing benign email+domain", async () => {
    const sb = await makeSandbox("t5-gap8-daemon-rpc");
    const cfgMod = await probeTargetModule<ConfigStoreModuleLike>(
      "src/core/config.ts",
      "ConfigStore",
      ["ConfigStore"],
    );
    const ipcMod = await probeContractTarget<DaemonIpcModuleLike>(
      CONTRACT_TARGETS.daemonIpcServer,
    );
    const daemonMod = await probeContractTarget<DaemonRuntimeModuleLike>(
      CONTRACT_TARGETS.daemonRuntime,
    );
    const engineMod = await probeTargetModule<EngineModuleLike>(
      "src/core/engine.ts",
      "LocalEngine",
      ["LocalEngine"],
    );
    if (
      typeof cfgMod.ConfigStore !== "function" ||
      typeof ipcMod.DaemonIpcClient !== "function" ||
      typeof daemonMod.AstraDaemon !== "function" ||
      typeof engineMod.LocalEngine !== "function"
    ) {
      throw new Error("Missing required ConfigStore/DaemonIpcClient/AstraDaemon/LocalEngine exports.");
    }

    const cloudBodies: string[] = [];
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        cloudBodies.push(body);
        if (body.includes('"response_format"') || body.includes("claimed")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }));
          return;
        }
        if (body.includes('"stream":true')) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          res.end(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "[[neutral]] Cloud ok." } }] })}\n\ndata: [DONE]\n\n`,
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "Cloud sideQuestion ok." } }] }));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    sb.onDispose(
      () =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    );
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("Expected numeric loopback port.");
    const srvOrigin = `http://127.0.0.1:${addr.port}`;

    const cfg = new cfgMod.ConfigStore(join(sb.dataDir, "config.json"));
    await cfg.load();
    await cfg.update({
      providers: {
        ...cfg.value.providers,
        openai: {
          ...cfg.value.providers.openai,
          enabled: true,
          apiKey: "sk-openai-t5-gap8-e2e",
          model: "gpt-4.1",
        },
      },
      routing: {
        bindings: {
          default: { provider: "openai", modelId: "gpt-4.1" },
        },
      },
    });

    const socketPath = join(sb.tmpDir, "daemon.sock");
    const tokenFile = join(sb.dataDir, "daemon.token");
    const daemon = new daemonMod.AstraDaemon({
      dataDirOverride: sb.dataDir,
      workspaceDirOverride: sb.workspaceDir,
      socketPath,
      tokenFile,
      encryptionPassphrase: "t5-gap8-daemon-passphrase",
      skipBackgroundTimers: true,
      fetchImpl: (url: string | URL | Request, init?: RequestInit) => {
        const raw = typeof url === "string" ? url : url.toString();
        return fetch(raw.replace("https://api.openai.com", srvOrigin), init);
      },
    });

    await daemon.start();
    sb.onDispose(() => daemon.stop());
    const localPrompts = standInForLocalModel(daemon);

    const exclusionPolicy = daemon.getMemoryStore()?.getExclusionPolicy();
    exclusionPolicy?.addRule({
      urls: ["secret-corp.internal"],
    });

    const router = daemon.getEngine()?.getModelRouter();
    if (!router) throw new Error("Expected daemon ModelRouter.");

    const remoteEngine = new engineMod.LocalEngine({
      modelsDir: join(sb.dataDir, "models"),
      choice: "small",
      contextSize: 4096,
      idleUnloadMs: 0,
      inference: {
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: "https://remote-gap8.example.com/v1",
        model: "gpt-4.1",
        apiKey: "sk-remote-gap8-e2e",
      },
      exclusionPolicy,
      home: sb.homeDir,
      fetchImpl: (url: string | URL | Request, init?: RequestInit) => {
        const raw = typeof url === "string" ? url : url.toString();
        return fetch(raw.replace("https://remote-gap8.example.com/v1", `${srvOrigin}/v1`), init);
      },
      onStatus: () => undefined,
      onDownloadUpdate: () => undefined,
    });

    const client = new ipcMod.DaemonIpcClient({ socketPath, tokenFile });
    sb.onDispose(() => client.close());

    for (const vec of [
      "Email alice@example.com about ch%61se.com/login",
      "Contact alice@example.com re secret-corp%2einternal/admin",
      "User%40host check ch%61se.com/account",
    ]) {
      await expect(
        router.dispatch({
          taskId: "default",
          providerOverride: "openai",
          messages: [{ role: "user", content: vec }],
          dataClassification: "workspace",
        }),
      ).rejects.toThrow(/Data routing policy blocked|Excluded/i);

      // Kept on this computer: the local model answers it, nothing is sent.
      const kept = (await client.call("chat.send", {
        taskId: "t5-gap8-chat",
        text: vec,
        cloudConsent: true,
      })) as { ok: boolean };
      expect(kept.ok).toBe(true);
      expect(localPrompts.some((prompt) => prompt.includes(vec))).toBe(true);

      await expect(remoteEngine.sideQuestion("Summarize", vec)).rejects.toThrow(
        /Data routing policy blocked|Excluded/i,
      );
    }
    expect(cloudBodies).toHaveLength(0);

    const benignChat = (await client.call("chat.send", {
      taskId: "t5-gap8-chat-ok",
      text: "Email alice@example.com about example.com/docs",
      cloudConsent: true,
    })) as { ok: boolean; reply: string };
    expect(benignChat.ok).toBe(true);
    const benignSide = await remoteEngine.sideQuestion(
      "Summarize",
      "Email alice@example.com about example.com/docs",
    );
    expect(benignSide).toBe("Cloud sideQuestion ok.");
    expect(cloudBodies.length).toBeGreaterThanOrEqual(2);
    expect(cloudBodies.join("\n")).not.toContain("alice@example.com");
  });
});
