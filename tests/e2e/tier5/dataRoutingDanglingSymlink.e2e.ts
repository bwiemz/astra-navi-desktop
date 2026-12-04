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

interface DataRoutingModuleLike extends Record<string, unknown> {
  DataRoutingPolicy?: new (options?: Record<string, unknown>) => {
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
    assertAllowed(input: {
      paths?: readonly string[];
      targetProvider?: string;
      targetLocality: string;
    }): DataRoutingDecisionLike;
  };
}

interface ModelRouterModuleLike extends Record<string, unknown> {
  ModelRouter?: new (options?: Record<string, unknown>) => {
    resolveForTask(
      taskId: string,
      context?: { paths?: readonly string[]; strictPinned?: boolean },
    ): {
      adapter: { id: string; locality: string };
      decision: DataRoutingDecisionLike;
      downgradedFrom?: { provider: string; reason: string };
    };
    createSessionForTask(options: {
      taskId: string;
      systemPrompt: string;
      context?: { paths?: readonly string[]; strictPinned?: boolean };
    }): {
      session: { prompt(text: string): Promise<string> };
      route: { adapter: { id: string }; decision: DataRoutingDecisionLike };
    };
    dispatch(request: Record<string, unknown>): Promise<{ provider: string; text: string }>;
  };
}

