import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeContractTarget,
  type E2eSandbox,
} from "../harness.ts";

interface DataRoutingDecisionLike {
  readonly allowed: boolean;
  readonly mode: string;
  readonly reason: string;
  readonly matchedRuleId?: string;
}

interface DataRoutingPolicyLike {
  evaluate(input: {
    paths?: readonly string[];
    targetProvider?: string;
    targetLocality: string;
  }): DataRoutingDecisionLike;
  evaluateAsync(input: {
    paths?: readonly string[];
    targetProvider?: string;
    targetLocality: string;
  }): Promise<DataRoutingDecisionLike>;
}

interface DataRoutingModuleLike extends Record<string, unknown> {
  DataRoutingPolicy?: new (options?: Record<string, unknown>) => DataRoutingPolicyLike;
}

interface ModelRouterModuleLike extends Record<string, unknown> {
  ModelRouter?: new (options?: Record<string, unknown>) => {
    registerProvider(adapter: unknown): void;
    bindTask(input: { taskId: string; provider: string; modelId: string }): void;
    resolveForTask(
      taskId: string,
      context?: { paths?: readonly string[]; strictPinned?: boolean },
    ): {
      adapter: { id: string; locality: string };
      decision: DataRoutingDecisionLike;
      downgradedFrom?: { provider: string; reason: string };
    };
    dispatch(request: Record<string, unknown>): Promise<{ provider: string; text: string }>;
  };
}

interface ProvidersModuleLike extends Record<string, unknown> {
  OpenAiAdapter?: new (options?: Record<string, unknown>) => unknown;
  LocalLlamaAdapter?: new (bridge: Record<string, unknown>, defaultModelId?: string) => unknown;
}

interface HybridPipelineModuleLike extends Record<string, unknown> {
  HybridPipeline?: new (options: Record<string, unknown>) => {
    run(request: Record<string, unknown>): Promise<{
      usedCloud: boolean;
      excludedPaths: string[];
      answer: string;
    }>;
  };
}

