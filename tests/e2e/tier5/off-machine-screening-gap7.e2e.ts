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

interface HybridPipelineModuleLike extends Record<string, unknown> {
  HybridPipeline?: new (options: Record<string, unknown>) => {
    run(request: Record<string, unknown>): Promise<{
      usedCloud: boolean;
      provider: string;
      excludedPaths: string[];
      answer: string;
    }>;
  };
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
  getBrain(): {
    getSafetyServices(): unknown;
    announce(text: string, options?: { outsideText?: boolean }): void;
    whenIdle(): Promise<void>;
  } | null;
  getEngine(): {
    getModelRouter(): {
      dispatch(req: Record<string, unknown>): Promise<{ provider: string; text: string }>;
      createSessionForTask(opts: Record<string, unknown>): {
        session: { prompt(text: string): Promise<string> };
      };
      setCascadeConfig(cfg: Record<string, unknown>, target?: Record<string, unknown>): void;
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

describe("Tier 5 Adversarial — GAP-7A..7D Off-Machine Screening & Policy Wiring", () => {
  it("GAP-7A..7C: blocks percent-encoded item/screen apps, QuarantinedReader/dispatch leaks, and CascadeAwareSession escalations while routing benign inputs to cloud", async () => {
    const sb = await makeSandbox("t5-gap7abc-direct");
    const routingMod = await probeContractTarget<DataRoutingModuleLike>(
      CONTRACT_TARGETS.dataRoutingPolicy,
    );
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    const providersMod = await probeContractTarget<ProvidersModuleLike>(
      CONTRACT_TARGETS.providersIndex,
    );
    const hybridMod = await probeContractTarget<HybridPipelineModuleLike>(
      CONTRACT_TARGETS.hybridPipeline,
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
      typeof hybridMod.HybridPipeline !== "function" ||
      typeof routerMod.ModelRouter !== "function" ||
      typeof qrMod.QuarantinedReader !== "function"
    ) {
      throw new Error("Missing required GAP-7 E2E module exports.");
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
              summary: "Benign quarantined summary",
              keyPoints: [],
              containsSuspiciousInstructions: false,
            })
          : "Cloud E2E benign synthesis.";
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

    const localAdapter = new providersMod.LocalLlamaAdapter(
      {
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => "local-draft",
          decide: async () => ({ claimed: { value: 0 } }),
          dispose: () => undefined,
        }),
        sideQuestion: async () => "local-e2e-fallback",
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Local 9B",
        getContextWindow: () => 16_384,
      },
      "local-9b",
    );
    const cloudAdapter = new providersMod.AnthropicAdapter({
      apiKey: "sk-ant-t5-gap7-e2e",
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
      paths: ["~/CustomVault/**"],
      urls: ["secret-corp.internal"],
      apps: ["CustomSecretApp"],
    });
    const dataRoutingPolicy = new routingMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
    });

    // 1. GAP-7A: HybridPipeline percent-decoded item/useScreen/taskApps
    const pipeline = new hybridMod.HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy,
      exclusionPolicy,
      readLocalScreen: async () => ({ text: "Password vault Kee%50assXC" }),
      home: sb.homeDir,
    });
    for (const req of [
      { taskId: "7a-1", query: "Summarize", items: [{ id: "i1", sourceKind: "document", text: "Stored in Kee%50assXC" }] },
      { taskId: "7a-2", query: "Summarize", items: [{ id: "i2", sourceKind: "document", text: "Stored in Custom%53ecretApp" }] },
      { taskId: "7a-3", query: "Summarize", items: [{ id: "i3", sourceKind: "document", apps: ["Custom%53ecretApp"], text: "safe" }] },
      { taskId: "7a-4", query: "Summarize", taskApps: ["Kee%50assXC"] },
      { taskId: "7a-5", query: "Summarize", useScreen: true },
    ]) {
      const res = await pipeline.run(req);
      expect(res.usedCloud, req.taskId).toBe(false);
    }

    // 2. GAP-7B & 7C: ModelRouter.dispatch, QuarantinedReader, and CascadeAwareSession
    const router = new routerMod.ModelRouter({
      providers: [localAdapter, cloudAdapter],
      dataRoutingPolicy,
      exclusionPolicy,
      home: sb.homeDir,
      initialBindings: [
        { taskId: "cloud", provider: "anthropic", modelId: "claude-sonnet-4-6", pinnedAt: new Date().toISOString() },
        { taskId: "local", provider: "local-llama", modelId: "local-9b", pinnedAt: new Date().toISOString() },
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
    const qr = new qrMod.QuarantinedReader({
      client: router,
      dataRoutingPolicy,
      exclusionPolicy,
      home: sb.homeDir,
    });

    for (const [source, content] of [
      ["email", "See ~/finance/q4.csv and https://chase.com/login"],
      ["web", "My Bank - Incognito"],
      ["mcp", "Key ~/.ssh/id_rsa with KeePassXC and CustomSecretApp"],
      ["notice", "Visit secret-corp.internal/admin"],
    ] as const) {
      const blocked = await qr.extract({
        source,
        sourceRef: "ref",
        content,
        schema: qrMod.DefaultUntrustedSummarySchema,
        extractionGoal: "Summarize",
        providerOverride: "anthropic",
      });
      expect(blocked.ok, `${source}:${content}`).toBe(false);
    }

    for (const prompt of [
      "Summarize My Bank - Incognito step by step",
      "Summarize KeePassXC step by step",
      "Summarize LastPass step by step",
      "Check chase.com step by step",
      "Open CustomSecretApp step by step",
      "Inspect secret-corp.internal/admin step by step",
      "Read ~/CustomVault/ledger.md step by step",
    ]) {
      const { session } = router.createSessionForTask({ taskId: "local", systemPrompt: "sys" });
      expect(await session.prompt(prompt), prompt).toBe("local-draft");
    }
    expect(cloudBodies).toHaveLength(0);

    // Benign controls route to cloud cleanly
    const benignHp = await pipeline.run({ taskId: "7a-ok", query: "Summarize TypeScript architecture" });
    expect(benignHp.usedCloud).toBe(true);
    const benignQr = await qr.extract({
      source: "email",
      sourceRef: "msg-ok",
      content: "Project meeting at 10am tomorrow.",
      schema: qrMod.DefaultUntrustedSummarySchema,
      extractionGoal: "Summarize",
      providerOverride: "anthropic",
    });
    expect(benignQr.ok).toBe(true);
    const { session: benignCas } = router.createSessionForTask({ taskId: "local", systemPrompt: "sys" });
    expect(await benignCas.prompt("Summarize TypeScript architecture step by step")).toBe(
      "Cloud E2E benign synthesis.",
    );
    expect(cloudBodies).toHaveLength(3);
  });

  it("GAP-7B & GAP-7D: AstraDaemon wires ExclusionPolicy into ModelRouter and blocks off-machine leaks across chat.send RPC, dispatch, and sideQuestion with 0 cloud HTTP calls", async () => {
    const sb = await makeSandbox("t5-gap7-daemon-rpc");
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
    if (
      typeof cfgMod.ConfigStore !== "function" ||
      typeof ipcMod.DaemonIpcClient !== "function" ||
      typeof daemonMod.AstraDaemon !== "function"
    ) {
      throw new Error("Missing required ConfigStore/DaemonIpcClient/AstraDaemon exports.");
    }

    const cloudBodies: string[] = [];
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        cloudBodies.push(body);
        if (body.includes('"stream":false')) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [{ message: { content: '{"claimed":0.0}' } }],
              usage: { prompt_tokens: 5, completion_tokens: 3 },
            }),
          );
          return;
        }
        if (body.includes('"stream":true')) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          res.end(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "[[neutral]] Cloud chat ok." } }] })}\n\ndata: [DONE]\n\n`,
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "Cloud non-stream ok." } }],
            usage: { prompt_tokens: 15, completion_tokens: 7 },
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

    const cfg = new cfgMod.ConfigStore(join(sb.dataDir, "config.json"));
    await cfg.load();
    await cfg.update({
      providers: {
        ...cfg.value.providers,
        openai: {
          ...cfg.value.providers.openai,
          enabled: true,
          apiKey: "sk-openai-t5-gap7-e2e",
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
      encryptionPassphrase: "t5-gap7-daemon-passphrase",
      skipBackgroundTimers: true,
      fetchImpl: (url: string | URL | Request, init?: RequestInit) => {
        const raw = typeof url === "string" ? url : url.toString();
        return fetch(raw.replace("https://api.openai.com", srvOrigin), init);
      },
    });

    await daemon.start();
    sb.onDispose(() => daemon.stop());
    const localPrompts = standInForLocalModel(daemon);

    daemon.getMemoryStore()?.getExclusionPolicy()?.addRule({
      paths: ["~/CustomVault/**"],
      urls: ["secret-corp.internal"],
      apps: ["CustomSecretApp"],
    });

    // Verify daemon.getEngine().getModelRouter().dispatch enforces live ExclusionPolicy rules added via memoryStore
    const router = daemon.getEngine()?.getModelRouter();
    if (!router) throw new Error("Expected daemon ModelRouter.");
    await expect(
      router.dispatch({
        taskId: "default",
        providerOverride: "openai",
        messages: [{ role: "user", content: "Open CustomSecretApp and secret-corp.internal/admin" }],
        dataClassification: "workspace",
      }),
    ).rejects.toThrow(/Data routing policy blocked|Excluded/i);

    const client = new ipcMod.DaemonIpcClient({ socketPath, tokenFile });
    sb.onDispose(() => client.close());

    // A turn naming a private window, a banking site, a password manager, or an excluded app
    // or address is kept on this computer: the local model answers it, nothing is sent.
    for (const text of [
      "Summarize My Bank - Incognito",
      "Check chase.com",
      "Open Kee%50assXC",
      "Open CustomSecretApp",
      "Inspect secret-corp.internal/admin",
    ]) {
      const kept = (await client.call("chat.send", {
        taskId: "t5-gap7-chat",
        text,
        cloudConsent: true,
      })) as { ok: boolean };
      expect(kept.ok).toBe(true);
      expect(localPrompts.some((prompt) => prompt.includes(text))).toBe(true);
    }
    expect(cloudBodies).toHaveLength(0);

    // Benign chat.send succeeds to cloud
    const benignChat = (await client.call("chat.send", {
      taskId: "t5-gap7-chat-ok",
      text: "Summarize TypeScript module boundaries",
      cloudConsent: true,
    })) as { ok: boolean; reply: string };
    expect(benignChat.ok).toBe(true);
    expect(cloudBodies.length).toBeGreaterThanOrEqual(1);
  });
});
