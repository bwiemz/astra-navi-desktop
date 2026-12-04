import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DataRoutingPolicy } from "../src/core/dataRoutingPolicy.ts";
import { HybridPipeline } from "../src/core/hybridPipeline.ts";
import { OfflineCoordinator } from "../src/core/offlineCoordinator.ts";
import { AnthropicAdapter, LocalLlamaAdapter } from "../src/core/providers/index.ts";

describe("HybridPipeline local-index + scrub -> cloud reasoner", () => {
  it("excludes ~/finance/** items, scrubs secrets/paths/emails, and sends only sanitized brief to cloud", async () => {
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local answer",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });

    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-test-hybrid-1234",
      fetchImpl: async (_url, init) => {
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud synthesized architecture recommendation." }],
            usage: { input_tokens: 50, output_tokens: 20 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const pipeline = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/project" }),
      offlineCoordinator: new OfflineCoordinator({ initialOnline: true }),
      home: "/home/alice",
      userName: "alice",
      readLocalScreen: async () => ({
        app: "code",
        title: "notes.md",
        text: "API_KEY=sk-secret-token-1234567890abcd in /home/alice/project/README.md contact alice@example.com",
      }),
    });

    const result = await pipeline.run({
      taskId: "arch-review",
      query: "How should alice structure the module?",
      useScreen: true,
      items: [
        {
          id: "fin-1",
          sourceKind: "document",
          path: "/home/alice/finance/bank.csv",
          text: "Checking balance $99,999.00",
        },
        {
          id: "doc-1",
          sourceKind: "document",
          path: "/home/alice/project/design.md",
          text: "Module uses clean adapter boundary for alice at /home/alice/project/design.md",
        },
      ],
    });

    expect(result.usedCloud).toBe(true);
    expect(result.excludedPaths).toContain("/home/alice/finance/bank.csv");
    expect(result.answer).toBe("Cloud synthesized architecture recommendation.");
    expect(cloudPayloads).toHaveLength(1);
    const sent = cloudPayloads[0] ?? "";
    expect(sent).not.toContain("Checking balance");
    expect(sent).not.toContain("sk-secret-token-1234567890abcd");
    expect(sent).not.toContain("alice@example.com");
    expect(sent).not.toContain("/home/alice/project/design.md");
    expect(sent).toContain("[FILE_1]");
  });

  it("stays strictly local when taskPaths includes ~/finance/** or offline reduced mode is active", async () => {
    let cloudCalls = 0;
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local only answer",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only finance report",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-test-hybrid-9999",
      fetchImpl: async () => {
        cloudCalls += 1;
        return new Response("{}", { status: 200 });
      },
    });

    const offline = new OfflineCoordinator({ initialOnline: true });
    const pipeline = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/work" }),
      offlineCoordinator: offline,
      home: "/home/alice",
    });

    const resFinance = await pipeline.run({
      taskId: "tax",
      query: "Summarize my taxes",
      taskPaths: ["~/finance/taxes.csv"],
    });
    expect(resFinance.usedCloud).toBe(false);
    expect(resFinance.answer).toBe("local-only finance report");
    expect(cloudCalls).toBe(0);

    offline.setOnline(false);
    const resOffline = await pipeline.run({
      taskId: "general",
      query: "Summarize design.md",
      taskPaths: ["/home/alice/work/design.md"],
    });
    expect(resOffline.usedCloud).toBe(false);
    expect(cloudCalls).toBe(0);
  });

  it("resolves Vault relativePath against approved vault roots, filters before slicing, handles all-excluded local fallback, and scrubs AWS/PEM secrets", async () => {
    const cloudPayloads: string[] = [];
    const localPrompts: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async (_instructions, text) => {
        localPrompts.push(text);
        return "local fallback answer";
      },
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-test-hybrid-vault",
      fetchImpl: async (_url, init) => {
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud answer." }],
            usage: { input_tokens: 15, output_tokens: 8 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const mockVault = {
      status: () => ({ files: 2, chunks: 2, roots: ["/home/alice"] }),
      search: async () => [
        {
          chunkId: "c1",
          relativePath: "finance/tax.csv",
          heading: null,
          startLine: 1,
          endLine: 3,
          score: 10,
          snippet: "CONFIDENTIAL TAX DATA 999999",
          framedText: "",
          outsideText: true as const,
        },
        {
          chunkId: "c2",
          relativePath: "project/guide.md",
          heading: null,
          startLine: 1,
          endLine: 3,
          score: 5,
          snippet:
            "Guide text with AWS=AKIAIOSFODNN7EXAMPLE and -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQE\n-----END PRIVATE KEY-----",
          framedText: "",
          outsideText: true as const,
        },
      ],
    };

    const pipeline = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/project" }),
      offlineCoordinator: new OfflineCoordinator({ initialOnline: true }),
      vaultRag: mockVault as never,
      home: "/home/alice",
    });

    // maxItemsForBrief: 1 must NOT let the higher-scoring finance/tax.csv starve project/guide.md!
    const res = await pipeline.run({
      taskId: "vault-filter-before-slice",
      query: "tax guide",
      useVault: true,
      maxItemsForBrief: 1,
    });

    expect(res.usedCloud).toBe(true);
    expect(res.excludedPaths).toContain(resolve("/home/alice", "finance/tax.csv"));
    expect(res.scrubbedItemsCount).toBe(1);
    expect(cloudPayloads).toHaveLength(1);
    const sent = cloudPayloads[0] ?? "";
    expect(sent).not.toContain("CONFIDENTIAL TAX DATA");
    expect(sent).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(sent).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQE");
    expect(sent).not.toContain("BEGIN PRIVATE KEY");
    expect(sent).toContain("[hidden]");
    expect(sent).toContain("[hidden-private-key]");

    // If ALL items are excluded as local-only (safeForCloud.length === 0), fall back to local with 0 cloud calls.
    cloudPayloads.length = 0;
    const onlyFinanceVault = {
      status: () => ({ files: 1, chunks: 1, roots: ["/home/alice"] }),
      search: async () => [
        {
          chunkId: "c-fin",
          relativePath: "finance/tax.csv",
          heading: null,
          startLine: 1,
          endLine: 2,
          score: 10,
          snippet: "Only finance data",
          framedText: "",
          outsideText: true as const,
        },
      ],
    };
    const allLocalPipeline = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/project" }),
      offlineCoordinator: new OfflineCoordinator({ initialOnline: true }),
      vaultRag: onlyFinanceVault as never,
      home: "/home/alice",
    });
    const allExcluded = await allLocalPipeline.run({
      taskId: "only-finance",
      query: "tax",
      useVault: true,
    });
    expect(allExcluded.usedCloud).toBe(false);
    expect(allExcluded.excludedPaths).toContain(resolve("/home/alice", "finance/tax.csv"));
    expect(cloudPayloads).toHaveLength(0);
    expect(localPrompts.length).toBeGreaterThan(0);
  });

  it("supports dynamic getCloudAdapter, setCloudAdapter, and setVaultRag updates", async () => {
    const cloudPayloads: string[] = [];
    const adapterRef: { current?: AnthropicAdapter } = {};

    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local dynamic fallback",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local dynamic fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });

    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-dynamic-test-1234",
      fetchImpl: async (_url, init) => {
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Dynamic cloud response" }],
            usage: { input_tokens: 10, output_tokens: 10 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const pipeline = new HybridPipeline({
      localAdapter,
      getCloudAdapter: () => adapterRef.current,
      dataRoutingPolicy: new DataRoutingPolicy({ home: "/home/alice", workspace: "/home/alice/project" }),
      offlineCoordinator: new OfflineCoordinator({ initialOnline: true }),
      home: "/home/alice",
    });

    // Initially no cloud adapter -> local fallback
    const localRes = await pipeline.run({
      taskId: "dyn-1",
      query: "design summary",
      items: [{ id: "d1", sourceKind: "document", path: "/home/alice/project/a.md", text: "Adapter notes" }],
    });
    expect(localRes.usedCloud).toBe(false);
    expect(cloudPayloads).toHaveLength(0);

    // Enable dynamic cloud adapter and attach VaultRagIndex dynamically
    adapterRef.current = cloudAdapter;
    pipeline.setCloudAdapter(cloudAdapter);
    pipeline.setVaultRag(
      {
        status: () => ({ files: 1, chunks: 1, roots: ["/home/alice/project"] }),
        search: async () => [
          {
            chunkId: "v1",
            relativePath: "project/notes.md",
            heading: null,
            startLine: 1,
            endLine: 2,
            score: 8,
            snippet: "Dynamic vault snippet for alice@example.com",
            framedText: "",
            outsideText: true as const,
          },
        ],
      } as never,
      ["/home/alice/project"],
    );

    const cloudRes = await pipeline.run({
      taskId: "dyn-2",
      query: "vault notes",
      useVault: true,
    });
    expect(cloudRes.usedCloud).toBe(true);
    expect(cloudPayloads).toHaveLength(1);
    expect(cloudPayloads[0]).not.toContain("alice@example.com");
  });
});