interface A2aPolicyModuleLike extends Record<string, unknown> {
  A2aPolicyEngine?: new (options?: Record<string, unknown>) => {
    evaluate(request: {
      peerId: string;
      direction?: "outbound" | "inbound";
      skillId: string;
      payload: Record<string, unknown>;
      sourcePaths?: readonly string[];
    }): { allowed: boolean; reason: string };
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

describe("Tier 5 Adversarial — Symlink ~/finance Local-Only Lock", () => {
  it("enforces local-only across symlinked ~/finance -> external vault dir in DataRoutingPolicy, ModelRouter, and A2aPolicyEngine", async () => {
    const sb = await makeSandbox("t5-routing-symlink");
    const routingMod = await probeContractTarget<DataRoutingModuleLike>(
      CONTRACT_TARGETS.dataRoutingPolicy,
    );
    const routerMod = await probeContractTarget<ModelRouterModuleLike>(
      CONTRACT_TARGETS.modelRouter,
    );
    const providersMod = await probeContractTarget<ProvidersModuleLike>(
      CONTRACT_TARGETS.providersIndex,
    );
    const a2aMod = await probeContractTarget<A2aPolicyModuleLike>(
      CONTRACT_TARGETS.a2aPolicyEngine,
    );

    if (
      typeof routingMod.DataRoutingPolicy !== "function" ||
      typeof routerMod.ModelRouter !== "function" ||
      typeof providersMod.OpenAiAdapter !== "function" ||
      typeof providersMod.LocalLlamaAdapter !== "function" ||
      typeof a2aMod.A2aPolicyEngine !== "function"
    ) {
      throw new Error("Missing required routing/provider/A2A exports.");
    }

    const externalVaultFinance = join(sb.tmpDir, "mnt_vault_finance");
    const docsDir = join(sb.homeDir, "docs");
    await mkdir(externalVaultFinance, { recursive: true });
    await mkdir(docsDir, { recursive: true });

    const vaultFile = join(externalVaultFinance, "tax-2026.csv");
    await writeFile(vaultFile, "ssn,123-45-6789\n", "utf8");

    // Symlink ~/finance -> external vault dir (the exact bypass vector)
    const symlinkedFinance = join(sb.homeDir, "finance");
    await symlink(externalVaultFinance, symlinkedFinance);

    // Also create a symlinked alias inside ~/docs -> vaultFile
    const aliasInDocs = join(docsDir, "notes-alias.csv");
    await symlink(vaultFile, aliasInDocs);

    const policy = new routingMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
    });

    for (const candidatePath of [
      "~/finance/tax-2026.csv",
      join(symlinkedFinance, "tax-2026.csv"),
      vaultFile,
      aliasInDocs,
      "file:///etc/%2573hadow",
      `file://${join(sb.homeDir, "%2566inance", "tax-2026.csv")}`,
      `file:${join(symlinkedFinance, "tax-2026.csv")}`,
      "~/%66inance/tax-2026.csv",
      `${sb.homeDir}/%66inance/tax-2026.csv`,
      `file:${sb.homeDir}/%66inance/tax-2026.csv`,
      `C:${join(symlinkedFinance, "tax-2026.csv")}`,
    ]) {
      const syncDecision = policy.evaluate({
        paths: [candidatePath],
        targetProvider: "openai",
        targetLocality: "remote-internet",
      });
      expect(syncDecision.allowed, `evaluate(${candidatePath})`).toBe(false);
      expect(syncDecision.mode, `evaluate(${candidatePath})`).toBe("local-only");

      const asyncDecision = await policy.evaluateAsync({
        paths: [candidatePath],
        targetProvider: "openai",
        targetLocality: "remote-internet",
      });
      expect(asyncDecision.allowed, `evaluateAsync(${candidatePath})`).toBe(false);
      expect(asyncDecision.mode, `evaluateAsync(${candidatePath})`).toBe("local-only");
    }

    const fetchSpy = vi.fn();
    const cloud = new providersMod.OpenAiAdapter({
      apiKey: "sk-test-cloud-key",
      model: "gpt-4.1",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const local = new providersMod.LocalLlamaAdapter(
      {
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => "local-ok",
          dispose: () => undefined,
        }),
        sideQuestion: async () => "local-finance-summary",
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Qwen3.5-9B",
        getContextWindow: () => 32_768,
      },
      "qwen3.5-9b",
    );

    const router = new routerMod.ModelRouter({
      providers: [local, cloud],
      dataRoutingPolicy: policy,
    });
    router.bindTask({ taskId: "t5-fin", provider: "openai", modelId: "gpt-4.1" });

    for (const candidatePath of [
      join(symlinkedFinance, "tax-2026.csv"),
      vaultFile,
      aliasInDocs,
      `file:${join(symlinkedFinance, "tax-2026.csv")}`,
      "~/%66inance/tax-2026.csv",
      `${sb.homeDir}/%66inance/tax-2026.csv`,
      `file:${sb.homeDir}/%66inance/tax-2026.csv`,
      `C:${join(symlinkedFinance, "tax-2026.csv")}`,
    ]) {
      expect(() =>
        router.resolveForTask("t5-fin", { paths: [candidatePath], strictPinned: true }),
      ).toThrow(/Data routing policy blocked|local-only/i);

      const resolvedNonStrict = router.resolveForTask("t5-fin", {
        paths: [candidatePath],
        strictPinned: false,
      });
      expect(resolvedNonStrict.adapter.id).toBe("local-llama");
      expect(resolvedNonStrict.decision.mode).toBe("local-only");
      expect(resolvedNonStrict.downgradedFrom?.provider).toBe("openai");

      await expect(
        router.dispatch({
          taskId: "t5-fin",
          providerOverride: "openai",
          paths: [candidatePath],
          messages: [{ role: "user", content: "Summarize" }],
          dataClassification: "workspace",
        }),
      ).rejects.toThrow(/Data routing policy blocked|local-only/i);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    const a2a = new a2aMod.A2aPolicyEngine({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      dataRoutingPolicy: policy,
      peers: { alice: { trustTier: "trusted", allowedSkills: ["doc.share"] } },
      rules: [
        {
          id: "allow-doc-share",
          effect: "allow",
          trustTiers: ["trusted"],
          skills: ["doc.share"],
          allowFields: ["summary"],
        },
      ],
    });
    for (const candidatePath of [
      join(symlinkedFinance, "tax-2026.csv"),
      vaultFile,
      aliasInDocs,
      `file:${join(symlinkedFinance, "tax-2026.csv")}`,
      "~/%66inance/tax-2026.csv",
      `${sb.homeDir}/%66inance/tax-2026.csv`,
      `file:${sb.homeDir}/%66inance/tax-2026.csv`,
      `C:${join(symlinkedFinance, "tax-2026.csv")}`,
    ]) {
      const a2aDecision = a2a.evaluate({
        peerId: "alice",
        direction: "outbound",
        skillId: "doc.share",
        sourcePaths: [candidatePath],
        payload: { summary: "tax summary" },
      });
      expect(a2aDecision.allowed, `A2aPolicyEngine(${candidatePath})`).toBe(false);
    }
  });

  it("blocks symlinked home + non-existent missing/../finance/tax.pdf traversal across evaluate, evaluateAsync, ModelRouter, and HybridPipeline", async () => {
    const sb = await makeSandbox("t5-routing-linkhome");
    const routingMod = await probeContractTarget<DataRoutingModuleLike>(
      CONTRACT_TARGETS.dataRoutingPolicy,
    );
    const routerMod = await probeContractTarget<ModelRouterModuleLike>(
      CONTRACT_TARGETS.modelRouter,
    );
    const providersMod = await probeContractTarget<ProvidersModuleLike>(
      CONTRACT_TARGETS.providersIndex,
    );
    const hybridMod = await probeContractTarget<HybridPipelineModuleLike>(
      CONTRACT_TARGETS.hybridPipeline,
    );
    if (
      typeof routingMod.DataRoutingPolicy !== "function" ||
      typeof routerMod.ModelRouter !== "function" ||
      typeof providersMod.OpenAiAdapter !== "function" ||
      typeof providersMod.LocalLlamaAdapter !== "function" ||
      typeof hybridMod.HybridPipeline !== "function"
    ) {
      throw new Error("Missing required routing/hybrid exports.");
    }

    const realHome = join(sb.tmpDir, "real_home");
    const linkHome = join(sb.tmpDir, "link_home");
    const vaultFinance = join(sb.tmpDir, "vault_finance");
    await mkdir(realHome, { recursive: true });
    await mkdir(vaultFinance, { recursive: true });
    await symlink(realHome, linkHome);
    await symlink(vaultFinance, join(realHome, "finance"));
    await writeFile(join(vaultFinance, "tax.pdf"), "CONFIDENTIAL_TAX", "utf8");

    const traversalPath = `${linkHome}/missing/../finance/tax.pdf`;
    const policy = new routingMod.DataRoutingPolicy({
      home: linkHome,
      workspace: sb.workspaceDir,
    });

    const syncDecision = policy.evaluate({
      paths: [traversalPath],
      targetProvider: "openai",
      targetLocality: "remote-internet",
    });
    expect(syncDecision.allowed).toBe(false);
    expect(syncDecision.mode).toBe("local-only");

    const asyncDecision = await policy.evaluateAsync({
      paths: [traversalPath],
      targetProvider: "openai",
      targetLocality: "remote-internet",
    });
    expect(asyncDecision.allowed).toBe(false);
    expect(asyncDecision.mode).toBe("local-only");

    const fetchSpy = vi.fn();
    const cloud = new providersMod.OpenAiAdapter({
      apiKey: "sk-test-cloud-key",
      model: "gpt-4.1",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const local = new providersMod.LocalLlamaAdapter(
      {
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => "local-ok",
          dispose: () => undefined,
        }),
        sideQuestion: async () => "local-only-answer",
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Qwen3.5-9B",
        getContextWindow: () => 32_768,
      },
      "qwen3.5-9b",
    );

    const router = new routerMod.ModelRouter({
      providers: [local, cloud],
      dataRoutingPolicy: policy,
    });
    router.bindTask({ taskId: "t5-linkhome", provider: "openai", modelId: "gpt-4.1" });
    expect(() =>
      router.resolveForTask("t5-linkhome", { paths: [traversalPath], strictPinned: true }),
    ).toThrow(/Data routing policy blocked|local-only/i);

    const downgraded = router.resolveForTask("t5-linkhome", {
      paths: [traversalPath],
      strictPinned: false,
    });
    expect(downgraded.adapter.id).toBe("local-llama");
    expect(downgraded.decision.mode).toBe("local-only");

    const hybrid = new hybridMod.HybridPipeline({
      localAdapter: local,
      cloudAdapter: cloud,
      dataRoutingPolicy: policy,
      home: linkHome,
    });
    const hybridRes = await hybrid.run({
      taskId: "t5-hybrid-linkhome",
      query: "Summarize tax",
      taskPaths: [traversalPath],
      items: [
        {
          id: "tax-item",
          sourceKind: "document",
          path: traversalPath,
          text: "SSN 123-45-6789 tax return",
        },
      ],
    });
    expect(hybridRes.usedCloud).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("blocks symlinked workspace + relative ../tax.pdf and 20-hop symlink + .. chains across DataRoutingPolicy, ModelRouter, and HybridPipeline", async () => {
    const sb = await makeSandbox("t5-routing-ws-deep20");
    const routingMod = await probeContractTarget<DataRoutingModuleLike>(
      CONTRACT_TARGETS.dataRoutingPolicy,
    );
    const routerMod = await probeContractTarget<ModelRouterModuleLike>(
      CONTRACT_TARGETS.modelRouter,
    );
    const providersMod = await probeContractTarget<ProvidersModuleLike>(
      CONTRACT_TARGETS.providersIndex,
    );
    const hybridMod = await probeContractTarget<HybridPipelineModuleLike>(
      CONTRACT_TARGETS.hybridPipeline,
    );
    if (
      typeof routingMod.DataRoutingPolicy !== "function" ||
      typeof routerMod.ModelRouter !== "function" ||
      typeof providersMod.OpenAiAdapter !== "function" ||
      typeof providersMod.LocalLlamaAdapter !== "function" ||
      typeof hybridMod.HybridPipeline !== "function"
    ) {
      throw new Error("Missing required routing/hybrid exports.");
    }

    const finDir = join(sb.homeDir, "finance");
    const finSub = join(finDir, "sub");
    await mkdir(finSub, { recursive: true });
    await writeFile(join(finDir, "tax.pdf"), "TAX_SECRET_WS", "utf8");

    const wsLink = join(sb.tmpDir, "ws_link");
    await symlink(finSub, wsLink);

    // 1. Symlinked workspace -> ~/finance/sub with relative "../tax.pdf"
    const wsPolicy = new routingMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: wsLink,
    });
    expect(
      wsPolicy.evaluate({
        paths: ["../tax.pdf"],
        targetProvider: "openai",
        targetLocality: "remote-internet",
      }).allowed,
    ).toBe(false);
    expect(
      (
        await wsPolicy.evaluateAsync({
          paths: ["../tax.pdf"],
          targetProvider: "openai",
          targetLocality: "remote-internet",
        })
      ).allowed,
    ).toBe(false);

    // 2. 20-hop symlink + .. chain into ~/finance/tax.pdf
    let prev = finDir;
    for (let i = 0; i < 20; i += 1) {
      const hopDir = join(sb.tmpDir, `hop_${i}`);
      await mkdir(hopDir, { recursive: true });
      await symlink(prev, join(hopDir, "next"));
      prev = join(hopDir, "next");
    }
    const deep20Path = `${prev}/missing_deep/../tax.pdf`;

    expect(
      wsPolicy.evaluate({
        paths: [deep20Path],
        targetProvider: "openai",
        targetLocality: "remote-internet",
      }).allowed,
    ).toBe(false);
    expect(
      (
        await wsPolicy.evaluateAsync({
          paths: [deep20Path],
          targetProvider: "openai",
          targetLocality: "remote-internet",
        })
      ).allowed,
    ).toBe(false);

    const fetchSpy = vi.fn();
    const cloud = new providersMod.OpenAiAdapter({
      apiKey: "sk-test-cloud-key",
      model: "gpt-4.1",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const local = new providersMod.LocalLlamaAdapter(
      {
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => "local-ok",
          dispose: () => undefined,
        }),
        sideQuestion: async () => "local-only-answer",
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Qwen3.5-9B",
        getContextWindow: () => 32_768,
      },
      "qwen3.5-9b",
    );

    const router = new routerMod.ModelRouter({
      providers: [local, cloud],
      dataRoutingPolicy: wsPolicy,
    });
    router.bindTask({ taskId: "t5-ws-deep", provider: "openai", modelId: "gpt-4.1" });

    for (const candidate of ["../tax.pdf", deep20Path]) {
      expect(() =>
        router.resolveForTask("t5-ws-deep", { paths: [candidate], strictPinned: true }),
      ).toThrow(/Data routing policy blocked|local-only/i);

      const downgraded = router.resolveForTask("t5-ws-deep", {
        paths: [candidate],
        strictPinned: false,
      });
      expect(downgraded.adapter.id).toBe("local-llama");
      expect(downgraded.decision.mode).toBe("local-only");
    }

    const hybrid = new hybridMod.HybridPipeline({
      localAdapter: local,
      cloudAdapter: cloud,
      dataRoutingPolicy: wsPolicy,
      home: sb.homeDir,
    });
    const hybridRes = await hybrid.run({
      taskId: "t5-hybrid-ws-deep",
      query: "Summarize",
      taskPaths: ["../tax.pdf", deep20Path],
      items: [
        { id: "rel", sourceKind: "document", path: "../tax.pdf", text: "tax 1" },
        { id: "deep", sourceKind: "document", path: deep20Path, text: "tax 2" },
      ],
    });
    expect(hybridRes.usedCloud).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
