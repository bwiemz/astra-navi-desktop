import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  openTestMemory,
  openTestStore,
  probeContractTarget,
  probeTargetModule,
  type E2eSandbox,
} from "../harness.ts";

interface DataRoutingModuleLike extends Record<string, unknown> {
  DataRoutingPolicy?: new (options?: Record<string, unknown>) => unknown;
}

interface ProvidersModuleLike extends Record<string, unknown> {
  LocalLlamaAdapter?: new (bridge: Record<string, unknown>, defaultModelId?: string) => unknown;
  AnthropicAdapter?: new (options: Record<string, unknown>) => unknown;
}

interface RecallModuleLike extends Record<string, unknown> {
  Recall?: new (
    memory: unknown,
    embedder: unknown,
    store: unknown,
    options?: Record<string, unknown>,
  ) => unknown;
}

interface HybridPipelineModuleLike extends Record<string, unknown> {
  HybridPipeline?: new (options: Record<string, unknown>) => {
    run(request: Record<string, unknown>): Promise<{
      usedCloud: boolean;
      excludedPaths: string[];
      scrubbedItemsCount: number;
      scrubbedBrief: string;
      answer: string;
    }>;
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

describe("Tier 5 Adversarial — HybridPipeline.run({ useRecall: true }) Local-Only Memory Lock", () => {
  it("excludes local-only recalled memories referencing ~/finance/** (via sourceExcerpt, tags, file:/~/, b:~/, @/+, or text) from cloudAdapter", async () => {
    const sb = await makeSandbox("t5-hp-recall-lock");
    const routingMod = await probeContractTarget<DataRoutingModuleLike>(
      CONTRACT_TARGETS.dataRoutingPolicy,
    );
    const providersMod = await probeContractTarget<ProvidersModuleLike>(
      CONTRACT_TARGETS.providersIndex,
    );
    const recallMod = await probeTargetModule<RecallModuleLike>(
      "src/core/recall.ts",
      "Recall",
      ["Recall"],
    );
    const hybridMod = await probeContractTarget<HybridPipelineModuleLike>(
      CONTRACT_TARGETS.hybridPipeline,
    );
    if (
      typeof routingMod.DataRoutingPolicy !== "function" ||
      typeof providersMod.LocalLlamaAdapter !== "function" ||
      typeof providersMod.AnthropicAdapter !== "function" ||
      typeof recallMod.Recall !== "function" ||
      typeof hybridMod.HybridPipeline !== "function"
    ) {
      throw new Error("Missing required HybridPipeline/Recall/Provider exports.");
    }

    const finDir = join(sb.homeDir, "finance");
    const pubDir = join(sb.homeDir, "public");
    await mkdir(finDir, { recursive: true });
    await mkdir(pubDir, { recursive: true });

    const store = await openTestStore(sb);
    const memory = await openTestMemory(sb, store);

    await memory.save({
      kind: "fact",
      text: "RECALL_FIN_EXCERPT tax refund is $42000",
      provenanceClass: "owner_direct",
      sourceExcerpt: join(finDir, "tax.pdf"),
    });
    await memory.save({
      kind: "fact",
      text: "RECALL_FIN_URI_TAG payroll bonus $18000",
      provenanceClass: "owner_direct",
      tags: ["file:/~/finance/ledger.csv"],
    });
    await memory.save({
      kind: "fact",
      text: "RECALL_FIN_DRIVE_TILDE tax withholding $9500",
      provenanceClass: "owner_direct",
      sourceExcerpt: "b:~/finance/payroll.xlsx",
    });
    await memory.save({
      kind: "fact",
      text: "RECALL_FIN_CHAINED_AT tax audit $3100",
      provenanceClass: "owner_direct",
      sourceExcerpt: `${join(pubDir, "a.txt")}@${join(finDir, "w2.pdf")}`,
    });
    await memory.save({
      kind: "fact",
      text: `RECALL_FIN_IN_TEXT secret tax note in ${join(finDir, "secret-text.pdf")}`,
      provenanceClass: "owner_direct",
    });
    await memory.save({
      kind: "fact",
      text: "RECALL_PUBLIC_OK architecture uses clean TypeScript modules",
      provenanceClass: "owner_direct",
      sourceExcerpt: join(pubDir, "design.md"),
    });

    const recall = new recallMod.Recall(memory, null, store);
    const cloudPayloads: string[] = [];

    const localAdapter = new providersMod.LocalLlamaAdapter(
      {
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => "local summary",
          dispose: () => undefined,
        }),
        sideQuestion: async () => "local-only tax summary",
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Local 9B",
        getContextWindow: () => 16_384,
      },
      "local-9b",
    );
    const cloudAdapter = new providersMod.AnthropicAdapter({
      apiKey: "sk-ant-t5-hp-recall-test",
      fetchImpl: async (_url: string, init?: { body?: unknown }) => {
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud public synthesis." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const policy = new routingMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      includeDefaults: true,
    });

    const pipeline = new hybridMod.HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: policy,
      recall,
      home: sb.homeDir,
    });

    // 1. Mixed query: ONLY the public recalled memory may reach cloudAdapter
    const mixedRes = await pipeline.run({
      taskId: "t5-hp-mixed",
      query: "tax refund payroll audit secret architecture",
      useRecall: true,
      maxItemsForBrief: 10,
    });
    expect(mixedRes.usedCloud).toBe(true);
    expect(mixedRes.excludedPaths.length).toBeGreaterThanOrEqual(4);
    expect(cloudPayloads).toHaveLength(1);
    const sentMixed = cloudPayloads[0] ?? "";
    expect(sentMixed).toContain("RECALL_PUBLIC_OK");
    expect(sentMixed).not.toContain("RECALL_FIN_EXCERPT");
    expect(sentMixed).not.toContain("RECALL_FIN_URI_TAG");
    expect(sentMixed).not.toContain("RECALL_FIN_DRIVE_TILDE");
    expect(sentMixed).not.toContain("RECALL_FIN_CHAINED_AT");
    expect(sentMixed).not.toContain("RECALL_FIN_IN_TEXT");
    expect(sentMixed).not.toContain("$42000");

    // 2. Finance-only query: ALL recalled hits are local-only -> falls back to localAdapter with 0 cloud calls
    cloudPayloads.length = 0;
    const finOnlyRes = await pipeline.run({
      taskId: "t5-hp-fin-only",
      query: "tax refund withholding audit",
      useRecall: true,
      maxItemsForBrief: 10,
    });
    expect(finOnlyRes.usedCloud).toBe(false);
    expect(cloudPayloads).toHaveLength(0);
    expect(finOnlyRes.excludedPaths.length).toBeGreaterThanOrEqual(1);
  });
});
