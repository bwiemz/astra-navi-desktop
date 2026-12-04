import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DataRoutingPolicy } from "../src/core/dataRoutingPolicy.ts";
import { ConfigStore } from "../src/core/config.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { HybridPipeline, type HybridContextItem } from "../src/core/hybridPipeline.ts";
import { isUntrustedOrLocalOnlyMemory, MemoryStore, type Memory } from "../src/core/memory.ts";
import { OfflineCoordinator } from "../src/core/offlineCoordinator.ts";
import { offMachineConsentKey } from "../src/core/openaiBackend.ts";
import { AnthropicAdapter, LocalLlamaAdapter } from "../src/core/providers/index.ts";
import { Recall } from "../src/core/recall.ts";
import { HerStore } from "../src/core/store.ts";
import { VaultRagIndex } from "../src/core/vaultRag.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astranavi-hybrid-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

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

  it("blocks cloud dispatch in HybridPipeline.run({ useRecall: true }) and filters tag-only connector/local-only memories in MemoryStore & Recall", async () => {
    const dir = await makeTempDir();
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();

    // 1. Tag-only connector:*, screen_timeline, and local-only memories are filtered by isUntrustedOrLocalOnlyMemory, MemoryStore, and Recall
    const connTagMem = await memory.save({
      kind: "fact",
      text: "CONNECTOR_TAG_ONLY_SECRET module boundary",
      provenanceClass: "imported",
      tags: ["connector:email"],
    });
    const timelineTagMem = await memory.save({
      kind: "fact",
      text: "TIMELINE_TAG_ONLY_SECRET module boundary",
      provenanceClass: "imported",
      tags: ["screen_timeline"],
    });
    const localOnlyTagMem = await memory.save({
      kind: "fact",
      text: "LOCAL_ONLY_TAG_SECRET module boundary",
      provenanceClass: "agent_inferred",
      tags: ["local-only"],
    });
    const fullConnectorMem = await memory.save({
      kind: "fact",
      text: "FULL_CONNECTOR_EMAIL_SECRET module boundary",
      provenanceClass: "imported",
      trust: "untrusted",
      tainted: true,
      classification: "local-only",
      connectorKind: "email",
      connectorUri: join(dir, "exports", "secret.eml"),
      tags: ["connector", "email"],
    });
    const safeMem = await memory.save({
      kind: "fact",
      text: "SAFE_PUBLIC_FACT module boundary",
      provenanceClass: "owner_direct",
      tags: ["architecture"],
    });

    expect(isUntrustedOrLocalOnlyMemory(connTagMem.memory)).toBe(true);
    expect(isUntrustedOrLocalOnlyMemory(timelineTagMem.memory)).toBe(true);
    expect(isUntrustedOrLocalOnlyMemory(localOnlyTagMem.memory)).toBe(true);
    expect(isUntrustedOrLocalOnlyMemory(fullConnectorMem.memory)).toBe(true);
    expect(isUntrustedOrLocalOnlyMemory(safeMem.memory)).toBe(false);

    const activeIds = memory.all().map((m) => m.id);
    expect(activeIds).toEqual([safeMem.memory.id]);
    expect(memory.all(undefined, { includeUntrusted: true }).map((m) => m.id)).not.toContain(
      localOnlyTagMem.memory.id,
    );
    const dreamingTagMem = await memory.save({
      kind: "fact",
      text: "DREAMING_TAG_SECRET module boundary",
      provenanceClass: "agent_inferred",
      tags: ["dreaming"],
    });

    const offlineEmbedder = {
      async embed(): Promise<Float32Array[]> {
        throw new Error("offline");
      },
    };
    const recall = new Recall(memory, offlineEmbedder, store);
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local recall answer",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local recall fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-recall-test-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const realPipeline = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall,
      home: dir,
    });

    const realRecallRes = await realPipeline.run({
      taskId: "real-recall-connector-block",
      query: "module boundary",
      useRecall: true,
    });
    // Saved memories never go to an off-machine model, not even the one policy allows
    // (SAFE_PUBLIC_FACT used to be sent): the run is answered by the local model.
    expect(realRecallRes.usedCloud).toBe(false);
    expect(realRecallRes.answer).toBe("local recall fallback");
    expect(realRecallRes.excludedPaths).toContain(`memory:${dreamingTagMem.memory.id}`);
    expect(realRecallRes.excludedPaths).toContain(`memory:${safeMem.memory.id}`);
    expect(cloudPayloads).toHaveLength(0);

    // 2. Defense-in-depth: even if a Recall stub returns connector/local-only memories directly,
    // HybridPipeline propagates classification/connectorKind/tainted/trust/tags/connectorUri into policy evaluation
    // and blocks cloud dispatch while keeping non-connector outside_tainted cloud-redacted allowed.
    cloudPayloads.length = 0;
    const nowIso = "2026-12-03T00:00:00.000Z";
    const mkStubMem = (partial: Partial<Memory> & { id: string; text: string }): Memory => ({
      kind: "fact",
      points: [],
      tags: [],
      createdAt: nowIso,
      updatedAt: nowIso,
      hits: 0,
      ...partial,
    });

    const stubRecall = {
      relevant: async () => [
        {
          memory: mkStubMem({
            id: "stub-conn-full",
            text: "STUB_CONN_FULL_SECRET",
            provenanceClass: "imported",
            trust: "untrusted",
            tainted: true,
            classification: "local-only",
            connectorKind: "email",
            connectorUri: join(dir, "mail", "msg.eml"),
            tags: ["connector", "email"],
          }),
          score: 0.99,
        },
        {
          memory: mkStubMem({
            id: "stub-conn-tag",
            text: "STUB_CONN_TAG_SECRET",
            provenanceClass: "imported",
            tags: ["connector:chat"],
          }),
          score: 0.95,
        },
        {
          memory: mkStubMem({
            id: "stub-local-only",
            text: "STUB_LOCAL_ONLY_SECRET",
            classification: "local-only",
            tags: ["notes"],
          }),
          score: 0.92,
        },
      ],
    };

    const stubPipeline = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      offlineCoordinator: new OfflineCoordinator({ initialOnline: true }),
      recall: stubRecall as unknown as Recall,
      home: dir,
    });

    const stubBlocked = await stubPipeline.run({
      taskId: "stub-recall-all-blocked",
      query: "STUB_CONN_FULL_SECRET STUB_CONN_TAG_SECRET STUB_LOCAL_ONLY_SECRET",
      useRecall: true,
    });
    expect(stubBlocked.usedCloud).toBe(false);
    expect(cloudPayloads).toHaveLength(0);
    expect(stubBlocked.excludedPaths).toContain(join(dir, "mail", "msg.eml"));
    expect(stubBlocked.excludedPaths).toContain("memory:stub-conn-tag");
    expect(stubBlocked.excludedPaths).toContain("memory:stub-local-only");

    // A non-connector outside_tainted memory used to go to the cloud after scrubbing; now no
    // saved memory does, and policy still names what it kept local.
    const mixedStubRecall = {
      relevant: async () => [
        {
          memory: mkStubMem({
            id: "stub-outside-web",
            text: "STUB_WEB_TAINTED_OK sk-secret-token-1234567890abcd",
            provenanceClass: "outside_tainted",
            tags: ["web"],
          }),
          score: 0.9,
        },
        {
          memory: mkStubMem({
            id: "stub-conn-uri",
            text: "STUB_CONN_URI_PAYLOAD sensitive balance $50000",
            connectorUri: "~/finance/statement.pdf",
          }),
          score: 0.85,
        },
      ],
    };
    const mixedStubPipeline = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      offlineCoordinator: new OfflineCoordinator({ initialOnline: true }),
      recall: mixedStubRecall as unknown as Recall,
      home: dir,
    });
    const mixedRes = await mixedStubPipeline.run({
      taskId: "stub-recall-mixed",
      query: "web tainted summary",
      useRecall: true,
    });
    expect(mixedRes.usedCloud).toBe(false);
    expect(mixedRes.excludedPaths).toContain("~/finance/statement.pdf");
    expect(mixedRes.excludedPaths).toContain("memory:stub-outside-web");
    expect(cloudPayloads).toHaveLength(0);

    store.close();
  });

  it("forwards multi-app tags, URLs, and window titles to DataRoutingPolicy while allowing benign screens and memories", async () => {
    const dir = await makeTempDir();
    const offlineEmbedder = {
      async embed(): Promise<Float32Array[]> {
        throw new Error("offline");
      },
    };
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-forward-test-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud safe answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    // 1. Multi-app tags: ["app:Chrome", "app:1Password"] must block cloud dispatch
    const db1 = new HerStore(join(dir, "multi-app.db"));
    const mem1 = new MemoryStore(join(dir, "multi-app.json"), db1);
    await mem1.load();
    await mem1.save({
      kind: "fact",
      text: "MULTI_APP_VAULT_SECRET master password entry",
      provenanceClass: "owner_direct",
      tags: ["app:Chrome", "app:1Password"],
    });
    const p1 = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(mem1, offlineEmbedder, db1),
      home: dir,
    });
    const r1 = await p1.run({
      taskId: "multi-app-block",
      query: "master password",
      useRecall: true,
    });
    expect(r1.usedCloud).toBe(false);
    expect(cloudCalls).toBe(0);
    db1.close();

    // 2. Banking URL in tags + sourceExcerpt must block cloud dispatch via default-banking-sites
    const db2 = new HerStore(join(dir, "bank-url.db"));
    const mem2 = new MemoryStore(join(dir, "bank-url.json"), db2);
    await mem2.load();
    await mem2.save({
      kind: "fact",
      text: "BANK_ACCOUNT_BALANCE checking $50000",
      provenanceClass: "owner_direct",
      tags: ["url:https://chase.com/accounts"],
      sourceExcerpt: "https://chase.com/accounts",
    });
    const p2 = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(mem2, offlineEmbedder, db2),
      home: dir,
    });
    const r2 = await p2.run({
      taskId: "bank-url-block",
      query: "checking",
      useRecall: true,
    });
    expect(r2.usedCloud).toBe(false);
    expect(r2.excludedPaths).toContain("https://chase.com/accounts");
    expect(cloudCalls).toBe(0);
    db2.close();

    // 3. Incognito screen in useScreen: true must block cloud dispatch via default-private-windows
    const p3 = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      readLocalScreen: async () => ({
        app: "Google Chrome",
        title: "My Account - Incognito",
        text: "INCOGNITO_SCREEN_SECRET_777",
      }),
      home: dir,
    });
    const r3 = await p3.run({
      taskId: "incognito-screen-block",
      query: "summarize",
      useScreen: true,
    });
    expect(r3.usedCloud).toBe(false);
    expect(cloudCalls).toBe(0);

    // 3b. Banking URL in useScreen: true must also block cloud dispatch
    const p3b = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      readLocalScreen: async () => ({
        app: "Google Chrome",
        title: "Account Summary",
        url: "https://chase.com/accounts",
        text: "Checking $50000",
      }),
      home: dir,
    });
    const r3b = await p3b.run({
      taskId: "bank-screen-block",
      query: "summarize",
      useScreen: true,
    });
    expect(r3b.usedCloud).toBe(false);
    expect(cloudCalls).toBe(0);

    // 4. Negative control: benign normal screen & benign memory are allowed cleanly
    const db4 = new HerStore(join(dir, "benign.db"));
    const mem4 = new MemoryStore(join(dir, "benign.json"), db4);
    await mem4.load();
    await mem4.save({
      kind: "fact",
      text: "BENIGN_ARCHITECTURE_NOTE clean module layering",
      provenanceClass: "owner_direct",
      tags: ["app:VS Code", "title:notes.md", "url:https://docs.astranavi.local/guide"],
      sourceExcerpt: "https://docs.astranavi.local/guide",
    });
    const p4 = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(mem4, offlineEmbedder, db4),
      readLocalScreen: async () => ({
        app: "VS Code",
        title: "notes.md",
        text: "Clean adapter boundary for TypeScript modules",
      }),
      home: dir,
    });
    // A benign screen goes to the cloud; a benign saved memory does not (it used to), so a
    // run that recalled one is answered locally.
    const r4Screen = await p4.run({
      taskId: "benign-screen",
      query: "module layering",
      useScreen: true,
    });
    expect(r4Screen.usedCloud).toBe(true);
    expect(cloudCalls).toBe(1);
    expect(r4Screen.scrubbedBrief).toContain("Clean adapter boundary");
    const r4 = await p4.run({
      taskId: "benign-screen-and-memory",
      query: "module layering",
      useScreen: true,
      useRecall: true,
    });
    expect(r4.usedCloud).toBe(false);
    expect(cloudCalls).toBe(1);
    expect(cloudPayloads.some((p) => p.includes("BENIGN_ARCHITECTURE_NOTE"))).toBe(false);
    db4.close();
  });

  it("blocks {text}-only useScreen private-window, sensitive-path, and bare banking captures while preserving benign filenames and TODO comments", async () => {
    const dir = await makeTempDir();
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only screen fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-screen-text-only-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud screen answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const mkPipe = (text: string) =>
      new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        readLocalScreen: async () => ({ text }),
        home: dir,
      });

    const rIncognito = await mkPipe("My Account - Incognito\nPrivate session secret note").run({
      taskId: "screen-text-incognito",
      query: "summarize",
      useScreen: true,
    });
    expect(rIncognito.usedCloud).toBe(false);
    expect(rIncognito.excludedPaths).toEqual(["screen-front"]);

    const rInPrivate = await mkPipe("InPrivate\nConfidential secret draft").run({
      taskId: "screen-text-inprivate",
      query: "summarize",
      useScreen: true,
    });
    expect(rInPrivate.usedCloud).toBe(false);
    expect(rInPrivate.excludedPaths).toEqual(["screen-front"]);

    const rSensitivePath = await mkPipe("Inspecting ~/.ssh/id_rsa and ~/finance/taxes.csv").run({
      taskId: "screen-text-sensitive-path",
      query: "summarize",
      useScreen: true,
    });
    expect(rSensitivePath.usedCloud).toBe(false);
    expect(rSensitivePath.excludedPaths.length).toBe(1);

    const rBareBank = await mkPipe("Sign in to chase.com/accounts balance $50000").run({
      taskId: "screen-text-bare-bank",
      query: "summarize",
      useScreen: true,
    });
    expect(rBareBank.usedCloud).toBe(false);
    expect(rBareBank.excludedPaths).toContain("chase.com/accounts");
    expect(cloudCalls).toBe(0);

    // Benign negative control preserves filenames, benign local domain, and // TODO: comment verbatim
    const rBenign = await mkPipe(
      "Review README.md and package.json via docs.astranavi.local\n// TODO: refactor",
    ).run({
      taskId: "screen-text-benign",
      query: "summarize",
      useScreen: true,
    });
    expect(rBenign.usedCloud).toBe(true);
    expect(cloudCalls).toBe(1);
    expect(rBenign.scrubbedBrief).toContain("README.md");
    expect(rBenign.scrubbedBrief).toContain("package.json");
    expect(rBenign.scrubbedBrief).toContain("docs.astranavi.local");
    expect(rBenign.scrubbedBrief).toContain("// TODO: refactor");
    expect(cloudPayloads[0]).toContain("// TODO: refactor");
  });

  it("blocks bare banking domains and private-window strings across useRecall text, points, and uri tags while allowing benign memories", async () => {
    const dir = await makeTempDir();
    const offlineEmbedder = {
      async embed(): Promise<Float32Array[]> {
        throw new Error("offline");
      },
    };
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only recall fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-recall-bare-domain-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud recall answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const runMemoryCase = async (
      name: string,
      query: string,
      input: Parameters<MemoryStore["save"]>[0],
    ) => {
      const db = new HerStore(join(dir, `${name}.db`));
      const mem = new MemoryStore(join(dir, `${name}.json`), db);
      await mem.load();
      await mem.save(input);
      const pipe = new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        recall: new Recall(mem, offlineEmbedder, db),
        home: dir,
      });
      const res = await pipe.run({ taskId: name, query, useRecall: true });
      db.close();
      return res;
    };

    const rMemText = await runMemoryCase("mem-text-bare-bank", "balance", {
      kind: "fact",
      text: "BANK_TEXT_BARE balance at chase.com/accounts",
      provenanceClass: "owner_direct",
    });
    expect(rMemText.usedCloud).toBe(false);
    expect(rMemText.excludedPaths).toContain("chase.com/accounts");

    const rMemPoints = await runMemoryCase("mem-points-bare-bank", "checking", {
      kind: "fact",
      text: "Checking account reminder",
      points: ["Sign in at chase.com/accounts for statements"],
      provenanceClass: "owner_direct",
    });
    expect(rMemPoints.usedCloud).toBe(false);
    expect(rMemPoints.excludedPaths).toContain("chase.com/accounts");

    const rUriBare = await runMemoryCase("mem-uri-bare-bank", "balance", {
      kind: "fact",
      text: "URI_BARE_BANK balance",
      provenanceClass: "owner_direct",
      tags: ["uri:chase.com/accounts"],
    });
    expect(rUriBare.usedCloud).toBe(false);
    expect(rUriBare.excludedPaths).toContain("chase.com/accounts");

    const rUriEncoded = await runMemoryCase("mem-uri-encoded-bank", "balance", {
      kind: "fact",
      text: "URI_ENC_BANK balance",
      provenanceClass: "owner_direct",
      tags: ["uri:chase.com%2faccounts"],
    });
    expect(rUriEncoded.usedCloud).toBe(false);
    expect(rUriEncoded.excludedPaths).toContain("chase.com/accounts");

    const rPointsPrivate = await runMemoryCase("mem-points-private-window", "session", {
      kind: "fact",
      text: "Browser session notes",
      points: ["My Account - Incognito"],
      provenanceClass: "owner_direct",
    });
    expect(rPointsPrivate.usedCloud).toBe(false);
    expect(cloudCalls).toBe(0);

    // Benign negative control
    const rBenign = await runMemoryCase("mem-benign", "SAFE_PUBLIC_FACT", {
      kind: "fact",
      text: "SAFE_PUBLIC_FACT README.md notes.md index.ts package.json docs.astranavi.local",
      provenanceClass: "owner_direct",
    });
    // No rule kept it local (only its id is listed, not a path or URL), but a saved memory
    // never goes to an off-machine model (it used to): the local model answered.
    expect(rBenign.usedCloud).toBe(false);
    expect(rBenign.excludedPaths.every((p) => p.startsWith("memory:"))).toBe(true);
    expect(cloudCalls).toBe(0);
    expect(cloudPayloads).toEqual([]);
  });

  it("blocks Vault chunks with bare banking domains, private-window strings, or sensitive paths while preserving benign TODO comments and filenames", async () => {
    const dir = await makeTempDir();
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only vault fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-vault-content-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud vault answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const mkVaultPipe = (snippet: string, heading: string | null = null) =>
      new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        vaultRag: {
          status: () => ({ files: 1, chunks: 1, roots: [dir] }),
          search: async () => [
            {
              chunkId: "chunk-1",
              relativePath: "project/notes.md",
              heading,
              startLine: 1,
              endLine: 3,
              score: 10,
              snippet,
              framedText: "",
              outsideText: true as const,
            },
          ],
        } as never,
        home: dir,
      });

    const rBank = await mkVaultPipe("Check balance at chase.com/accounts").run({
      taskId: "vault-bare-bank",
      query: "balance",
      useVault: true,
    });
    expect(rBank.usedCloud).toBe(false);
    expect(rBank.excludedPaths).toContain(resolve(dir, "project/notes.md"));

    const rPrivate = await mkVaultPipe("Opened My Account - Incognito tab").run({
      taskId: "vault-private-window",
      query: "tab",
      useVault: true,
    });
    expect(rPrivate.usedCloud).toBe(false);
    expect(rPrivate.excludedPaths).toContain(resolve(dir, "project/notes.md"));

    const rSensPath = await mkVaultPipe("Backup located at ~/finance/taxes.csv").run({
      taskId: "vault-sensitive-path",
      query: "backup",
      useVault: true,
    });
    expect(rSensPath.usedCloud).toBe(false);
    expect(rSensPath.excludedPaths).toContain(resolve(dir, "project/notes.md"));
    expect(cloudCalls).toBe(0);

    // Benign negative control preserves // TODO: comment and benign filenames/domains
    const rBenign = await mkVaultPipe(
      "// TODO: clean up imports\nSee README.md, index.ts, package.json, and docs.astranavi.local",
      "Architecture Notes",
    ).run({
      taskId: "vault-benign",
      query: "imports",
      useVault: true,
    });
    expect(rBenign.usedCloud).toBe(true);
    expect(cloudCalls).toBe(1);
    expect(rBenign.scrubbedBrief).toContain("// TODO: clean up imports");
    expect(rBenign.scrubbedBrief).toContain("README.md");
    expect(rBenign.scrubbedBrief).toContain("index.ts");
    expect(rBenign.scrubbedBrief).toContain("package.json");
    expect(rBenign.scrubbedBrief).toContain("docs.astranavi.local");
    expect(cloudPayloads[0]).toContain("// TODO: clean up imports");
  });

  it("blocks non-prefixed private-window mem.tags, protocol-relative/backslash banking domains, and Windows env-var sensitive paths while allowing benign negative controls", async () => {
    const dir = await makeTempDir();
    const offlineEmbedder = {
      async embed(): Promise<Float32Array[]> {
        throw new Error("offline");
      },
    };
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only i5 fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-i5-hardening-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud safe answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    // 1. Non-prefixed private-window mem.tags in useRecall
    for (const privTag of ["My Account - Incognito", "InPrivate", "Private Browsing"]) {
      const db = new HerStore(join(dir, `tag-${privTag.replace(/\W+/g, "_")}.db`));
      const mem = new MemoryStore(join(dir, `tag-${privTag.replace(/\W+/g, "_")}.json`), db);
      await mem.load();
      await mem.save({
        kind: "fact",
        text: "Session note token 1234",
        tags: [privTag],
        provenanceClass: "owner_direct",
      });
      const res = await new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        recall: new Recall(mem, offlineEmbedder, db),
        home: dir,
      }).run({ taskId: `tag-${privTag}`, query: "session", useRecall: true });
      db.close();
      expect(res.usedCloud).toBe(false);
    }

    // 2. Protocol-relative banking URLs & backslash banking domains across useScreen, useRecall, req.items
    const mkScreen = (text: string) =>
      new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        readLocalScreen: async () => ({ text }),
        home: dir,
      });

    expect((await mkScreen("Link //chase.com/accounts").run({ taskId: "s-proto", query: "summarize", useScreen: true })).usedCloud).toBe(false);
    expect((await mkScreen("[bank](//bankofamerica.com/login)").run({ taskId: "s-md-proto", query: "summarize", useScreen: true })).usedCloud).toBe(false);
    expect((await mkScreen("chase.com\\accounts").run({ taskId: "s-bs", query: "summarize", useScreen: true })).usedCloud).toBe(false);

    const dbProto = new HerStore(join(dir, "recall-proto.db"));
    const memProto = new MemoryStore(join(dir, "recall-proto.json"), dbProto);
    await memProto.load();
    await memProto.save({
      kind: "fact",
      text: "Checking //chase.com/accounts and chase.com\\accounts",
      provenanceClass: "owner_direct",
    });
    const rRecallProto = await new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(memProto, offlineEmbedder, dbProto),
      home: dir,
    }).run({ taskId: "recall-proto", query: "checking", useRecall: true });
    dbProto.close();
    expect(rRecallProto.usedCloud).toBe(false);

    const rItemProto = await new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      home: dir,
    }).run({
      taskId: "item-proto",
      query: "summarize",
      items: [{ id: "itemProtoRelBank", sourceKind: "document", text: "Visit //chase.com/accounts" }],
    });
    expect(rItemProto.usedCloud).toBe(false);

    // 3. Windows env-var sensitive paths (with spaces & without spaces, cmd & PowerShell)
    expect(
      (await mkScreen("%LOCALAPPDATA%\\Google\\Chrome\\User Data\\Default\\Login Data").run({
        taskId: "winenv-login-data",
        query: "summarize",
        useScreen: true,
      })).usedCloud,
    ).toBe(false);
    expect(
      (await mkScreen("Inspect %USERPROFILE%\\.ssh\\id_rsa right now").run({
        taskId: "winenv-ssh",
        query: "summarize",
        useScreen: true,
      })).usedCloud,
    ).toBe(false);
    expect(
      (await mkScreen("Check $env:LOCALAPPDATA\\Microsoft\\Credentials\\DFBE70A7 and README.md").run({
        taskId: "ps-env-creds",
        query: "summarize",
        useScreen: true,
      })).usedCloud,
    ).toBe(false);
    expect(cloudCalls).toBe(0);

    // 4. Benign negative controls pass through to cloud intact
    const rBenignScreen = await mkScreen(
      "// TODO: fix\nSee /var/www/README.md, C:\\project\\README.md, and %LOCALAPPDATA%\\MyApp\\README.md",
    ).run({
      taskId: "benign-neg-controls",
      query: "summarize",
      useScreen: true,
    });
    expect(rBenignScreen.usedCloud).toBe(true);
    expect(cloudCalls).toBe(1);
    expect(rBenignScreen.scrubbedBrief).toContain("// TODO: fix");
    expect(rBenignScreen.scrubbedBrief).toContain("/var/www/README.md");
    expect(cloudPayloads[0]).toContain("// TODO: fix");
  });

  it("exercises real VaultRagIndex indexing on disk with HybridPipeline({ useVault: true }), blocking sensitive chunks and allowing benign README", async () => {
    const dir = await makeTempDir();
    const vaultRoot = join(dir, "vault");
    await mkdir(join(vaultRoot, "docs"), { recursive: true });
    await writeFile(
      join(vaultRoot, "docs", "bank-notes.md"),
      "# Bank Notes\nCheck [bank](//bankofamerica.com/login) or %LOCALAPPDATA%\\Google\\Chrome\\User Data\\Default\\Login Data\n",
      "utf8",
    );
    await writeFile(
      join(vaultRoot, "docs", "private-tab.md"),
      "# Browser Tab\nSession in My Account - Incognito with chase.com\\accounts\n",
      "utf8",
    );
    await writeFile(
      join(vaultRoot, "README.md"),
      "# Project Architecture\n// TODO: document adapter boundaries cleanly\nUses clean TypeScript interfaces.\n",
      "utf8",
    );

    const vaultRag = new VaultRagIndex({
      approvedRoots: [vaultRoot],
      exclusionPolicy: new ExclusionPolicy({ home: dir, workspace: vaultRoot }),
    });
    const stats = await vaultRag.reindex();
    expect(stats.filesIndexed).toBe(3);

    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only real vault fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-real-vault-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud real vault answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const pipeline = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: vaultRoot }),
      vaultRag,
      vaultRoots: [vaultRoot],
      home: dir,
    });

    // Query matching sensitive vault files stays local
    const rSensitive = await pipeline.run({
      taskId: "real-vault-sensitive",
      query: "bankofamerica Login Data Incognito chase",
      useVault: true,
    });
    expect(rSensitive.usedCloud).toBe(false);
    expect(cloudCalls).toBe(0);

    // Query matching benign README.md succeeds to cloud and preserves // TODO:
    const rBenign = await pipeline.run({
      taskId: "real-vault-benign",
      query: "Project Architecture TypeScript interfaces",
      useVault: true,
    });
    expect(rBenign.usedCloud).toBe(true);
    expect(cloudCalls).toBe(1);
    expect(rBenign.scrubbedBrief).toContain("// TODO: document adapter boundaries cleanly");
    expect(cloudPayloads[0]).toContain("// TODO: document adapter boundaries cleanly");
    expect(cloudPayloads[0]).not.toContain("bankofamerica");
    expect(cloudPayloads[0]).not.toContain("Login Data");
  });

  it("blocks ProgramData OpenSSH keys, braced ${env:...}, percent-encoded private titles, and percent-encoded protocol-relative banking URLs across all HybridPipeline surfaces", async () => {
    const dir = await makeTempDir();
    const vaultRoot = join(dir, "vault");
    await mkdir(vaultRoot, { recursive: true });
    await writeFile(
      join(vaultRoot, "pct-private.md"),
      "# Tabs\nWindow title was Private%20Browsing session\n",
      "utf8",
    );
    await writeFile(
      join(vaultRoot, "progdata-ssh.md"),
      "# SSH\nCheck %PROGRAMDATA%\\ssh\\administrators_authorized_keys and C:\\ProgramData\\ssh\\ssh_host_ed25519_key\n",
      "utf8",
    );
    await writeFile(
      join(vaultRoot, "README.md"),
      "# Public Readme\n// TODO: fix\nSee C:\\ProgramData\\MyApp\\README.md SAFE_PUBLIC_DOC\n",
      "utf8",
    );

    const vaultRag = new VaultRagIndex({
      approvedRoots: [vaultRoot],
      exclusionPolicy: new ExclusionPolicy({ home: dir, workspace: vaultRoot }),
    });
    const stats = await vaultRag.reindex();
    expect(stats.filesIndexed).toBe(3);

    const offlineEmbedder = {
      async embed(): Promise<Float32Array[]> {
        throw new Error("offline");
      },
    };
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only i6 fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-i6-hardening-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud safe answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const pipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: vaultRoot }),
      vaultRag,
      vaultRoots: [vaultRoot],
      home: dir,
    });

    // 1. useVault blocks %PROGRAMDATA%\ssh\administrators_authorized_keys and Private%20Browsing
    expect(
      (await pipe.run({ taskId: "v-progdata", query: "administrators_authorized_keys", useVault: true })).usedCloud,
    ).toBe(false);
    expect(
      (await pipe.run({ taskId: "v-pct-priv", query: "Private Browsing session", useVault: true })).usedCloud,
    ).toBe(false);

    // 2. useScreen blocks ProgramData\ssh, ${env:...}, Private%20Browsing, %49nPrivate, and //chase.com%2faccounts
    const mkScreen = (screen: { title?: string; url?: string; text: string }) =>
      new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        readLocalScreen: async () => screen,
        home: dir,
      });

    for (const [label, screen] of [
      ["s-progdata", { text: "Inspect %PROGRAMDATA%\\ssh\\administrators_authorized_keys" }],
      ["s-win-progdata", { text: "Inspect C:\\ProgramData\\ssh\\administrators_authorized_keys" }],
      ["s-braced-env", { text: "Check ${env:LOCALAPPDATA}\\Google\\Chrome\\User Data\\Default\\Login Data" }],
      ["s-pct-title", { title: "Private%20Browsing", text: "hello" }],
      ["s-pct-inprivate", { title: "%49nPrivate", text: "hello" }],
      ["s-pct-body", { text: "Private%20Browsing window" }],
      ["s-proto-pct-url", { url: "//chase.com%2faccounts", text: "account notes" }],
    ] as const) {
      const res = await mkScreen(screen).run({ taskId: label, query: "summarize", useScreen: true });
      expect(res.usedCloud, label).toBe(false);
    }

    // 3. useRecall blocks ProgramData\ssh and Private%20Browsing (both text & sourceExcerpt)
    const db = new HerStore(join(dir, "recall-i6.db"));
    const mem = new MemoryStore(join(dir, "recall-i6.json"), db);
    await mem.load();
    await mem.save({
      kind: "fact",
      text: "SSH key at %PROGRAMDATA%\\ssh\\administrators_authorized_keys",
      provenanceClass: "owner_direct",
    });
    await mem.save({
      kind: "fact",
      text: "Session note for Private%20Browsing tab",
      provenanceClass: "owner_direct",
    });
    await mem.save({
      kind: "fact",
      text: "Tab note token ALPHA_SAFE",
      sourceExcerpt: "%49nPrivate",
      provenanceClass: "owner_direct",
    });
    const recallPipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(mem, offlineEmbedder, db),
      home: dir,
    });
    expect(
      (await recallPipe.run({ taskId: "r-progdata", query: "administrators_authorized_keys", useRecall: true })).usedCloud,
    ).toBe(false);
    expect(
      (await recallPipe.run({ taskId: "r-pct-text", query: "Private Browsing", useRecall: true })).usedCloud,
    ).toBe(false);
    expect(
      (await recallPipe.run({ taskId: "r-pct-excerpt", query: "ALPHA_SAFE", useRecall: true })).usedCloud,
    ).toBe(false);
    db.close();

    // 4. req.items blocks ProgramData\ssh, ${env:...}, Private%20Browsing titles/text, and //chase.com%2faccounts urls
    const itemCases: ReadonlyArray<readonly [string, HybridContextItem]> = [
      ["it-progdata", { id: "1", sourceKind: "document", path: "%PROGRAMDATA%\\ssh\\administrators_authorized_keys", text: "notes" }],
      ["it-win-progdata", { id: "2", sourceKind: "document", path: "C:\\ProgramData\\ssh\\administrators_authorized_keys", text: "notes" }],
      ["it-braced", { id: "3", sourceKind: "document", path: "${env:LOCALAPPDATA}\\Google\\Chrome\\User Data\\Default\\Login Data", text: "notes" }],
      ["it-title-pct", { id: "4", sourceKind: "document", titles: ["Private%20Browsing"], text: "notes" }],
      ["it-text-pct", { id: "5", sourceKind: "document", text: "Tab: Private%20Browsing" }],
      ["it-url-pct", { id: "6", sourceKind: "document", urls: ["//chase.com%2faccounts"], text: "notes" }],
      ["it-url-port", { id: "7", sourceKind: "document", urls: ["//chase.com:99999/accounts"], text: "notes" }],
    ];
    for (const [label, item] of itemCases) {
      const res = await pipe.run({ taskId: label, query: "summarize", items: [item] });
      expect(res.usedCloud, label).toBe(false);
    }

    expect(cloudCalls).toBe(0);

    // 5. Benign vault README with C:\ProgramData\MyApp\README.md and // TODO: fix routes to cloud
    const rBenign = await pipe.run({ taskId: "v-benign-i6", query: "SAFE_PUBLIC_DOC", useVault: true });
    expect(rBenign.usedCloud).toBe(true);
    expect(cloudCalls).toBe(1);
    expect(rBenign.scrubbedBrief).toContain("// TODO: fix");
    expect(cloudPayloads[0]).toContain("SAFE_PUBLIC_DOC");
  });

  it("blocks multi-word braced ${env:...} paths and userinfo protocol-relative banking URLs across all HybridPipeline surfaces while allowing benign controls", async () => {
    const dir = await makeTempDir();
    const vaultRoot = join(dir, "vault");
    await mkdir(vaultRoot, { recursive: true });

    const operaPath = "${env:APPDATA}\\Opera Software\\Opera Stable\\Login Data";
    const startupPath = "${env:USERPROFILE}\\Start Menu\\Programs\\Startup\\evil.bat";
    const benignEnvPath = "${env:LOCALAPPDATA}\\MyApp\\README.md";

    await writeFile(join(vaultRoot, "opera.md"), `Path: ${operaPath}\nTOK_OPERA\n`, "utf8");
    await writeFile(join(vaultRoot, "startup.md"), `Path: ${startupPath}\nTOK_STARTUP\n`, "utf8");
    await writeFile(
      join(vaultRoot, "userinfo-bank.md"),
      "Visit //user@chase.com%2faccounts\nTOK_USERINFO_BANK\n",
      "utf8",
    );
    await writeFile(
      join(vaultRoot, "README.md"),
      `# Benign\n// TODO: fix\nSee ${benignEnvPath}, /var/www/README.md, //user@example.com:99999/docs, docs.astranavi.local\nTOK_BENIGN_I7\n`,
      "utf8",
    );

    const vaultRag = new VaultRagIndex({
      approvedRoots: [vaultRoot],
      exclusionPolicy: new ExclusionPolicy({ home: dir, workspace: vaultRoot }),
    });
    const stats = await vaultRag.reindex();
    expect(stats.filesIndexed).toBe(4);

    const offlineEmbedder = {
      async embed(): Promise<Float32Array[]> {
        throw new Error("offline");
      },
    };
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only i7 fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-i7-hardening-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud safe answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const pipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: vaultRoot }),
      vaultRag,
      vaultRoots: [vaultRoot],
      home: dir,
    });

    // 1. useVault blocks Opera, Startup, and userinfo banking URL
    expect((await pipe.run({ taskId: "v-opera", query: "TOK_OPERA", useVault: true })).usedCloud).toBe(false);
    expect((await pipe.run({ taskId: "v-startup", query: "TOK_STARTUP", useVault: true })).usedCloud).toBe(false);
    expect(
      (await pipe.run({ taskId: "v-userinfo", query: "TOK_USERINFO_BANK", useVault: true })).usedCloud,
    ).toBe(false);

    // 2. useScreen blocks multi-word ${env:...} and userinfo protocol-relative banking URLs
    const mkScreen = (screen: { url?: string; text: string }) =>
      new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        readLocalScreen: async () => screen,
        home: dir,
      });

    for (const [label, screen] of [
      ["s-opera", { text: `Inspect ${operaPath}` }],
      ["s-startup", { text: `Inspect ${startupPath}` }],
      ["s-userinfo-url", { url: "//user@chase.com%2faccounts", text: "account summary" }],
      ["s-userinfo-text", { text: "Visit //user:pass@chase.com/accounts now" }],
    ] as const) {
      const res = await mkScreen(screen).run({ taskId: label, query: "summarize", useScreen: true });
      expect(res.usedCloud, label).toBe(false);
    }

    // 3. useRecall blocks multi-word ${env:...} and userinfo protocol-relative tags/excerpts
    const db = new HerStore(join(dir, "recall-i7.db"));
    const mem = new MemoryStore(join(dir, "recall-i7.json"), db);
    await mem.load();
    await mem.save({ kind: "fact", text: `REC_OPERA ${operaPath}`, provenanceClass: "owner_direct" });
    await mem.save({ kind: "fact", text: `REC_STARTUP ${startupPath}`, provenanceClass: "owner_direct" });
    await mem.save({
      kind: "fact",
      text: "REC_USERINFO account notes",
      tags: ["uri://user@chase.com%2faccounts"],
      provenanceClass: "owner_direct",
    });

    const recallPipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(mem, offlineEmbedder, db),
      home: dir,
    });
    expect((await recallPipe.run({ taskId: "r-opera", query: "REC_OPERA", useRecall: true })).usedCloud).toBe(false);
    expect((await recallPipe.run({ taskId: "r-startup", query: "REC_STARTUP", useRecall: true })).usedCloud).toBe(false);
    expect((await recallPipe.run({ taskId: "r-userinfo", query: "REC_USERINFO", useRecall: true })).usedCloud).toBe(
      false,
    );
    db.close();

    // 4. req.items blocks multi-word ${env:...} and userinfo banking URLs
    const itemCases: ReadonlyArray<readonly [string, HybridContextItem]> = [
      ["it-opera-text", { id: "1", sourceKind: "document", text: `Check ${operaPath}` }],
      ["it-startup-text", { id: "2", sourceKind: "document", text: `Check ${startupPath}` }],
      ["it-userinfo-url", { id: "3", sourceKind: "document", urls: ["//user@chase.com%2faccounts"], text: "notes" }],
      ["it-userinfo-text", { id: "4", sourceKind: "document", text: "Visit //user@chase.com/accounts" }],
    ];
    for (const [label, item] of itemCases) {
      const res = await pipe.run({ taskId: label, query: "summarize", items: [item] });
      expect(res.usedCloud, label).toBe(false);
    }

    expect(cloudCalls).toBe(0);

    // 5. Benign negative controls route cleanly to cloud
    const rBenign = await pipe.run({ taskId: "v-benign-i7", query: "TOK_BENIGN_I7", useVault: true });
    expect(rBenign.usedCloud).toBe(true);
    expect(cloudCalls).toBe(1);
    expect(rBenign.scrubbedBrief).toContain("// TODO: fix");
    expect(cloudPayloads[0]).toContain("TOK_BENIGN_I7");
  });

  it("blocks protocol-relative URLs with @ in userinfo (literal or %40) and custom domains across HybridPipeline while allowing benign controls", async () => {
    const dir = await makeTempDir();
    const vaultRoot = join(dir, "vault");
    await mkdir(vaultRoot, { recursive: true });

    const vectors = [
      ["v-at-pct-slash", "//user:p%40ss@chase.com%2faccounts", "TOK_AT_PCT_SLASH"],
      ["v-at-pct-host", "//user:p%40ss@ch%61se.com/accounts", "TOK_AT_PCT_HOST"],
      ["v-at-pct-both", "//user:p%40ss@ch%61se.com%2faccounts", "TOK_AT_PCT_BOTH"],
      ["v-at-literal", "//user:p@ss@chase.com/accounts", "TOK_AT_LITERAL"],
      ["v-at-bare", "//user:p@ss@chase.com", "TOK_AT_BARE"],
      ["v-at-custom-bank", "//user:p%40ss@custom-bank.internal%2faccounts", "TOK_AT_CUSTOM_BANK"],
    ] as const;

    for (const [name, url, tok] of vectors) {
      await writeFile(join(vaultRoot, `${name}.md`), `Visit ${url}\n${tok}\n`, "utf8");
    }
    await writeFile(
      join(vaultRoot, "README.md"),
      "# Public\n// TODO: fix\nSee //user:p@ss@example.com:99999/docs, /var/www/README.md, docs.astranavi.local\nTOK_BENIGN_I8\n",
      "utf8",
    );

    const vaultRag = new VaultRagIndex({
      approvedRoots: [vaultRoot],
      exclusionPolicy: new ExclusionPolicy({ home: dir, workspace: vaultRoot }),
    });
    const stats = await vaultRag.reindex();
    expect(stats.filesIndexed).toBe(vectors.length + 1);

    const offlineEmbedder = {
      async embed(): Promise<Float32Array[]> {
        throw new Error("offline");
      },
    };
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only i8 fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-i8-hardening-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud safe answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const pipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: vaultRoot }),
      vaultRag,
      vaultRoots: [vaultRoot],
      home: dir,
    });

    // 1. useVault blocks all userinfo-@ banking vectors
    for (const [name, , tok] of vectors) {
      const res = await pipe.run({ taskId: name, query: tok, useVault: true });
      expect(res.usedCloud, name).toBe(false);
    }

    // 2. useScreen blocks all userinfo-@ vectors (url field & screen text)
    for (const [name, url] of vectors) {
      const sUrlPipe = new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        readLocalScreen: async () => ({ url, text: "account summary" }),
        home: dir,
      });
      expect((await sUrlPipe.run({ taskId: `su-${name}`, query: "summarize", useScreen: true })).usedCloud, `su-${name}`).toBe(
        false,
      );

      const sTextPipe = new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        readLocalScreen: async () => ({ text: `Visit ${url} now` }),
        home: dir,
      });
      expect((await sTextPipe.run({ taskId: `st-${name}`, query: "summarize", useScreen: true })).usedCloud, `st-${name}`).toBe(
        false,
      );
    }

    // 3. useRecall blocks tags:["uri:..."] and text/sourceExcerpt for all userinfo-@ vectors
    const db = new HerStore(join(dir, "recall-i8.db"));
    const mem = new MemoryStore(join(dir, "recall-i8.json"), db);
    await mem.load();
    for (const [, url, tok] of vectors) {
      await mem.save({
        kind: "fact",
        text: `${tok}_TAG note`,
        tags: [`uri:${url}`],
        provenanceClass: "owner_direct",
      });
      await mem.save({
        kind: "fact",
        text: `${tok}_TEXT Visit ${url}`,
        provenanceClass: "owner_direct",
      });
    }
    const recallPipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(mem, offlineEmbedder, db),
      home: dir,
    });
    for (const [name, , tok] of vectors) {
      expect((await recallPipe.run({ taskId: `rt-${name}`, query: `${tok}_TAG`, useRecall: true })).usedCloud, `rt-${name}`).toBe(
        false,
      );
      expect((await recallPipe.run({ taskId: `rx-${name}`, query: `${tok}_TEXT`, useRecall: true })).usedCloud, `rx-${name}`).toBe(
        false,
      );
    }
    db.close();

    // 4. req.items blocks urls & text for all userinfo-@ vectors
    for (const [name, url] of vectors) {
      const rUrl = await pipe.run({
        taskId: `iu-${name}`,
        query: "summarize",
        items: [{ id: `u-${name}`, sourceKind: "document", urls: [url], text: "notes" }],
      });
      expect(rUrl.usedCloud, `iu-${name}`).toBe(false);

      const rTxt = await pipe.run({
        taskId: `it-${name}`,
        query: "summarize",
        items: [{ id: `t-${name}`, sourceKind: "document", text: `Visit ${url}` }],
      });
      expect(rTxt.usedCloud, `it-${name}`).toBe(false);
    }

    expect(cloudCalls).toBe(0);

    // 5. Custom ExclusionPolicy URL rule retroactively suppresses //user:p%40ss@custom-portal.internal%2faccounts in Recall + HybridPipeline
    const customExcl = new ExclusionPolicy({ home: dir, workspace: dir });
    const customDb = new HerStore(join(dir, "custom-i8.db"));
    const customMem = new MemoryStore(join(dir, "custom-i8.json"), customDb, { exclusionPolicy: customExcl });
    await customMem.load();
    await customMem.save({
      kind: "fact",
      text: "TOK_CUSTOM_PORTAL_AT account record",
      tags: ["uri://user:p%40ss@custom-portal.internal%2faccounts"],
      provenanceClass: "owner_direct",
    });
    customExcl.addRule({ urls: ["custom-portal.internal"] });
    const customRecall = new Recall(customMem, offlineEmbedder, customDb, { exclusionPolicy: customExcl });
    const customPipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: customRecall,
      home: dir,
    });
    const rCustom = await customPipe.run({
      taskId: "custom-at-url",
      query: "TOK_CUSTOM_PORTAL_AT",
      useRecall: true,
    });
    expect(rCustom.scrubbedBrief).not.toContain("account record");
    expect(rCustom.scrubbedBrief).not.toContain("custom-portal.internal");
    expect(cloudPayloads.join("\n")).not.toContain("custom-portal.internal");
    customDb.close();

    // 6. Benign controls (including //user:p@ss@example.com:99999/docs and // TODO: fix) route cleanly to cloud
    const callsBeforeBenign = cloudCalls;
    const rBenign = await pipe.run({ taskId: "v-benign-i8", query: "TOK_BENIGN_I8", useVault: true });
    expect(rBenign.usedCloud).toBe(true);
    expect(cloudCalls).toBe(callsBeforeBenign + 1);
    expect(rBenign.scrubbedBrief).toContain("// TODO: fix");
    expect(cloudPayloads.at(-1)).toContain("TOK_BENIGN_I8");
  });

  it("blocks localhost/IPv6, %20 userinfo, empty userinfo //@, and %2F/%3F/%23 userinfo boundary bypasses across HybridPipeline while allowing benign controls", async () => {
    const dir = await makeTempDir();
    const vaultRoot = join(dir, "vault");
    await mkdir(vaultRoot, { recursive: true });

    const bankVectors = [
      ["v-space-u", "//user%20name:p%40ss@chase.com%2faccounts", "TOK_SPACE_U"],
      ["v-empty-u", "//@chase.com%2faccounts", "TOK_EMPTY_U"],
      ["v-slash-u", "//user%2Fname:p%40ss@chase.com%2faccounts", "TOK_SLASH_U"],
      ["v-slash-pctat", "//user%2Fname:p%40ss%40chase.com%2faccounts", "TOK_SLASH_PCTAT"],
      ["v-qmark-u", "//user%3Fname@chase.com%2faccounts", "TOK_QMARK_U"],
      ["v-hash-u", "//user%23name@chase.com%2faccounts", "TOK_HASH_U"],
      ["v-https-slash-u", "https://user%2Fname:p%40ss@chase.com%2faccounts", "TOK_HTTPS_SLASH_U"],
    ] as const;

    for (const [name, url, tok] of bankVectors) {
      await writeFile(join(vaultRoot, `${name}.md`), `Visit ${url}\n${tok}\n`, "utf8");
    }
    await writeFile(
      join(vaultRoot, "README.md"),
      "# Public\n// TODO: fix\nSee //localhost/guide.md, //usr/bin/env, //user:p@ss@example.com:99999/docs, docs.astranavi.local\nTOK_BENIGN_I9\n",
      "utf8",
    );

    const vaultRag = new VaultRagIndex({
      approvedRoots: [vaultRoot],
      exclusionPolicy: new ExclusionPolicy({ home: dir, workspace: vaultRoot }),
    });
    expect((await vaultRag.reindex()).filesIndexed).toBe(bankVectors.length + 1);

    const offlineEmbedder = {
      async embed(): Promise<Float32Array[]> {
        throw new Error("offline");
      },
    };
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only i9 fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-i9-hardening-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud safe answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const pipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: vaultRoot }),
      vaultRag,
      vaultRoots: [vaultRoot],
      home: dir,
    });

    // 1. useVault, useScreen, useRecall, and req.items block all banking vectors with 0 cloud calls
    for (const [name, , tok] of bankVectors) {
      expect((await pipe.run({ taskId: name, query: tok, useVault: true })).usedCloud, name).toBe(false);
    }
    for (const [name, url] of bankVectors) {
      const sUrlPipe = new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        readLocalScreen: async () => ({ url, text: "account summary" }),
        home: dir,
      });
      expect((await sUrlPipe.run({ taskId: `su-${name}`, query: "summarize", useScreen: true })).usedCloud, `su-${name}`).toBe(
        false,
      );

      const sTxtPipe = new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        readLocalScreen: async () => ({ text: `Visit ${url}` }),
        home: dir,
      });
      expect((await sTxtPipe.run({ taskId: `st-${name}`, query: "summarize", useScreen: true })).usedCloud, `st-${name}`).toBe(
        false,
      );

      expect(
        (
          await pipe.run({
            taskId: `iu-${name}`,
            query: "summarize",
            items: [{ id: `u-${name}`, sourceKind: "document", urls: [url], text: "bank notes" }],
          })
        ).usedCloud,
        `iu-${name}`,
      ).toBe(false);

      expect(
        (
          await pipe.run({
            taskId: `it-${name}`,
            query: "summarize",
            items: [{ id: `t-${name}`, sourceKind: "document", text: `Visit ${url}` }],
          })
        ).usedCloud,
        `it-${name}`,
      ).toBe(false);
    }

    const db = new HerStore(join(dir, "recall-i9.db"));
    const mem = new MemoryStore(join(dir, "recall-i9.json"), db);
    await mem.load();
    for (const [, url, tok] of bankVectors) {
      await mem.save({
        kind: "fact",
        text: `${tok}_TAG note`,
        tags: [`uri:${url}`],
        provenanceClass: "owner_direct",
      });
    }
    const recallPipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(mem, offlineEmbedder, db),
      home: dir,
    });
    for (const [name, , tok] of bankVectors) {
      expect((await recallPipe.run({ taskId: `rt-${name}`, query: `${tok}_TAG`, useRecall: true })).usedCloud, `rt-${name}`).toBe(
        false,
      );
    }
    db.close();
    expect(cloudCalls).toBe(0);

    // 2. Custom ExclusionPolicy (localhost, [::1], https://custom-portal.internal/accounts/*)
    const customExcl = new ExclusionPolicy({
      home: dir,
      workspace: dir,
      urls: ["localhost", "[::1]", "https://custom-portal.internal/accounts/*"],
    });
    const customDb = new HerStore(join(dir, "custom-i9.db"));
    const customMem = new MemoryStore(join(dir, "custom-i9.json"), customDb, { exclusionPolicy: customExcl });
    await customMem.load();
    await expect(
      customMem.save({
        kind: "fact",
        text: "TOK_LH_LEAK admin secret",
        tags: ["uri://user:p%40ss@localhost%2flogin"],
        provenanceClass: "owner_direct",
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    await expect(
      customMem.save({
        kind: "fact",
        text: "TOK_IPV6_LEAK v6 secret",
        tags: ["uri://user:p%40ss@[::1]%2flogin"],
        provenanceClass: "owner_direct",
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    await expect(
      customMem.save({
        kind: "fact",
        text: "TOK_SPACE_PATH_LEAK portal secret",
        tags: ["uri://user%20name:p%40ss@custom-portal.internal%2faccounts"],
        provenanceClass: "owner_direct",
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });

    // Retroactive suppression after saving before custom rules are added
    const retroExcl = new ExclusionPolicy({ home: dir, workspace: dir });
    const retroMem = new MemoryStore(join(dir, "retro-i9.json"), customDb, { exclusionPolicy: retroExcl });
    await retroMem.load();
    await retroMem.save({
      kind: "fact",
      text: "TOK_RETRO_LH admin secret",
      tags: ["uri://user:p%40ss@localhost%2flogin"],
      provenanceClass: "owner_direct",
    });
    await retroMem.save({
      kind: "fact",
      text: "TOK_RETRO_V6 v6 secret",
      tags: ["uri://user:p%40ss@[::1]%2flogin"],
      provenanceClass: "owner_direct",
    });
    await retroMem.save({
      kind: "fact",
      text: "TOK_RETRO_PORTAL portal secret",
      tags: ["uri://user%20name:p%40ss@custom-portal.internal%2faccounts"],
      provenanceClass: "owner_direct",
    });
    retroExcl.addRule({ urls: ["localhost", "[::1]", "https://custom-portal.internal/accounts/*"] });
    const retroPipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(retroMem, offlineEmbedder, customDb, { exclusionPolicy: retroExcl }),
      home: dir,
    });
    for (const [q, secret] of [
      ["TOK_RETRO_LH", "admin secret"],
      ["TOK_RETRO_V6", "v6 secret"],
      ["TOK_RETRO_PORTAL", "portal secret"],
    ] as const) {
      const res = await retroPipe.run({ taskId: q, query: q, useRecall: true });
      expect(res.scrubbedBrief).not.toContain(secret);
    }
    customDb.close();

    // 3. Benign controls including //localhost/README.md, //usr/bin/env, and // TODO: fix route cleanly to cloud
    const callsBeforeBenign = cloudCalls;
    const rBenign = await pipe.run({ taskId: "v-benign-i9", query: "TOK_BENIGN_I9", useVault: true });
    expect(rBenign.usedCloud).toBe(true);
    expect(cloudCalls).toBe(callsBeforeBenign + 1);
    expect(rBenign.scrubbedBrief).toContain("// TODO: fix");
    expect(rBenign.scrubbedBrief).toContain("//localhost/guide.md");
    expect(cloudPayloads.at(-1)).toContain("TOK_BENIGN_I9");

    const sBenignPipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      readLocalScreen: async () => ({ text: "Open //localhost/README.md and //usr/bin/env" }),
      home: dir,
    });
    const rScreenBenign = await sBenignPipe.run({
      taskId: "s-benign-i9",
      query: "summarize",
      useScreen: true,
    });
    expect(rScreenBenign.usedCloud).toBe(true);
    expect(rScreenBenign.scrubbedBrief).toContain("//localhost/README.md");
    expect(cloudCalls).toBe(callsBeforeBenign + 2);
  });

  it("blocks encoded URL prefixes with encoded userinfo delimiters and path-scoped IPv4-mapped IPv6 rules across HybridPipeline while allowing benign controls", async () => {
    const dir = await makeTempDir();
    const vaultRoot = join(dir, "vault");
    await mkdir(vaultRoot, { recursive: true });

    const encVectors = [
      ["v-enc-https-slash", "https%3a%2f%2fuser%2Fname:p%40ss@chase.com%2faccounts", "TOK_ENC_HTTPS_SLASH"],
      ["v-enc-http-slash", "http%3a%2f%2fuser%2Fname:p%40ss@chase.com%2faccounts", "TOK_ENC_HTTP_SLASH"],
      ["v-enc-proto-slash", "%2f%2fuser%2Fname:p%40ss@chase.com%2faccounts", "TOK_ENC_PROTO_SLASH"],
      ["v-enc-proto-upper", "%2F%2Fuser%2Fname:p%40ss@chase.com%2faccounts", "TOK_ENC_PROTO_UPPER"],
      ["v-enc-proto-qmark", "%2f%2fuser%3Fname:p%40ss@chase.com%2faccounts", "TOK_ENC_PROTO_QMARK"],
      ["v-enc-proto-hash", "%2f%2fuser%23name:p%40ss@chase.com%2faccounts", "TOK_ENC_PROTO_HASH"],
      ["v-enc-proto-bslash", "%2f%2fuser%5Cname:p%40ss@chase.com%2faccounts", "TOK_ENC_PROTO_BSLASH"],
      ["v-enc-dbl-https", "https%253a%252f%252fuser%2Fname:p%40ss@chase.com%2faccounts", "TOK_ENC_DBL_HTTPS"],
      ["v-enc-dbl-proto", "%252f%252fuser%2Fname:p%40ss@chase.com%2faccounts", "TOK_ENC_DBL_PROTO"],
    ] as const;

    for (const [name, url, tok] of encVectors) {
      await writeFile(join(vaultRoot, `${name}.md`), `Visit ${url}\n${tok}\n`, "utf8");
    }
    await writeFile(
      join(vaultRoot, "README.md"),
      "# Public\n// TODO: fix\nSee /var/www/README.md, //usr/bin/env, https://[::ffff:127.0.0.1]/public\nTOK_BENIGN_I10\n",
      "utf8",
    );

    const vaultRag = new VaultRagIndex({
      approvedRoots: [vaultRoot],
      exclusionPolicy: new ExclusionPolicy({ home: dir, workspace: vaultRoot }),
    });
    expect((await vaultRag.reindex()).filesIndexed).toBe(encVectors.length + 1);

    const offlineEmbedder = {
      async embed(): Promise<Float32Array[]> {
        throw new Error("offline");
      },
    };
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only i10 fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-i10-hardening-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud safe answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const pipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: vaultRoot }),
      vaultRag,
      vaultRoots: [vaultRoot],
      home: dir,
    });

    // 1. useVault, useScreen, req.items, and useRecall block all encoded-prefix + encoded-delimiter-userinfo vectors
    for (const [name, , tok] of encVectors) {
      expect((await pipe.run({ taskId: `v-${name}`, query: tok, useVault: true })).usedCloud, name).toBe(false);
    }
    for (const [name, url] of encVectors) {
      const sPipe = new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        readLocalScreen: async () => ({ text: `Visit ${url}` }),
        home: dir,
      });
      expect((await sPipe.run({ taskId: `s-${name}`, query: "summarize", useScreen: true })).usedCloud, `s-${name}`).toBe(
        false,
      );
      expect(
        (
          await pipe.run({
            taskId: `i-${name}`,
            query: "summarize",
            items: [{ id: `it-${name}`, sourceKind: "document", text: `Visit ${url}` }],
          })
        ).usedCloud,
        `i-${name}`,
      ).toBe(false);
    }

    const db = new HerStore(join(dir, "recall-i10.db"));
    const mem = new MemoryStore(join(dir, "recall-i10.json"), db);
    await mem.load();
    for (const [, url, tok] of encVectors) {
      await mem.save({
        kind: "fact",
        text: `${tok}_MEM note`,
        sourceExcerpt: `Visit ${url}`,
        provenanceClass: "owner_direct",
      });
    }
    const recallPipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(mem, offlineEmbedder, db),
      home: dir,
    });
    for (const [name, , tok] of encVectors) {
      expect((await recallPipe.run({ taskId: `r-${name}`, query: `${tok}_MEM`, useRecall: true })).usedCloud, `r-${name}`).toBe(
        false,
      );
    }
    expect(cloudCalls).toBe(0);

    // 2. Path-scoped IPv4-mapped IPv6 ExclusionPolicy across MemoryStore.save, Recall, and HybridPipeline
    const v6Excl = new ExclusionPolicy({
      home: dir,
      workspace: dir,
      urls: ["https://[::ffff:127.0.0.1]/login*"],
    });
    const v6Mem = new MemoryStore(join(dir, "v6-i10.json"), db, { exclusionPolicy: v6Excl });
    await v6Mem.load();
    await expect(
      v6Mem.save({
        kind: "fact",
        text: "TOK_V6_BLOCKED secret",
        tags: ["uri:https://[::ffff:7f00:1]/login"],
        provenanceClass: "owner_direct",
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    await v6Mem.save({
      kind: "fact",
      text: "TOK_V6_PUBLIC public note",
      tags: ["uri:https://[::ffff:7f00:1]/public"],
      provenanceClass: "owner_direct",
    });

    const retroV6Excl = new ExclusionPolicy({ home: dir, workspace: dir });
    const retroV6Mem = new MemoryStore(join(dir, "retro-v6-i10.json"), db, { exclusionPolicy: retroV6Excl });
    await retroV6Mem.load();
    await retroV6Mem.save({
      kind: "fact",
      text: "TOK_RETRO_V6_MAPPED secret_v6_token",
      tags: ["uri:https://[::ffff:7f00:1]/login"],
      provenanceClass: "owner_direct",
    });
    await retroV6Mem.save({
      kind: "fact",
      text: "TOK_RETRO_V6_PROTO secret_v6_proto",
      tags: ["uri://user:p%40ss@[::ffff:7f00:1]%2flogin"],
      provenanceClass: "owner_direct",
    });
    retroV6Excl.addRule({ urls: ["https://[::ffff:127.0.0.1]/login*"] });

    const retroV6Pipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(retroV6Mem, offlineEmbedder, db, { exclusionPolicy: retroV6Excl }),
      home: dir,
    });
    const rRetroV6 = await retroV6Pipe.run({ taskId: "retro-v6", query: "TOK_RETRO_V6_MAPPED", useRecall: true });
    expect(rRetroV6.scrubbedBrief).not.toContain("secret_v6_token");
    const rRetroV6Proto = await retroV6Pipe.run({
      taskId: "retro-v6-proto",
      query: "TOK_RETRO_V6_PROTO",
      useRecall: true,
    });
    expect(rRetroV6Proto.scrubbedBrief).not.toContain("secret_v6_proto");

    // Non-matching /public path on the same IPv4-mapped IPv6 host remains unblocked
    const publicV6Pipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(v6Mem, offlineEmbedder, db, { exclusionPolicy: v6Excl }),
      home: dir,
    });
    const rPublicV6 = await publicV6Pipe.run({ taskId: "public-v6", query: "TOK_V6_PUBLIC", useRecall: true });
    // The rule did not match it (only the memory's id is listed, not its URL); it stays local
    // only because saved memories never go off this machine (it used to be sent).
    expect(rPublicV6.usedCloud).toBe(false);
    expect(rPublicV6.excludedPaths.length).toBeGreaterThan(0);
    expect(rPublicV6.excludedPaths.every((p) => p.startsWith("memory:"))).toBe(true);
    db.close();

    // 3. Benign vault README routes cleanly to cloud
    const rBenign = await pipe.run({ taskId: "v-benign-i10", query: "TOK_BENIGN_I10", useVault: true });
    expect(rBenign.usedCloud).toBe(true);
    expect(rBenign.scrubbedBrief).toContain("// TODO: fix");
    expect(cloudPayloads.at(-1)).toContain("TOK_BENIGN_I10");
  });

  it("blocks half-encoded protocol-relative prefixes and schemeless IPv6 path/host:port ExclusionPolicy rules across HybridPipeline while allowing benign controls", async () => {
    const dir = await makeTempDir();
    const vaultRoot = join(dir, "vault");
    await mkdir(vaultRoot, { recursive: true });

    const halfEncVectors = [
      ["v-half-slash-pct", "/%2fuser%2Fname:p%40ss@chase.com%2faccounts", "TOK_HALF_SLASH_PCT"],
      ["v-half-pct-slash", "%2f/user%2Fname:p%40ss@chase.com%2faccounts", "TOK_HALF_PCT_SLASH"],
      ["v-half-dbl-slash-pct", "/%252fuser%2Fname:p%40ss@chase.com%2faccounts", "TOK_HALF_DBL_SLASH_PCT"],
      ["v-half-dbl-pct-slash", "%252f/user%2Fname:p%40ss@chase.com%2faccounts", "TOK_HALF_DBL_PCT_SLASH"],
      ["v-half-slash-5c", "/%5cuser%2Fname:p%40ss@chase.com%2faccounts", "TOK_HALF_SLASH_5C"],
      ["v-half-5c-slash", "%5c/user%2Fname:p%40ss@chase.com%2faccounts", "TOK_HALF_5C_SLASH"],
      ["v-half-bslash-5c", "\\%5cuser%2Fname:p%40ss@chase.com%2faccounts", "TOK_HALF_BSLASH_5C"],
      ["v-half-5c-bslash", "%5c\\user%2Fname:p%40ss@chase.com%2faccounts", "TOK_HALF_5C_BSLASH"],
    ] as const;

    for (const [name, url, tok] of halfEncVectors) {
      await writeFile(join(vaultRoot, `${name}.md`), `Visit ${url}\n${tok}\n`, "utf8");
    }
    await writeFile(
      join(vaultRoot, "README.md"),
      "# Public\n// TODO: fix\nSee /%2fusr/bin/env, /var/www/README.md, %2fvar%2fwww%2fREADME.md\nTOK_BENIGN_I11\n",
      "utf8",
    );

    const vaultRag = new VaultRagIndex({
      approvedRoots: [vaultRoot],
      exclusionPolicy: new ExclusionPolicy({ home: dir, workspace: vaultRoot }),
    });
    expect((await vaultRag.reindex()).filesIndexed).toBe(halfEncVectors.length + 1);

    const offlineEmbedder = {
      async embed(): Promise<Float32Array[]> {
        throw new Error("offline");
      },
    };
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only i11 fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-i11-hardening-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud safe answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const pipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: vaultRoot }),
      vaultRag,
      vaultRoots: [vaultRoot],
      home: dir,
    });

    for (const [name, , tok] of halfEncVectors) {
      expect((await pipe.run({ taskId: `v-${name}`, query: tok, useVault: true })).usedCloud, name).toBe(false);
    }
    for (const [name, url] of halfEncVectors) {
      const sPipe = new HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
        readLocalScreen: async () => ({ text: `Visit ${url}` }),
        home: dir,
      });
      expect((await sPipe.run({ taskId: `s-${name}`, query: "summarize", useScreen: true })).usedCloud, `s-${name}`).toBe(
        false,
      );
      expect(
        (
          await pipe.run({
            taskId: `i-${name}`,
            query: "summarize",
            items: [{ id: `it-${name}`, sourceKind: "document", text: `Visit ${url}` }],
          })
        ).usedCloud,
        `i-${name}`,
      ).toBe(false);
    }

    const db = new HerStore(join(dir, "recall-i11.db"));
    const mem = new MemoryStore(join(dir, "recall-i11.json"), db);
    await mem.load();
    for (const [, url, tok] of halfEncVectors) {
      await mem.save({
        kind: "fact",
        text: `${tok}_MEM note`,
        sourceExcerpt: `Visit ${url}`,
        provenanceClass: "owner_direct",
      });
    }
    const recallPipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(mem, offlineEmbedder, db),
      home: dir,
    });
    for (const [name, , tok] of halfEncVectors) {
      expect((await recallPipe.run({ taskId: `r-${name}`, query: `${tok}_MEM`, useRecall: true })).usedCloud, `r-${name}`).toBe(
        false,
      );
    }
    expect(cloudCalls).toBe(0);

    // Schemeless path-scoped & host:port IPv6 rules across MemoryStore.save, Recall, and HybridPipeline
    const v6NoSchemeExcl = new ExclusionPolicy({
      home: dir,
      workspace: dir,
      urls: ["[::ffff:127.0.0.1]/login*", "[::ffff:127.0.0.1]:8443"],
    });
    const v6Mem = new MemoryStore(join(dir, "v6-i11.json"), db, { exclusionPolicy: v6NoSchemeExcl });
    await v6Mem.load();
    await expect(
      v6Mem.save({
        kind: "fact",
        text: "TOK_V6_NOSCHEME_BLOCKED secret",
        tags: ["uri:https://[::ffff:7f00:1]/login"],
        provenanceClass: "owner_direct",
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    await expect(
      v6Mem.save({
        kind: "fact",
        text: "TOK_V6_HOSTPORT_BLOCKED secret",
        tags: ["uri:https://[::ffff:7f00:1]:8443/api"],
        provenanceClass: "owner_direct",
      }),
    ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    await v6Mem.save({
      kind: "fact",
      text: "TOK_V6_NOSCHEME_PUBLIC public note",
      tags: ["uri:https://[::ffff:7f00:1]/public"],
      provenanceClass: "owner_direct",
    });

    const retroV6Excl = new ExclusionPolicy({ home: dir, workspace: dir });
    const retroV6Mem = new MemoryStore(join(dir, "retro-v6-i11.json"), db, { exclusionPolicy: retroV6Excl });
    await retroV6Mem.load();
    await retroV6Mem.save({
      kind: "fact",
      text: "TOK_RETRO_V6_NOSCHEME secret_noscheme_token",
      tags: ["uri:https://[::ffff:7f00:1]/login"],
      provenanceClass: "owner_direct",
    });
    await retroV6Mem.save({
      kind: "fact",
      text: "TOK_RETRO_V6_HOSTPORT secret_hostport_token",
      tags: ["uri:https://[::ffff:7f00:1]:8443/api"],
      provenanceClass: "owner_direct",
    });
    retroV6Excl.addRule({ urls: ["[::ffff:127.0.0.1]/login*", "[::ffff:127.0.0.1]:8443"] });

    const retroV6Pipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(retroV6Mem, offlineEmbedder, db, { exclusionPolicy: retroV6Excl }),
      home: dir,
    });
    const rRetroNoScheme = await retroV6Pipe.run({
      taskId: "retro-v6-noscheme",
      query: "TOK_RETRO_V6_NOSCHEME",
      useRecall: true,
    });
    expect(rRetroNoScheme.scrubbedBrief).not.toContain("secret_noscheme_token");
    const rRetroHostPort = await retroV6Pipe.run({
      taskId: "retro-v6-hostport",
      query: "TOK_RETRO_V6_HOSTPORT",
      useRecall: true,
    });
    expect(rRetroHostPort.scrubbedBrief).not.toContain("secret_hostport_token");

    // Non-matching /public path on the same IPv4-mapped IPv6 host remains unblocked
    const publicV6Pipe = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      recall: new Recall(v6Mem, offlineEmbedder, db, { exclusionPolicy: v6NoSchemeExcl }),
      home: dir,
    });
    const rPublicV6 = await publicV6Pipe.run({ taskId: "public-v6-i11", query: "TOK_V6_NOSCHEME_PUBLIC", useRecall: true });
    // The rule did not match it (only the memory's id is listed, not its URL); it stays local
    // only because saved memories never go off this machine (it used to be sent).
    expect(rPublicV6.usedCloud).toBe(false);
    expect(rPublicV6.excludedPaths.length).toBeGreaterThan(0);
    expect(rPublicV6.excludedPaths.every((p) => p.startsWith("memory:"))).toBe(true);
    db.close();

    // Benign vault README with /%2fusr/bin/env & %2fvar%2fwww%2fREADME.md routes cleanly to cloud
    const rBenign = await pipe.run({ taskId: "v-benign-i11", query: "TOK_BENIGN_I11", useVault: true });
    expect(rBenign.usedCloud).toBe(true);
    expect(rBenign.scrubbedBrief).toContain("// TODO: fix");
    expect(cloudPayloads.at(-1)).toContain("TOK_BENIGN_I11");
  });

  it("GAP-6: screens req.query and ExclusionPolicy rules before cloud dispatch in HybridPipeline.run() while allowing benign queries", async () => {
    const dir = await makeTempDir();
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-only fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-gap6-test-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud benign answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const exclusionPolicy = new ExclusionPolicy({ home: dir, workspace: dir });
    exclusionPolicy.addRule({
      paths: ["~/custom-vault/**"],
      urls: ["custom-portal.internal"],
      apps: ["CustomSecretApp"],
    });

    const pipeline = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      exclusionPolicy,
      home: dir,
    });

    const sensitiveQueries = [
      "Summarize ~/finance/q4.csv",
      "Check https://chase.com/login",
      "Check chase.com balance",
      "Check https%3A%2F%2Fchase.com%2Flogin",
      `Read f\tile://${dir}/.ssh/id_rsa`,
      `Read file:\\\\\\${dir.replace(/^\/+/, "").replace(/\//g, "\\")}\\.ssh\\id_rsa`,
      `Read file%3a///${dir}/.ssh/id_rsa`,
      "My Bank - Incognito",
      "Summarize Private%20Browsing tab",
      "Open KeePassXC entries",
      "Summarize ~/custom-vault/ledger.md",
      "Inspect https://custom-portal.internal/accounts",
      "Check custom-portal.internal status",
      "Open CustomSecretApp window",
    ];

    for (const q of sensitiveQueries) {
      const res = await pipeline.run({ taskId: "gap6-query-screen", query: q });
      expect(res.usedCloud, q).toBe(false);
      expect(res.provider, q).toBe("local-llama");
    }
    expect(cloudCalls).toBe(0);

    // Custom ExclusionPolicy also filters individual req.items
    const itemExclRes = await pipeline.run({
      taskId: "gap6-item-excl",
      query: "Summarize safe notes",
      items: [
        {
          id: "custom-secret-item",
          sourceKind: "document",
          text: "Internal details from https://custom-portal.internal/admin",
        },
      ],
    });
    expect(itemExclRes.usedCloud).toBe(false);
    expect(itemExclRes.excludedPaths).toContain("https://custom-portal.internal/admin");
    expect(cloudCalls).toBe(0);

    // Negative control: benign query routes to cloud normally
    const benignRes = await pipeline.run({
      taskId: "gap6-benign",
      query: "Summarize TypeScript module architecture",
      items: [
        {
          id: "pub-1",
          sourceKind: "document",
          path: join(dir, "workspace", "README.md"),
          text: "Clean module layering with // TODO: keep boundaries strict",
        },
      ],
    });
    expect(benignRes.usedCloud).toBe(true);
    expect(cloudCalls).toBe(1);
    expect(cloudPayloads[0]).toContain("Summarize TypeScript module architecture");
  });

  it("GAP-6: enforces query screening and ExclusionPolicy end-to-end across AstraDaemon hybrid.run IPC RPC", async () => {
    const dir = await makeTempDir();
    const socketPath = join(dir, "daemon.sock");
    const tokenFile = join(dir, "daemon.token");
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();
    await cfg.update({
      providers: {
        ...cfg.value.providers,
        openai: {
          ...cfg.value.providers.openai,
          enabled: true,
          apiKey: "sk-openai-gap6-rpc-1234",
          model: "gpt-4.1",
        },
      },
      // hybrid.run uses a cloud model only when the task is bound to it.
      routing: {
        ...cfg.value.routing,
        bindings: { default: { provider: "openai", modelId: "gpt-4.1" } },
      },
    });

    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      socketPath,
      tokenFile,
      encryptionPassphrase: "gap6-daemon-passphrase",
      skipBackgroundTimers: true,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "Cloud RPC benign answer." } }],
            usage: { prompt_tokens: 12, completion_tokens: 6 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    await daemon.start();
    try {
      const engine = daemon.getEngine();
      if (!engine) throw new Error("Expected daemon engine.");
      vi.spyOn(engine, "isDownloaded").mockResolvedValue(true);
      vi.spyOn(engine, "hasLocalModelSync").mockReturnValue(true);
      vi.spyOn(engine, "sideQuestion").mockResolvedValue("local-rpc-fallback");

      daemon.getMemoryStore()?.getExclusionPolicy()?.addRule({
        paths: ["~/custom-vault/**"],
        urls: ["custom-portal.internal"],
        apps: ["CustomSecretApp"],
      });

      const client = new DaemonIpcClient({ socketPath, tokenFile });
      try {
        const sensitiveRpcQueries = [
          "Summarize ~/finance/q4.csv",
          "Check https://chase.com/login",
          `Read f\tile://${process.env["HOME"] ?? dir}/.ssh/id_rsa`,
          "My Bank - Incognito",
          "Summarize ~/custom-vault/taxes.txt",
          "Inspect https://custom-portal.internal/dashboard",
          "Open CustomSecretApp window",
        ];

        for (const query of sensitiveRpcQueries) {
          const res = (await client.call("hybrid.run", {
            taskId: "gap6-rpc",
            query,
          })) as { usedCloud: boolean; provider: string; answer: string };
          expect(res.usedCloud, query).toBe(false);
          expect(res.provider, query).toBe("local-llama");
          expect(res.answer, query).toBe("local-rpc-fallback");
        }
        expect(cloudCalls).toBe(0);

        const benignRes = (await client.call("hybrid.run", {
          taskId: "gap6-rpc-benign",
          query: "Summarize clean TypeScript modules",
          cloudConsent: true,
          cloudConsentTarget: offMachineConsentKey({
            provider: "openai",
            scope: "remote-internet",
            host: "api.openai.com",
          }),
        })) as { usedCloud: boolean; provider: string; answer: string };
        expect(benignRes.usedCloud).toBe(true);
        expect(benignRes.provider).toBe("openai");
        expect(benignRes.answer).toBe("Cloud RPC benign answer.");
        expect(cloudCalls).toBe(1);
        expect(cloudPayloads[0]).toContain("Summarize clean TypeScript modules");
      } finally {
        await client.close();
      }
    } finally {
      await daemon.stop();
    }
  });

  it("Tier-5 GAP-7A: percent-decodes item.text, useScreen, item.app/apps, taskApps, and taskTitles before app/exclusion screening while allowing benign items", async () => {
    const dir = await makeTempDir();
    let cloudCalls = 0;
    const cloudPayloads: string[] = [];
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async () => ({
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        prompt: async () => "local summary",
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      }),
      sideQuestion: async () => "local-gap7a-fallback",
      isAvailable: async () => ({ ok: true }),
      getModelLabel: () => "Local 9B",
      getContextWindow: () => 16384,
    });
    const cloudAdapter = new AnthropicAdapter({
      apiKey: "sk-ant-gap7a-test-1234",
      fetchImpl: vi.fn(async (_url: string, init?: { body?: unknown }) => {
        cloudCalls += 1;
        cloudPayloads.push(String(init?.body ?? ""));
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "Cloud benign answer." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const exclusionPolicy = new ExclusionPolicy({ home: dir, workspace: dir });
    exclusionPolicy.addRule({
      apps: ["CustomSecretApp"],
      urls: ["secret-corp.internal"],
      paths: ["~/CustomVault/**"],
    });

    const pipeline = new HybridPipeline({
      localAdapter,
      cloudAdapter,
      dataRoutingPolicy: new DataRoutingPolicy({ home: dir, workspace: dir }),
      exclusionPolicy,
      readLocalScreen: async () => ({ text: "Password vault Kee%50assXC" }),
      home: dir,
    });

    const itemKee = await pipeline.run({
      taskId: "gap7a-item-kee",
      query: "Summarize notes",
      items: [{ id: "i1", sourceKind: "document", text: "Stored in Kee%50assXC" }],
    });
    expect(itemKee.usedCloud).toBe(false);
    expect(itemKee.excludedPaths).toEqual(["app:keepass"]);

    const itemCustom = await pipeline.run({
      taskId: "gap7a-item-custom",
      query: "Summarize notes",
      items: [{ id: "i2", sourceKind: "document", text: "Stored in Custom%53ecretApp" }],
    });
    expect(itemCustom.usedCloud).toBe(false);
    expect(itemCustom.excludedPaths).toEqual(["app:CustomSecretApp"]);

    const itemAppField = await pipeline.run({
      taskId: "gap7a-item-app-field",
      query: "Summarize notes",
      items: [{ id: "i3", sourceKind: "document", app: "Kee%50assXC", text: "safe" }],
    });
    expect(itemAppField.usedCloud).toBe(false);

    const itemAppsField = await pipeline.run({
      taskId: "gap7a-item-apps-field",
      query: "Summarize notes",
      items: [{ id: "i4", sourceKind: "document", apps: ["Custom%53ecretApp"], text: "safe" }],
    });
    expect(itemAppsField.usedCloud).toBe(false);

    const taskAppsPct = await pipeline.run({
      taskId: "gap7a-task-apps",
      query: "Summarize notes",
      taskApps: ["Kee%50assXC"],
    });
    expect(taskAppsPct.usedCloud).toBe(false);

    const taskCustomAppsPct = await pipeline.run({
      taskId: "gap7a-task-custom-apps",
      query: "Summarize notes",
      taskApps: ["Custom%53ecretApp"],
    });
    expect(taskCustomAppsPct.usedCloud).toBe(false);

    const taskTitlesPct = await pipeline.run({
      taskId: "gap7a-task-titles",
      query: "Summarize notes",
      taskTitles: ["Vault - Kee%50assXC"],
    });
    expect(taskTitlesPct.usedCloud).toBe(false);

    const useScreenPct = await pipeline.run({
      taskId: "gap7a-screen-pct",
      query: "Summarize notes",
      useScreen: true,
    });
    expect(useScreenPct.usedCloud).toBe(false);
    expect(useScreenPct.excludedPaths).toEqual(["app:keepass"]);
    expect(cloudCalls).toBe(0);

    // Benign negative control routes to cloud cleanly
    const benign = await pipeline.run({
      taskId: "gap7a-benign",
      query: "Summarize clean TypeScript modules",
      taskApps: ["vscode"],
      taskTitles: ["README.md - Visual Studio Code"],
      items: [{ id: "ok1", sourceKind: "document", app: "vscode", text: "Clean module summary" }],
    });
    expect(benign.usedCloud).toBe(true);
    expect(cloudCalls).toBe(1);
    expect(cloudPayloads[0]).toContain("Clean module summary");
  });
});