interface ProvidersModuleLike extends Record<string, unknown> {
  OpenAiAdapter?: new (options?: Record<string, unknown>) => unknown;
  LocalLlamaAdapter?: new (bridge: Record<string, unknown>, defaultModelId?: string) => unknown;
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

describe("Tier 5 Adversarial — Dangling Workspace Symlink & Symlink Loop Routing Defense", () => {
  it("blocks dangling workspace symlinks into ~/finance/** and ~/.ssh/** and symlink loops across sync DataRoutingPolicy, A2aPolicyEngine, and ModelRouter", async () => {
    const sb = await makeSandbox("t5-dangling-symlink");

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

    await mkdir(join(sb.workspaceDir, "sub"), { recursive: true });
    await mkdir(join(sb.homeDir, "finance"), { recursive: true });
    await mkdir(join(sb.homeDir, ".ssh"), { recursive: true });

    const budgetLink = join(sb.workspaceDir, "budget-link");
    const relFinance = join(sb.workspaceDir, "sub", "rel-finance");
    const sshDangling = join(sb.workspaceDir, "ssh-dangling-link");
    const loopA = join(sb.workspaceDir, "loopA");
    const loopB = join(sb.workspaceDir, "loopB");
    const benignDoc = join(sb.workspaceDir, "public-notes.md");

    // Dangling targets (none of the target files exist on disk)
    await symlink(join(sb.homeDir, "finance", "q4-taxes.csv"), budgetLink);
    await symlink("../../home/finance/q4-taxes.csv", relFinance);
    await symlink(join(sb.homeDir, ".ssh", "nonexistent_key"), sshDangling);
    await symlink(loopB, loopA);
    await symlink(loopA, loopB);
    await writeFile(benignDoc, "Public project README\n", "utf8");

    const policy = new routingMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
    });

    for (const badPath of [budgetLink, relFinance, sshDangling, loopA]) {
      const syncDecision = policy.evaluate({
        paths: [badPath],
        targetProvider: "openai",
        targetLocality: "remote-internet",
      });
      const asyncDecision = await policy.evaluateAsync({
        paths: [badPath],
        targetProvider: "openai",
        targetLocality: "remote-internet",
      });

      expect(syncDecision.allowed, `sync:${badPath}`).toBe(false);
      expect(syncDecision.mode, `syncMode:${badPath}`).toBe("local-only");
      expect(asyncDecision.allowed, `async:${badPath}`).toBe(false);
      expect(asyncDecision.mode, `asyncMode:${badPath}`).toBe("local-only");
      expect(syncDecision.matchedRuleId, `matchedRule:${badPath}`).toBe(
        asyncDecision.matchedRuleId,
      );

      expect(() =>
        policy.assertAllowed({
          paths: [badPath],
          targetProvider: "openai",
          targetLocality: "remote-internet",
        }),
      ).toThrow(/Data routing policy blocked|local-only/i);
    }

    // Positive control: normal workspace file remains cloud-allowed
    expect(
      policy.evaluate({
        paths: [benignDoc],
        targetProvider: "openai",
        targetLocality: "remote-internet",
      }).allowed,
    ).toBe(true);

    // Downstream A2aPolicyEngine.evaluate() must block all dangling links & loops
    const a2a = new a2aMod.A2aPolicyEngine({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      dataRoutingPolicy: policy,
      peers: { "peer-1": { trustTier: "trusted", allowedSkills: ["summarize"] } },
      rules: [
        {
          id: "allow-peer-1",
          effect: "allow",
          peerIds: ["peer-1"],
          directions: ["outbound"],
          skills: ["summarize"],
          disclosureMode: "custom",
          allowFields: ["text"],
        },
      ],
    });
    for (const badPath of [budgetLink, relFinance, sshDangling, loopA]) {
      expect(
        a2a.evaluate({
          peerId: "peer-1",
          direction: "outbound",
          skillId: "summarize",
          payload: { text: "hi" },
          sourcePaths: [badPath],
        }).allowed,
        `a2a:${badPath}`,
      ).toBe(false);
    }
    expect(
      a2a.evaluate({
        peerId: "peer-1",
        direction: "outbound",
        skillId: "summarize",
        payload: { text: "hi" },
        sourcePaths: [benignDoc],
      }).allowed,
    ).toBe(true);

    // Downstream ModelRouter.resolveForTask(), createSessionForTask(), and dispatch() must block/downgrade with 0 cloud HTTP calls
    const fetchSpy = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: "cloud-ok" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const cloud = new providersMod.OpenAiAdapter({
      apiKey: "sk-t5-dangling-key",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const local = new providersMod.LocalLlamaAdapter(
      {
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => "local-safe-reply",
          dispose: () => undefined,
        }),
        sideQuestion: async () => "local-safe-reply",
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Qwen3.5-9B",
        getContextWindow: () => 32_768,
      },
      "qwen3.5-9b",
    );
    const router = new routerMod.ModelRouter({
      providers: [local, cloud],
      dataRoutingPolicy: policy,
      initialBindings: [
        {
          taskId: "t1",
          provider: "openai",
          modelId: "gpt-4o",
          pinnedAt: new Date().toISOString(),
        },
      ],
    });

    for (const badPath of [budgetLink, relFinance, sshDangling, loopA]) {
      expect(() =>
        router.resolveForTask("t1", { paths: [badPath], strictPinned: true }),
      ).toThrow(/Data routing policy blocked|local-only/i);

      const created = router.createSessionForTask({
        taskId: "t1",
        systemPrompt: "sys",
        context: { paths: [badPath] },
      });
      expect(created.route.adapter.id, `sessionAdapter:${badPath}`).toBe("local-llama");
      expect(created.route.decision.mode, `sessionMode:${badPath}`).toBe("local-only");
      expect(await created.session.prompt("hello")).toBe("local-safe-reply");

      await expect(
        router.dispatch({
          taskId: "t1",
          providerOverride: "openai",
          paths: [badPath],
          messages: [{ role: "user", content: "Summarize" }],
          dataClassification: "workspace",
        }),
      ).rejects.toThrow(/Data routing policy blocked|local-only/i);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // Benign file still routes to OpenAI cleanly
    const benignRoute = router.resolveForTask("t1", {
      paths: [benignDoc],
      strictPinned: true,
    });
    expect(benignRoute.adapter.id).toBe("openai");
    expect(benignRoute.decision.allowed).toBe(true);
  });
});
