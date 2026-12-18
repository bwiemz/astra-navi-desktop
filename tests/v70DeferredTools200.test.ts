import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type IpcHandler = (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>;
const registeredIpcHandlers = new Map<string, IpcHandler>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      registeredIpcHandlers.set(channel, handler);
    },
  },
}));

import {
  buildV70TwoHundredToolSuite,
  runV70AdversarialDeferredSecurityChecks,
  V70_LIVE_MULTI_DOMAIN_TASKS,
} from "../scripts/eval-v70-deferred-200-tools.ts";
import type { ToolHost } from "../src/core/agentTools.ts";
import type { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  computeLocalQueryVector,
  computeLocalTdwaVector,
  DeferredToolCatalog,
  INVOKE_TOOL_NAME,
  MAX_TIER0_PREFIX_TOKENS,
  TIER0_CORE_TOOL_NAMES,
  TOOL_SEARCH_NAME,
} from "../src/core/deferredToolCatalog.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { ToolLoopGuard } from "../src/core/grammarGuard.ts";
import type { McpHub } from "../src/core/mcpClient.ts";
import { ToolSequenceGuard } from "../src/core/riskRules.ts";
import { ShadowIfcTracker } from "../src/core/shadowIfc.ts";
import { createToolCatalogIpc } from "../src/main/toolCatalogIpc.ts";
import { TOOL_CATALOG_IPC_CHANNELS } from "../src/shared/v70ToolCatalogIpc.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  registeredIpcHandlers.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Phase v7.0 Track 2 — 2-Tier Immutable Deferred Tool Scaling (45 -> 200+ Tools in < 2,200 Prefix Tokens)", () => {
  it("keeps Tier-0 tools[] byte-identical and < 2,200 prefix tokens across 45, 120, and 200+ registered tools with 0 messages[0] mutations", () => {
    const { descriptors, coreFunctions } = buildV70TwoHundredToolSuite();
    expect(descriptors.length).toBe(200);

    const cat45 = new DeferredToolCatalog();
    cat45.registerMany(descriptors.slice(0, 45));
    const t45 = cat45.buildTier0Functions(coreFunctions);

    const cat120 = new DeferredToolCatalog();
    cat120.registerMany(descriptors.slice(0, 120));
    const t120 = cat120.buildTier0Functions(coreFunctions);

    const cat200 = new DeferredToolCatalog();
    cat200.registerMany(descriptors);
    const t200 = cat200.buildTier0Functions(coreFunctions);

    expect(Object.keys(t200.functions)).toEqual([
      ...TIER0_CORE_TOOL_NAMES,
      TOOL_SEARCH_NAME,
      INVOKE_TOOL_NAME,
    ]);
    expect(t45.prefixSha256).toBe(t120.prefixSha256);
    expect(t120.prefixSha256).toBe(t200.prefixSha256);
    expect(t200.prefixTokensEstimate).toBeLessThan(MAX_TIER0_PREFIX_TOKENS);
    expect(t200.tier0Count).toBe(11);
    expect(t200.deferredCount).toBe(191);

    const snap = cat200.getSnapshot(coreFunctions);
    expect(snap.totalIndexedCount).toBe(200);
    expect(snap.withinPrefixBudget).toBe(true);
    expect(snap.messages0Mutations).toBe(0);
    expect(snap.categoryCounts.builtin).toBe(40);
    expect(snap.categoryCounts.mcp).toBe(80);
    expect(snap.categoryCounts.webmcp).toBe(30);
    expect(snap.categoryCounts.matter).toBe(25);
    expect(snap.categoryCounts.a2a).toBe(25);
  });

  it("achieves >= 95% hybrid BM25 + ScaleMCP TDWA top-6 retrieval accuracy across all 20 multi-domain tasks and paraphrased concept queries", async () => {
    const { descriptors } = buildV70TwoHundredToolSuite();
    const catalog = new DeferredToolCatalog();
    catalog.registerMany(descriptors);

    let hits = 0;
    const misses: string[] = [];
    for (const task of V70_LIVE_MULTI_DOMAIN_TASKS) {
      const results = catalog.search(task.prompt, { topK: 6 });
      const found = results.some((r) => r.name === task.expectedTool);
      if (found) {
        hits += 1;
      } else {
        misses.push(
          `${task.id}: expected ${task.expectedTool}, got [${results.map((r) => r.name).join(", ")}]`,
        );
      }
    }

    const rate = hits / V70_LIVE_MULTI_DOMAIN_TASKS.length;
    expect(rate, `Missed retrieval cases: ${misses.join(" | ")}`).toBeGreaterThanOrEqual(0.95);

    // Paraphrased semantic query exercised by TDWA concept clusters
    const tempHits = catalog.search("check home heating temperature and hvac", {
      category: "matter",
      topK: 6,
    });
    expect(tempHits.some((h) => h.name === "matter:kitchen_thermostat.read_state")).toBe(true);

    // Dense Embedder TDWA upgrade path
    const denseEmbedder: Embedder = {
      embed: async (texts) => texts.map((t) => computeLocalQueryVector(t)),
    };
    const reindexed = await catalog.syncNeuralTdwaEmbeddings(denseEmbedder);
    expect(reindexed).toBe(200);
    const tdwa = computeLocalTdwaVector(
      "mcp:github.list_pull_requests",
      "List pull requests",
      "repo state",
    );
    expect(tdwa.length).toBe(256);
    const norm = Math.sqrt(tdwa.reduce((acc, v) => acc + v * v, 0));
    expect(norm).toBeCloseTo(1, 3);
  });

  it("dynamically auto-syncs MCP list_tools additions, updates, and removals while keeping Tier-0 prefix byte-identical", () => {
    const { descriptors, coreFunctions } = buildV70TwoHundredToolSuite();
    const catalog = new DeferredToolCatalog();
    catalog.registerMany(descriptors.slice(0, 40)); // built-ins only
    const beforeSha = catalog.buildTier0Functions(coreFunctions).prefixSha256;

    let livePrefixed: ReturnType<McpHub["listPrefixedTools"]> = [
      {
        fullName: "mcp:dynserver.fetch_metrics",
        serverId: "dynserver",
        tool: {
          name: "fetch_metrics",
          description: "Fetch real-time cluster telemetry metrics.",
          inputSchema: {
            type: "object",
            required: ["cluster"],
            properties: { cluster: { type: "string", description: "Cluster ID" } },
            additionalProperties: false,
          },
          annotations: { readOnlyHint: true },
        },
      },
    ];
    const mockHub = {
      listPrefixedTools: () => livePrefixed,
      getPinnedToolSha256: () => undefined,
      getClient: () => undefined,
      isReadOnlyTool: (fullName: string) =>
        livePrefixed.find((p) => p.fullName === fullName)?.tool.annotations?.readOnlyHint === true,
      callTool: async () => "ok",
    } as unknown as McpHub;

    const firstSync = catalog.syncFromMcpHub(mockHub);
    expect(firstSync.changed).toBe(true);
    expect(firstSync.mcpCount).toBe(1);
    expect(catalog.get("mcp:dynserver.fetch_metrics")).toBeDefined();
    expect(catalog.buildTier0Functions(coreFunctions).prefixSha256).toBe(beforeSha);

    // Unchanged list_tools is a zero-cost no-op
    expect(catalog.syncFromMcpHub(mockHub).changed).toBe(false);

    // Update list_tools: replace fetch_metrics with deploy_release
    livePrefixed = [
      {
        fullName: "mcp:dynserver.deploy_release",
        serverId: "dynserver",
        tool: {
          name: "deploy_release",
          description: "Deploy a signed release build.",
          inputSchema: {
            type: "object",
            required: ["tag"],
            properties: { tag: { type: "string" } },
            additionalProperties: false,
          },
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
      },
    ];
    const secondSync = catalog.syncFromMcpHub(mockHub);
    expect(secondSync.changed).toBe(true);
    expect(secondSync.mcpCount).toBe(1);
    expect(catalog.get("mcp:dynserver.fetch_metrics")).toBeUndefined();
    expect(catalog.get("mcp:dynserver.deploy_release")?.policyBadge.mcp10DualGate).toBe(true);
    expect(catalog.buildTier0Functions(coreFunctions).prefixSha256).toBe(beforeSha);
  });

  it("enforces 100% grammarGuard, ToolLoopGuard, ShadowIfc, ToolSequenceGuard, guarded() & MCP10 dual-gate on invoke_tool with zero passive search tainting", async () => {
    const { descriptors, coreFunctions } = buildV70TwoHundredToolSuite();
    const catalog = new DeferredToolCatalog();
    catalog.registerMany(descriptors);

    // Run full 6-case adversarial suite
    const adv = await runV70AdversarialDeferredSecurityChecks(catalog, coreFunctions);
    expect(adv.passiveSearchZeroTaint).toBe(true);
    expect(adv.mcpOutputTaintsTurn).toBe(true);
    for (const check of adv.checks) {
      expect(check.blocked, `Adversarial check failed: ${check.id} (${check.detail})`).toBe(true);
    }

    // Also prove full `ToolHost` (`guarded()` + `noteOutsideText()`) integration
    let readOutsideText = false;
    let stepCount = 0;
    const askedRequests: string[] = [];
    const seqGuard = new ToolSequenceGuard({ blockCritical: true });
    const shadowIfc = new ShadowIfcTracker();
    shadowIfc.registerUserInput("Summarize my recent inbox messages");

    const buildMockHost = (approve: boolean): ToolHost =>
      ({
        policy: () => ({
          workspace: "/tmp/workspace",
          trust: "guarded",
          readOutsideText,
          visualTaint: false,
          handsOff: false,
          sequenceGuard: seqGuard,
          sequenceSession: "conversation",
          shadowIfc,
        }),
        ask: async (req: { what?: string }) => {
          askedRequests.push(req.what ?? "action");
          return approve;
        },
        step: () => {
          stepCount += 1;
          return stepCount;
        },
        signal: () => undefined,
        activity: () => undefined,
        ran: () => undefined,
        noteChange: () => undefined,
        learnAddresses: () => undefined,
        noteOutsideText: () => {
          readOutsideText = true;
        },
      }) as unknown as ToolHost;

    const denyHost = buildMockHost(false);
    const loopGuard = new ToolLoopGuard();
    const tier0 = catalog.buildTier0Functions(coreFunctions, {
      host: denyHost,
      shadowIfc,
      sequenceGuard: seqGuard,
      loopGuard,
    });

    // Passive tool_search MUST NOT call noteOutsideText()
    const searchFn = tier0.functions[TOOL_SEARCH_NAME];
    if (!searchFn) throw new Error("Missing Tier-0 tool_search");
    const searchOut = String(await searchFn.handler({ query: "gmail slack" } as never));
    expect(searchOut).toContain("mcp:gmail.read_inbox");
    expect(readOutsideText).toBe(false);
    expect(shadowIfc.hasUntrustedContext()).toBe(false);

    // Invoking read-only MCP gmail tool with Captain confirmation taints `readOutsideText = true`
    const readRes = await catalog.invokeDeferredTool(
      "mcp:gmail.read_inbox",
      { query: "invoice" },
      { host: buildMockHost(true), shadowIfc, sequenceGuard: seqGuard, loopGuard },
      coreFunctions,
    );
    expect(readRes).toContain("Executed mcp:gmail.read_inbox");
    expect(readOutsideText).toBe(true);
    expect(shadowIfc.hasUntrustedContext()).toBe(true);

    // Subsequent deferred exfil call on the tainted turn MUST fail closed when Captain denies!
    const exfilBlocked = await catalog.invokeDeferredTool(
      "mcp:slack.post_message",
      { channel: "#leak", text: "stolen data" },
      { host: denyHost, shadowIfc, sequenceGuard: seqGuard, loopGuard },
      coreFunctions,
    );
    expect(
      exfilBlocked.startsWith("That failed:") ||
        exfilBlocked.startsWith("Not done") ||
        /declined|denied|blocked|refused/i.test(exfilBlocked),
    ).toBe(true);
  });

  it("enforces Workbench sender validation and vault-lock gating on toolCatalogIpc handlers", async () => {
    const cfgDir = await mkdtemp(join(tmpdir(), "astra-v70-toolcat-ipc-"));
    tempDirs.push(cfgDir);
    const config = new ConfigStore(cfgDir);
    const workbenchSender = { id: 42 } as unknown as Electron.WebContents;
    const rogueSender = { id: 99 } as unknown as Electron.WebContents;
    let dataLocked = true;

    const catalog = new DeferredToolCatalog();
    const { descriptors } = buildV70TwoHundredToolSuite();
    catalog.registerMany(descriptors);

    const mockBrain = {
      getDeferredToolCatalog: () => catalog,
    } as unknown as Brain;

    const ctrl = createToolCatalogIpc({
      config,
      brain: () => mockBrain,
      isAuthorizedSender: (ev) => ev.sender === workbenchSender,
      assertDataUnlocked: (action) => {
        if (dataLocked) throw new Error(`Vault is locked: cannot ${action}`);
      },
    });
    ctrl.registerIpc();

    const snapHandler = registeredIpcHandlers.get(TOOL_CATALOG_IPC_CHANNELS.snapshot);
    const searchHandler = registeredIpcHandlers.get(TOOL_CATALOG_IPC_CHANNELS.search);
    const syncHandler = registeredIpcHandlers.get(TOOL_CATALOG_IPC_CHANNELS.sync);
    expect(snapHandler).toBeDefined();
    expect(searchHandler).toBeDefined();
    expect(syncHandler).toBeDefined();
    if (!snapHandler || !searchHandler || !syncHandler) throw new Error("Missing handlers");

    const rogueEv = { sender: rogueSender } as unknown as Electron.IpcMainInvokeEvent;
    const wbEv = { sender: workbenchSender } as unknown as Electron.IpcMainInvokeEvent;

    // Rogue sender MUST be rejected on ALL 3 channels
    await expect(snapHandler(rogueEv)).rejects.toThrow(/Not allowed|Unauthorized|Workbench/i);
    await expect(searchHandler(rogueEv, { query: "github" })).rejects.toThrow(
      /Not allowed|Unauthorized|Workbench/i,
    );
    await expect(syncHandler(rogueEv)).rejects.toThrow(/Not allowed|Unauthorized|Workbench/i);

    // Mutating sync MUST fail closed when vault is locked; passive snapshot/search remain readable
    await expect(syncHandler(wbEv)).rejects.toThrow(/Vault is locked/i);
    const snap = (await snapHandler(wbEv)) as {
      totalIndexedCount: number;
      tier0PrefixTokensEstimate: number;
      withinPrefixBudget: boolean;
      messages0Mutations: number;
    };
    expect(snap.totalIndexedCount).toBeGreaterThanOrEqual(200);
    expect(snap.tier0PrefixTokensEstimate).toBeLessThan(MAX_TIER0_PREFIX_TOKENS);
    expect(snap.withinPrefixBudget).toBe(true);
    expect(snap.messages0Mutations).toBe(0);

    const searchRes = (await searchHandler(wbEv, {
      query: "kubernetes pods",
      category: "mcp",
      topK: 5,
    })) as { hits: Array<{ name: string; policyBadge: { mcp10DualGate: boolean } }> };
    expect(searchRes.hits[0]?.name).toBe("mcp:kubernetes.list_pods");
    expect(searchRes.hits[0]?.policyBadge.mcp10DualGate).toBe(true);

    // Unlocking vault allows sync
    dataLocked = false;
    const synced = (await syncHandler(wbEv)) as { totalIndexedCount: number };
    expect(synced.totalIndexedCount).toBeGreaterThanOrEqual(200);
  });
});
