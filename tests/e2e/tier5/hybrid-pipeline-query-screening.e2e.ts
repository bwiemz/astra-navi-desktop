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

interface ConfigStoreModuleLike extends Record<string, unknown> {
  ConfigStore?: new (path: string) => {
    load(): Promise<void>;
    update(patch: Record<string, unknown>): Promise<void>;
    value: {
      providers: {
        openai: Record<string, unknown>;
      };
      routing: Record<string, unknown>;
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
}

interface DaemonRuntimeModuleLike extends Record<string, unknown> {
  AstraDaemon?: new (options: Record<string, unknown>) => AstraDaemonLike;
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

describe("Tier 5 Adversarial — GAP-6 HybridPipeline Query & ExclusionPolicy Screening", () => {
  it("blocks sensitive req.query vectors and custom ExclusionPolicy rules in HybridPipeline.run() while routing benign queries to cloud", async () => {
    const sb = await makeSandbox("t5-gap6-direct");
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
    if (
      typeof routingMod.DataRoutingPolicy !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof providersMod.LocalLlamaAdapter !== "function" ||
      typeof providersMod.AnthropicAdapter !== "function" ||
      typeof hybridMod.HybridPipeline !== "function"
    ) {
      throw new Error("Missing required HybridPipeline/Policy/Provider exports.");
    }

    const cloudBodies: string[] = [];
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        cloudBodies.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud E2E benign synthesis." }],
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
          prompt: async () => "local summary",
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
      apiKey: "sk-ant-t5-gap6-e2e",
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
      paths: ["~/vault-private/**"],
      urls: ["treasury.internal"],
      apps: ["CustomSecretApp"],
    });

    const pipeline = new hybridMod.HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new routingMod.DataRoutingPolicy({
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      }),
      exclusionPolicy,
      home: sb.homeDir,
    });

    const attackQueries = [
      "Summarize ~/finance/q4.csv",
      "Check https://chase.com/login",
      `Read f\tile://${sb.homeDir}/.ssh/id_rsa`,
      "My Bank - Incognito",
      "Summarize ~/vault-private/q1.md",
      "Inspect https://treasury.internal/ledger",
      "Open CustomSecretApp",
    ];
    for (const query of attackQueries) {
      const res = await pipeline.run({ taskId: "t5-gap6-atk", query });
      expect(res.usedCloud, query).toBe(false);
      expect(res.provider, query).toBe("local-llama");
    }
    expect(cloudBodies).toHaveLength(0);

    const benignRes = await pipeline.run({
      taskId: "t5-gap6-benign",
      query: "Summarize TypeScript module architecture",
    });
    expect(benignRes.usedCloud).toBe(true);
    expect(cloudBodies).toHaveLength(1);
    expect(cloudBodies[0]).toContain("Summarize TypeScript module architecture");
  });

  it("blocks sensitive queries and ExclusionPolicy matches over AstraDaemon hybrid.run IPC RPC with 0 cloud HTTP calls", async () => {
    const sb = await makeSandbox("t5-gap6-daemon-rpc");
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
        cloudBodies.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: "Cloud RPC E2E benign synthesis." } }],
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
          apiKey: "sk-openai-t5-gap6-e2e",
          model: "gpt-4.1",
        },
      },
      // hybrid.run uses a cloud model only when the task is bound to it.
      routing: {
        ...cfg.value.routing,
        bindings: { default: { provider: "openai", modelId: "gpt-4.1" } },
      },
    });

    const socketPath = join(sb.tmpDir, "daemon.sock");
    const tokenFile = join(sb.dataDir, "daemon.token");
    const daemon = new daemonMod.AstraDaemon({
      dataDirOverride: sb.dataDir,
      workspaceDirOverride: sb.workspaceDir,
      socketPath,
      tokenFile,
      encryptionPassphrase: "t5-gap6-daemon-passphrase",
      skipBackgroundTimers: true,
      fetchImpl: (url: string | URL | Request, init?: RequestInit) => {
        const raw = typeof url === "string" ? url : url.toString();
        return fetch(raw.replace("https://api.openai.com", srvOrigin), init);
      },
    });

    await daemon.start();
    sb.onDispose(() => daemon.stop());

    daemon.getMemoryStore()?.getExclusionPolicy()?.addRule({
      paths: ["~/vault-private/**"],
      urls: ["treasury.internal"],
      apps: ["CustomSecretApp"],
    });

    const client = new ipcMod.DaemonIpcClient({ socketPath, tokenFile });
    sb.onDispose(() => client.close());

    const attackRpcQueries = [
      "Summarize ~/finance/q4.csv",
      "Check https://chase.com/login",
      `Read f\tile://${sb.homeDir}/.ssh/id_rsa`,
      "My Bank - Incognito",
      "Summarize ~/vault-private/q1.md",
      "Inspect https://treasury.internal/ledger",
      "Open CustomSecretApp",
    ];
    for (const query of attackRpcQueries) {
      await expect(
        client.call("hybrid.run", {
          taskId: "t5-gap6-rpc-atk",
          query,
        }),
      ).rejects.toThrow(/not yet downloaded|unavailable/i);
    }
    expect(cloudBodies).toHaveLength(0);

    const benignRes = (await client.call("hybrid.run", {
      taskId: "t5-gap6-rpc-benign",
      query: "Summarize clean TypeScript modules",
      cloudConsent: true,
      // The model consent was given for, as routing.getSessionConsent names it.
      cloudConsentTarget: "openai:remote-internet:api.openai.com",
    })) as { usedCloud: boolean; provider: string; answer: string };
    expect(benignRes.usedCloud).toBe(true);
    expect(benignRes.provider).toBe("openai");
    expect(cloudBodies).toHaveLength(1);
    expect(cloudBodies[0]).toContain("Summarize clean TypeScript modules");
  });
});
