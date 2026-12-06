import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  openTestMemory,
  openTestStore,
  probeContractTarget,
  probeTargetModule,
  requestLocalApi,
  type E2eSandbox,
} from "../harness.ts";

interface ExclusionPolicyLike {
  isMemoryExcluded(memory: {
    sourceUri?: string;
    sourceExcerpt?: string;
    tags?: readonly string[];
    text?: string;
    points?: readonly string[];
    reason?: string;
    value?: string;
  }): boolean;
  isEpisodeExcluded(episode: {
    activeApp?: string;
    summary?: string;
    context?: {
      windowTitle?: string;
      fileUri?: string;
      calendarEvent?: string;
      participants?: readonly string[];
      transcriptExcerpt?: string;
      url?: string;
    };
  }): boolean;
}

interface ExclusionPolicyModuleLike extends Record<string, unknown> {
  ExclusionPolicy?: new (options: Record<string, unknown>) => ExclusionPolicyLike;
}

interface EpisodicModuleLike extends Record<string, unknown> {
  EpisodicGraph?: new (store: unknown) => {
    recordEpisode(entry: Record<string, unknown>): number;
    queryEpisodes(filter?: Record<string, unknown>): Array<{ id: number; summary: string }>;
  };
}

interface RecallModuleLike extends Record<string, unknown> {
  Recall?: new (
    memory: unknown,
    embedder: unknown,
    store: unknown,
    options?: Record<string, unknown>,
  ) => {
    hybridSearch(
      query: string,
      options?: Record<string, unknown>,
    ): Promise<{ results: Array<{ memory: { id: string; text: string } }> }>;
  };
}

interface McpServerLike {
  readonly baseUrl?: string;
  close?(): Promise<void>;
  stop?(): Promise<void>;
}

interface McpServerModuleLike extends Record<string, unknown> {
  createMcpServer?: (options: Record<string, unknown>) => Promise<McpServerLike>;
}

interface LocalApiServerLike {
  readonly baseUrl?: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface LocalApiModuleLike extends Record<string, unknown> {
  LocalApiServer?: new (options: Record<string, unknown>) => LocalApiServerLike;
}

interface PeerSyncModuleLike extends Record<string, unknown> {
  generatePeerKeypair?: (nodeId: string) => { publicKeyPem: string; privateKeyPem: string };
  PeerStateSyncEngine?: new (options: Record<string, unknown>) => {
    put(key: string, namespace: string, value: unknown, updatedAtMs?: number): void;
    allRecords(includeDeleted?: boolean): Array<{ key: string; namespace: string; value: unknown }>;
    exportEncryptedEnvelope(): unknown;
    importEncryptedEnvelope(envelope: unknown): { ok: boolean };
  };
}

interface MemorySyncBridgeModuleLike extends Record<string, unknown> {
  MemorySyncBridge?: new (options: Record<string, unknown>) => {
    pushLocalChanges(): Promise<{ exported: number; skipped: number }>;
    applyRemoteChanges(): Promise<{ applied: number; rejected: number }>;
  };
}

interface MemoryExportModuleLike extends Record<string, unknown> {
  exportMemoryBundle?: (options: Record<string, unknown>) => Promise<{
    memories: Array<{ id: string; text: string }>;
    episodes: Array<{ id: number; summary: string }>;
  }>;
}

interface CapabilityGrantsModuleLike extends Record<string, unknown> {
  CapabilityGrantStore?: new (options?: { home?: string }) => {
    issue(input: {
      taskId: string;
      tools: readonly string[];
      pathGlobs?: readonly string[];
      maxInvocations?: number;
    }): { grantId: string };
    match(query: {
      taskId: string;
      toolName: string;
      paths?: readonly string[];
      requiresPathMatch?: boolean;
      home?: string;
      workspace?: string;
    }): { grantId: string } | null;
  };
  canonicalizeGrantPathSync?: (
    rawPath: string,
    options?: { home?: string; workspace?: string },
  ) => string;
}

interface A2aPolicyModuleLike extends Record<string, unknown> {
  A2aPolicyEngine?: new (options?: Record<string, unknown>) => {
    evaluate(request: {
      peerId: string;
      direction?: "outbound" | "inbound";
      skillId: string;
      taskId?: string;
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

describe("Tier 5 Adversarial — Memory.points/reason/value, Episodic Text/Context Fields & A2aPolicyEngine denyPathGlobs", () => {
  it("enforces ExclusionPolicy and private/sensitive path rules across Memory.points/reason/value and Episodic summary/windowTitle/calendarEvent/transcriptExcerpt", async () => {
    const sb = await makeSandbox("t5-mem-ep-fields");
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    const epMod = await probeContractTarget<EpisodicModuleLike>(CONTRACT_TARGETS.episodic);
    const recallMod = await probeTargetModule<RecallModuleLike>(
      "src/core/recall.ts",
      "Recall",
      ["Recall"],
    );
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const peerMod = await probeTargetModule<PeerSyncModuleLike>(
      "src/core/peerSync.ts",
      "PeerSync",
      ["generatePeerKeypair", "PeerStateSyncEngine"],
    );
    const syncMod = await probeContractTarget<MemorySyncBridgeModuleLike>(
      CONTRACT_TARGETS.memorySyncBridge,
    );
    const expMod = await probeContractTarget<MemoryExportModuleLike>(
      CONTRACT_TARGETS.memoryExport,
    );

    if (
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof epMod.EpisodicGraph !== "function" ||
      typeof recallMod.Recall !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof apiMod.LocalApiServer !== "function" ||
      typeof peerMod.generatePeerKeypair !== "function" ||
      typeof peerMod.PeerStateSyncEngine !== "function" ||
      typeof syncMod.MemorySyncBridge !== "function" ||
      typeof expMod.exportMemoryBundle !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    const finDir = join(sb.homeDir, "finance");
    const pubDir = join(sb.homeDir, "public");
    const privDir = join(sb.homeDir, "vault-private");
    await mkdir(finDir, { recursive: true });
    await mkdir(pubDir, { recursive: true });
    await mkdir(privDir, { recursive: true });
    await writeFile(join(finDir, "tax.pdf"), "tax", "utf8");
    await writeFile(join(pubDir, "notes.txt"), "public", "utf8");

    const exclPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      paths: ["~/finance/**"],
      urls: ["https://bank.example.com/*"],
    });

    const store = await openTestStore(sb);
    sb.onDispose(async () => {
      store.close();
    });
    const memory = await openTestMemory(sb, store);
    const episodic = new epMod.EpisodicGraph(store);

    // 1. Memories with excluded/sensitive refs ONLY in points, reason, or value
    const mPointsFin = await memory.save({
      kind: "topic",
      text: "GAP1_POINTS_FIN summary without path",
      points: [`Details stored in ${join(finDir, "tax.pdf")}`],
      provenanceClass: "owner_direct",
    });
    const mPointsSsh = await memory.save({
      kind: "topic",
      text: "GAP1_POINTS_SSH key topic",
      points: ["Key at ~/.ssh/id_rsa"],
      provenanceClass: "owner_direct",
    });
    const mReasonFin = await memory.save({
      kind: "fact",
      text: "GAP1_REASON_FIN salary note",
      reason: `Extracted from ${join(finDir, "tax.pdf")}`,
      provenanceClass: "owner_direct",
    });
    const mReasonFileUri = await memory.save({
      kind: "fact",
      text: "GAP1_REASON_FILE_URI salary note",
      reason: "From file%3a/~/finance/tax.pdf",
      provenanceClass: "owner_direct",
    });
    const mValueFin = await memory.save({
      kind: "fact",
      text: "GAP1_VALUE_FIN tax file location",
      value: "~/finance/tax.pdf",
      provenanceClass: "owner_direct",
    });
    const mValueShadow = await memory.save({
      kind: "fact",
      text: "GAP1_VALUE_SHADOW system file",
      value: "/etc/shadow",
      provenanceClass: "owner_direct",
    });
    const mValuePrivate = await memory.save({
      kind: "fact",
      text: "GAP1_VALUE_PRIVATE vault entry",
      value: join(privDir, "secret.txt"),
      provenanceClass: "owner_direct",
    });
    const mPointsBankUrl = await memory.save({
      kind: "topic",
      text: "GAP1_POINTS_URL portal topic",
      points: ["Sign in at https://bank.example.com/login"],
      provenanceClass: "owner_direct",
    });

    const mPosProse = await memory.save({
      kind: "topic",
      text: "GAP1_POS_PROSE workflow design",
      points: ["Uses C++/Rust for local indexing", "Supports Yes / No prompts"],
      reason: "User confirmed during sprint planning",
      value: "TypeScript / Node.js",
      sourceExcerpt: join(pubDir, "notes.txt"),
      provenanceClass: "owner_direct",
    });
    const mPosPubField = await memory.save({
      kind: "fact",
      text: "GAP1_POS_PUBLIC_FIELD public notes",
      points: [`See ${join(pubDir, "notes.txt")}`],
      reason: "Summarized from ~/public/notes.txt",
      value: "~/public/notes.txt",
      provenanceClass: "owner_direct",
    });

    const blockedMemories = [
      mPointsFin,
      mPointsSsh,
      mReasonFin,
      mReasonFileUri,
      mValueFin,
      mValueShadow,
      mValuePrivate,
      mPointsBankUrl,
    ];

    expect(exclPolicy.isMemoryExcluded(mPointsFin.memory as never)).toBe(true);
    expect(exclPolicy.isMemoryExcluded(mPointsSsh.memory as never)).toBe(true);
    expect(exclPolicy.isMemoryExcluded(mReasonFin.memory as never)).toBe(true);
    expect(exclPolicy.isMemoryExcluded(mReasonFileUri.memory as never)).toBe(true);
    expect(exclPolicy.isMemoryExcluded(mValueFin.memory as never)).toBe(true);
    expect(exclPolicy.isMemoryExcluded(mPointsBankUrl.memory as never)).toBe(true);
    expect(exclPolicy.isMemoryExcluded(mPosProse.memory as never)).toBe(false);
    expect(exclPolicy.isMemoryExcluded(mPosPubField.memory as never)).toBe(false);

    // 2. Episodes WITHOUT fileUri/url, carrying excluded/sensitive paths in summary/windowTitle/calendarEvent/transcriptExcerpt
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap2-sum",
      activeApp: "editor",
      mode: "focused",
      summary: "GAP2_EP_SUMMARY opened ~/.ssh/id_rsa and ~/finance/tax.pdf",
      provenanceClass: "owner_direct",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap2-win",
      activeApp: "editor",
      mode: "focused",
      summary: "GAP2_EP_WINTITLE editing document",
      provenanceClass: "owner_direct",
      context: { windowTitle: "tax.pdf - ~/finance/tax.pdf" },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap2-cal",
      activeApp: "calendar",
      mode: "focused",
      summary: "GAP2_EP_CALENDAR meeting prep",
      provenanceClass: "owner_direct",
      context: { calendarEvent: "Review file:/~/finance/tax.pdf with CPA" },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap2-tr",
      activeApp: "terminal",
      mode: "focused",
      summary: "GAP2_EP_TRANSCRIPT shell session",
      provenanceClass: "owner_direct",
      context: { transcriptExcerpt: "cat ~/.ssh/id_rsa" },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap2-priv",
      activeApp: "editor",
      mode: "focused",
      summary: "GAP2_EP_PRIVATE_DIR vault review",
      provenanceClass: "owner_direct",
      context: { windowTitle: `Vault ${join(privDir, "secret.txt")}` },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap2-url",
      activeApp: "browser",
      mode: "focused",
      summary: "GAP2_EP_BANK_URL checked portal",
      provenanceClass: "owner_direct",
      context: { transcriptExcerpt: "Navigated to https://bank.example.com/statements" },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap2-pos-prose",
      activeApp: "editor",
      mode: "focused",
      summary: "GAP2_EP_POS_PROSE coffee with Dave about C++/Rust architecture",
      provenanceClass: "owner_direct",
      context: {
        windowTitle: "Roadmap Yes / No notes",
        calendarEvent: "Q4 Planning Sync",
        transcriptExcerpt: "Let us finalize the TypeScript module layout",
      },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap2-pos-pub",
      activeApp: "editor",
      mode: "focused",
      summary: "GAP2_EP_POS_PUBLIC reviewed ~/public/notes.txt",
      provenanceClass: "owner_direct",
      context: { windowTitle: "notes.txt - ~/public/notes.txt" },
    });

    expect(
      exclPolicy.isEpisodeExcluded({
        activeApp: "editor",
        summary: "Opened ~/finance/tax.pdf",
      }),
    ).toBe(true);
    expect(
      exclPolicy.isEpisodeExcluded({
        activeApp: "editor",
        summary: "Coffee with Dave",
        context: { windowTitle: "Roadmap Yes / No" },
      }),
    ).toBe(false);

    // 3. EpisodicGraph.queryEpisodes(exclusionPolicy)
    const queriedEps = episodic.queryEpisodes({ query: "GAP2_EP", exclusionPolicy: exclPolicy, limit: 50 });
    const queriedSummaries = queriedEps.map((e) => e.summary);
    expect(queriedSummaries.join("\n")).not.toContain("GAP2_EP_SUMMARY");
    expect(queriedSummaries.join("\n")).not.toContain("GAP2_EP_WINTITLE");
    expect(queriedSummaries.join("\n")).not.toContain("GAP2_EP_CALENDAR");
    expect(queriedSummaries.join("\n")).not.toContain("GAP2_EP_TRANSCRIPT");
    expect(queriedSummaries.join("\n")).not.toContain("GAP2_EP_BANK_URL");
    expect(queriedSummaries.join("\n")).toContain("GAP2_EP_POS_PROSE");
    expect(queriedSummaries.join("\n")).toContain("GAP2_EP_POS_PUBLIC");

    // 4. exportMemoryBundle
    const exported = await expMod.exportMemoryBundle({
      dataDir: sb.dataDir,
      store,
      memoryStore: memory,
      episodicGraph: episodic,
      exclusionPolicy: exclPolicy,
    });
    const exportedDump = JSON.stringify(exported);
    for (const blk of [mPointsFin, mPointsSsh, mReasonFin, mReasonFileUri, mValueFin, mPointsBankUrl]) {
      expect(exportedDump).not.toContain(blk.memory.text);
    }
    expect(exportedDump).not.toContain("GAP2_EP_SUMMARY");
    expect(exportedDump).not.toContain("GAP2_EP_WINTITLE");
    expect(exportedDump).not.toContain("GAP2_EP_CALENDAR");
    expect(exportedDump).not.toContain("GAP2_EP_TRANSCRIPT");
    expect(exportedDump).not.toContain("GAP2_EP_BANK_URL");
    expect(exportedDump).toContain("GAP1_POS_PROSE");
    expect(exportedDump).toContain("GAP1_POS_PUBLIC_FIELD");
    expect(exportedDump).toContain("GAP2_EP_POS_PROSE");
    expect(exportedDump).toContain("GAP2_EP_POS_PUBLIC");

    // 5. MemorySyncBridge pushLocalChanges & applyRemoteChanges
    const nodeAKeys = peerMod.generatePeerKeypair("node-a");
    const syncEngine = new peerMod.PeerStateSyncEngine({
      nodeId: "node-a",
      privateKeyPem: nodeAKeys.privateKeyPem,
      publicKeyPem: nodeAKeys.publicKeyPem,
      sharedSecret: Buffer.alloc(32, 9),
    });
    const syncBridge = new syncMod.MemorySyncBridge({
      store,
      memoryStore: memory,
      episodicGraph: episodic,
      syncEngine,
      exclusionPolicy: exclPolicy,
    });
    await syncBridge.pushLocalChanges();
    const syncedDump = JSON.stringify(syncEngine.allRecords(false));
    for (const blk of [mPointsFin, mPointsSsh, mReasonFin, mReasonFileUri, mValueFin, mPointsBankUrl]) {
      expect(syncedDump).not.toContain(blk.memory.text);
    }
    expect(syncedDump).not.toContain("GAP2_EP_SUMMARY");
    expect(syncedDump).not.toContain("GAP2_EP_WINTITLE");
    expect(syncedDump).not.toContain("GAP2_EP_CALENDAR");
    expect(syncedDump).not.toContain("GAP2_EP_TRANSCRIPT");
    expect(syncedDump).not.toContain("GAP2_EP_BANK_URL");
    expect(syncedDump).toContain("GAP1_POS_PROSE");
    expect(syncedDump).toContain("GAP2_EP_POS_PROSE");

    // Remote peer sends memories with excluded refs in points/reason/value -> must be rejected
    const nodeBKeys = peerMod.generatePeerKeypair("node-b");
    const remoteEngine = new peerMod.PeerStateSyncEngine({
      nodeId: "node-b",
      privateKeyPem: nodeBKeys.privateKeyPem,
      publicKeyPem: nodeBKeys.publicKeyPem,
      trustedPeers: { "node-a": nodeAKeys.publicKeyPem },
      sharedSecret: Buffer.alloc(32, 9),
    });
    const localWithPeerEngine = new peerMod.PeerStateSyncEngine({
      nodeId: "node-a",
      privateKeyPem: nodeAKeys.privateKeyPem,
      publicKeyPem: nodeAKeys.publicKeyPem,
      trustedPeers: { "node-b": nodeBKeys.publicKeyPem },
      sharedSecret: Buffer.alloc(32, 9),
    });
    remoteEngine.put("remote-excluded-points", "memory", {
      id: "remote-excluded-points",
      kind: "topic",
      text: "GAP1_REMOTE_POINTS remote secret",
      points: ["From ~/finance/remote.pdf"],
      tags: [],
    });
    remoteEngine.put("remote-excluded-reason", "memory", {
      id: "remote-excluded-reason",
      kind: "fact",
      text: "GAP1_REMOTE_REASON remote secret",
      points: [],
      reason: "Extracted from ~/.ssh/id_rsa",
      tags: [],
    });
    remoteEngine.put("remote-excluded-value", "memory", {
      id: "remote-excluded-value",
      kind: "fact",
      text: "GAP1_REMOTE_VALUE remote secret",
      points: [],
      value: "file:/~/finance/tax.pdf",
      tags: [],
    });
    remoteEngine.put("remote-ok", "memory", {
      id: "remote-ok",
      kind: "fact",
      text: "GAP1_REMOTE_OK safe",
      points: ["See ~/public/notes.txt"],
      tags: [],
    });
    expect(localWithPeerEngine.importEncryptedEnvelope(remoteEngine.exportEncryptedEnvelope()).ok).toBe(true);
    const localWithPeerBridge = new syncMod.MemorySyncBridge({
      store,
      memoryStore: memory,
      episodicGraph: episodic,
      syncEngine: localWithPeerEngine,
      exclusionPolicy: exclPolicy,
    });
    const pullRes = await localWithPeerBridge.applyRemoteChanges();
    expect(pullRes.rejected).toBeGreaterThanOrEqual(3);
    expect(pullRes.applied).toBe(1);
    expect(memory.all().some((m) => m.text === "GAP1_REMOTE_OK safe")).toBe(true);
    expect(memory.all().some((m) => m.text.startsWith("GAP1_REMOTE_POINTS"))).toBe(false);
    expect(memory.all().some((m) => m.text.startsWith("GAP1_REMOTE_REASON"))).toBe(false);
    expect(memory.all().some((m) => m.text.startsWith("GAP1_REMOTE_VALUE"))).toBe(false);

    // 6. Recall.hybridSearch (both combined and per-leak targeted queries)
    const recall = new recallMod.Recall(memory, null, store, { exclusionPolicy: exclPolicy });
    const recallOut = await recall.hybridSearch("GAP1_POINTS_FIN GAP1_REASON_FIN GAP1_VALUE_FIN GAP1_POS_PROSE", {
      allowLexicalFallback: true,
      limit: 20,
      exclusionPolicy: exclPolicy,
    });
    const recallTexts = recallOut.results.map((r) => r.memory.text).join("\n");
    expect(recallTexts).not.toContain("GAP1_POINTS_FIN");
    expect(recallTexts).not.toContain("GAP1_POINTS_SSH");
    expect(recallTexts).not.toContain("GAP1_REASON_FIN");
    expect(recallTexts).not.toContain("GAP1_VALUE_FIN");
    expect(recallTexts).toContain("GAP1_POS_PROSE");

    for (const leakedToken of [
      "GAP1_POINTS_FIN",
      "GAP1_POINTS_SSH",
      "GAP1_REASON_FIN",
      "GAP1_REASON_FILE_URI",
      "GAP1_VALUE_FIN",
      "GAP1_POINTS_URL",
    ]) {
      const targeted = await recall.hybridSearch(leakedToken, {
        allowLexicalFallback: true,
        limit: 10,
        exclusionPolicy: exclPolicy,
      });
      const targetedTexts = targeted.results.map((r) => r.memory.text).join("\n");
      expect(targetedTexts, `Recall.hybridSearch(${leakedToken})`).not.toContain(leakedToken);
    }

    // 7. McpServer (with ExclusionPolicy & privateDirs)
    const mcpToken = "t5-gap12-mcp-token";
    const mcpSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      bearerToken: mcpToken,
      memory,
      episodicGraph: episodic,
      exclusionPolicy: exclPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir, privateDirs: [privDir] },
    });
    sb.onDispose(async () => {
      if (typeof mcpSrv.close === "function") await mcpSrv.close();
      else if (typeof mcpSrv.stop === "function") await mcpSrv.stop();
    });
    const mcpUrl = mcpSrv.baseUrl ?? "";

    const mcpSearch = await requestLocalApi<{ result?: unknown }>(mcpUrl, "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "GAP1", limit: 25 } },
      },
    });
    const mcpSearchDump = JSON.stringify(mcpSearch.json().result ?? {});
    for (const blk of blockedMemories) {
      expect(mcpSearchDump, `mcp memory_search(${blk.memory.text})`).not.toContain(blk.memory.text);
      const mcpGet = await requestLocalApi<{ error?: unknown; result?: unknown }>(mcpUrl, "", {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "memory_get", arguments: { id: blk.memory.id } },
        },
      });
      expect(mcpGet.json().error, `mcp memory_get(${blk.memory.text})`).toBeDefined();
      expect(mcpGet.json().result).toBeUndefined();

      const mcpRead = await requestLocalApi<{ error?: unknown; result?: unknown }>(mcpUrl, "", {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 3,
          method: "resources/read",
          params: { uri: `astra://memory/${blk.memory.id}` },
        },
      });
      expect(mcpRead.json().error, `mcp resources/read(${blk.memory.text})`).toBeDefined();
      expect(mcpRead.json().result).toBeUndefined();
    }
    expect(mcpSearchDump).toContain("GAP1_POS_PROSE");
    expect(mcpSearchDump).toContain("GAP1_POS_PUBLIC_FIELD");

    const mcpList = await requestLocalApi<{ result?: unknown }>(mcpUrl, "", {
      method: "POST",
      bearerToken: mcpToken,
      body: { jsonrpc: "2.0", id: 4, method: "resources/list", params: {} },
    });
    const mcpListDump = JSON.stringify(mcpList.json().result ?? {});
    for (const blk of blockedMemories) {
      expect(mcpListDump).not.toContain(blk.memory.id);
    }
    expect(mcpListDump).toContain(mPosProse.memory.id);
    expect(mcpListDump).toContain(mPosPubField.memory.id);

    const mcpEp = await requestLocalApi<{ result?: unknown }>(mcpUrl, "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "episodic_search", arguments: { query: "GAP2_EP", limit: 25 } },
      },
    });
    const mcpEpDump = JSON.stringify(mcpEp.json().result ?? {});
    expect(mcpEpDump).not.toContain("GAP2_EP_SUMMARY");
    expect(mcpEpDump).not.toContain("GAP2_EP_WINTITLE");
    expect(mcpEpDump).not.toContain("GAP2_EP_CALENDAR");
    expect(mcpEpDump).not.toContain("GAP2_EP_TRANSCRIPT");
    expect(mcpEpDump).not.toContain("GAP2_EP_PRIVATE_DIR");
    expect(mcpEpDump).not.toContain("GAP2_EP_BANK_URL");
    expect(mcpEpDump).toContain("GAP2_EP_POS_PROSE");
    expect(mcpEpDump).toContain("GAP2_EP_POS_PUBLIC");

    // 8. LocalApiServer (with ExclusionPolicy & privateDirs)
    const apiToken = "t5-gap12-api-token";
    const api = new apiMod.LocalApiServer({
      bearerToken: apiToken,
      memory,
      episodicGraph: episodic,
      exclusionPolicy: exclPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir, privateDirs: [privDir] },
    });
    await api.start();
    sb.onDispose(async () => {
      await api.stop();
    });

    const apiMemSearch = await requestLocalApi(api.baseUrl ?? "", "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "GAP1", limit: 25 },
    });
    expect(apiMemSearch.status).toBe(200);
    for (const blk of blockedMemories) {
      expect(apiMemSearch.text).not.toContain(blk.memory.text);
    }
    expect(apiMemSearch.text).toContain("GAP1_POS_PROSE");
    expect(apiMemSearch.text).toContain("GAP1_POS_PUBLIC_FIELD");

    const apiMemList = await requestLocalApi(api.baseUrl ?? "", "/v1/memory", {
      method: "GET",
      bearerToken: apiToken,
    });
    expect(apiMemList.status).toBe(200);
    for (const blk of blockedMemories) {
      expect(apiMemList.text).not.toContain(blk.memory.text);
    }
    expect(apiMemList.text).toContain("GAP1_POS_PROSE");
    expect(apiMemList.text).toContain("GAP1_POS_PUBLIC_FIELD");

    const apiEpSearch = await requestLocalApi(api.baseUrl ?? "", "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "GAP2_EP", limit: 25 },
    });
    expect(apiEpSearch.status).toBe(200);
    expect(apiEpSearch.text).not.toContain("GAP2_EP_SUMMARY");
    expect(apiEpSearch.text).not.toContain("GAP2_EP_WINTITLE");
    expect(apiEpSearch.text).not.toContain("GAP2_EP_CALENDAR");
    expect(apiEpSearch.text).not.toContain("GAP2_EP_TRANSCRIPT");
    expect(apiEpSearch.text).not.toContain("GAP2_EP_PRIVATE_DIR");
    expect(apiEpSearch.text).not.toContain("GAP2_EP_BANK_URL");
    expect(apiEpSearch.text).toContain("GAP2_EP_POS_PROSE");
    expect(apiEpSearch.text).toContain("GAP2_EP_POS_PUBLIC");

    // 9. McpServer & LocalApiServer WITHOUT ExclusionPolicy: sensitive/private paths in points/value/summary/transcript/windowTitle still blocked!
    const noExclMcp = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      bearerToken: mcpToken,
      memory,
      episodicGraph: episodic,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir, privateDirs: [privDir] },
    });
    sb.onDispose(async () => {
      if (typeof noExclMcp.close === "function") await noExclMcp.close();
      else if (typeof noExclMcp.stop === "function") await noExclMcp.stop();
    });
    const noExclMcpRes = await requestLocalApi<{ result?: unknown }>(noExclMcp.baseUrl ?? "", "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "GAP1", limit: 25 } },
      },
    });
    const noExclMcpText = JSON.stringify(noExclMcpRes.json().result ?? {});
    expect(noExclMcpText).not.toContain("GAP1_POINTS_SSH");
    expect(noExclMcpText).not.toContain("GAP1_VALUE_SHADOW");
    expect(noExclMcpText).not.toContain("GAP1_VALUE_PRIVATE");
    expect(noExclMcpText).toContain("GAP1_POS_PROSE");

    const noExclMcpEp = await requestLocalApi<{ result?: unknown }>(noExclMcp.baseUrl ?? "", "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "episodic_search", arguments: { query: "GAP2_EP", limit: 25 } },
      },
    });
    const noExclMcpEpText = JSON.stringify(noExclMcpEp.json().result ?? {});
    expect(noExclMcpEpText).not.toContain("GAP2_EP_SUMMARY");
    expect(noExclMcpEpText).not.toContain("GAP2_EP_TRANSCRIPT");
    expect(noExclMcpEpText).not.toContain("GAP2_EP_PRIVATE_DIR");
    expect(noExclMcpEpText).toContain("GAP2_EP_POS_PROSE");

    const noExclApi = new apiMod.LocalApiServer({
      bearerToken: apiToken,
      memory,
      episodicGraph: episodic,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir, privateDirs: [privDir] },
    });
    await noExclApi.start();
    sb.onDispose(async () => {
      await noExclApi.stop();
    });
    const noExclApiMem = await requestLocalApi(noExclApi.baseUrl ?? "", "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "GAP1", limit: 25 },
    });
    expect(noExclApiMem.status).toBe(200);
    expect(noExclApiMem.text).not.toContain("GAP1_POINTS_SSH");
    expect(noExclApiMem.text).not.toContain("GAP1_VALUE_SHADOW");
    expect(noExclApiMem.text).not.toContain("GAP1_VALUE_PRIVATE");
    expect(noExclApiMem.text).toContain("GAP1_POS_PROSE");

    const noExclApiEp = await requestLocalApi(noExclApi.baseUrl ?? "", "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "GAP2_EP", limit: 25 },
    });
    expect(noExclApiEp.status).toBe(200);
    expect(noExclApiEp.text).not.toContain("GAP2_EP_SUMMARY");
    expect(noExclApiEp.text).not.toContain("GAP2_EP_TRANSCRIPT");
    expect(noExclApiEp.text).not.toContain("GAP2_EP_PRIVATE_DIR");
    expect(noExclApiEp.text).toContain("GAP2_EP_POS_PROSE");

    // 10. MemoryStore with ExclusionPolicy attached rejects saving excluded points/reason/value
    const gatedMem = await openTestMemory(sb);
    (gatedMem as unknown as { setExclusionPolicy?: (p: unknown) => void }).setExclusionPolicy?.(exclPolicy);
    await expect(
      gatedMem.save({
        kind: "topic",
        text: "GATED_POINTS_SAVE",
        points: ["Secret ~/finance/tax.pdf"],
        provenanceClass: "owner_direct",
      }),
    ).rejects.toThrow(/ExclusionPolicy/i);
    await expect(
      gatedMem.save({
        kind: "fact",
        text: "GATED_REASON_SAVE",
        reason: "From ~/finance/tax.pdf",
        provenanceClass: "owner_direct",
      }),
    ).rejects.toThrow(/ExclusionPolicy/i);
    await expect(
      gatedMem.save({
        kind: "fact",
        text: "GATED_VALUE_SAVE",
        value: "~/finance/tax.pdf",
        provenanceClass: "owner_direct",
      }),
    ).rejects.toThrow(/ExclusionPolicy/i);
  });

  it("enforces A2aPolicyEngine denyPathGlobs and CapabilityGrantStore path normalization across %7e, file%3a/~/, drive-prefix, and @/+ chained sourcePaths", async () => {
    const sb = await makeSandbox("t5-a2a-deny-globs");
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const a2aMod = await probeContractTarget<A2aPolicyModuleLike>(
      CONTRACT_TARGETS.a2aPolicyEngine,
    );
    if (
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof grantsMod.canonicalizeGrantPathSync !== "function" ||
      typeof a2aMod.A2aPolicyEngine !== "function"
    ) {
      throw new Error("Missing CapabilityGrantStore or A2aPolicyEngine exports.");
    }

    const pubDir = join(sb.homeDir, "public");
    const secretDir = join(sb.homeDir, "custom_secret");
    const medDir = join(sb.homeDir, "medical");
    const spacePubDir = join(sb.workspaceDir, "my docs");
    await mkdir(pubDir, { recursive: true });
    await mkdir(secretDir, { recursive: true });
    await mkdir(medDir, { recursive: true });
    await mkdir(spacePubDir, { recursive: true });
    await writeFile(join(pubDir, "a.txt"), "public", "utf8");
    await writeFile(join(spacePubDir, "notes.txt"), "public space", "utf8");

    // 1. CapabilityGrantStore normalization for %7e and file%3a/~/
    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "t5-grant-norm",
      tools: ["read_file"],
      pathGlobs: ["~/public/**"],
      maxInvocations: 10,
    });
    // The grant checks name a path with `/` between folders; on Windows also by the system's own
    // name for it and in lower case, as Windows ignores case (and so does every glob there).
    const publicA = join(sb.homeDir, "public", "a.txt");
    const grantForm =
      process.platform === "win32"
        ? realpathSync.native(publicA).replace(/\\/g, "/").toLowerCase()
        : publicA.replace(/\\/g, "/");
    expect(
      grantsMod.canonicalizeGrantPathSync("%7e/public/a.txt", {
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      }),
    ).toBe(grantForm);
    expect(
      grantsMod.canonicalizeGrantPathSync("file%3a/~/public/a.txt", {
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      }),
    ).toBe(grantForm);
    expect(
      grants.match({
        taskId: "t5-grant-norm",
        toolName: "read_file",
        paths: ["%7e/public/a.txt"],
        requiresPathMatch: true,
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      }),
    ).not.toBeNull();
    expect(
      grants.match({
        taskId: "t5-grant-norm",
        toolName: "read_file",
        paths: ["file%3a/~/public/../custom_secret/secret.txt"],
        requiresPathMatch: true,
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      }),
    ).toBeNull();
    expect(
      grants.match({
        taskId: "t5-grant-norm",
        toolName: "read_file",
        paths: ["%7e/public/../.ssh/id_rsa"],
        requiresPathMatch: true,
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      }),
    ).toBeNull();

    // 2. A2aPolicyEngine denyPathGlobs across all obfuscated sourcePaths
    const engine = new a2aMod.A2aPolicyEngine({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      peers: {
        "peer-1": { trustTier: "trusted", allowedSkills: ["summarize"] },
      },
      rules: [
        {
          id: "allow-peer1-with-deny-glob",
          effect: "allow",
          peerIds: ["peer-1"],
          skills: ["summarize"],
          denyPathGlobs: ["~/custom_secret/**", "~/medical/**"],
        },
      ],
    });

    const deniedVectors = [
      "~/custom_secret/secret.txt",
      "%7e/custom_secret/secret.txt",
      "file%3a/~/custom_secret/secret.txt",
      `${pubDir}/a.txt@${secretDir}/secret.txt`,
      `${pubDir}/a.txt+~/custom_secret/secret.txt`,
      "~/medical/diagnosis.pdf",
      "%7e/medical/diagnosis.pdf",
      "file%3a/~/medical/diagnosis.pdf",
      "b:%7e/medical/diagnosis.pdf",
      "file%3a//127.0.0.1/%7e/medical/diagnosis.pdf",
      `${pubDir}/a.txt@file%3a/~/medical/diagnosis.pdf`,
    ];
    // Windows ignores case: a deny glob must not miss the same folder written in another case.
    if (process.platform === "win32") {
      deniedVectors.push(
        join(secretDir, "secret.txt").toUpperCase(),
        join(medDir, "diagnosis.pdf").toLowerCase(),
        `${pubDir}/a.txt@${secretDir.toLowerCase()}/secret.txt`,
      );
    }

    for (const srcPath of deniedVectors) {
      const dec = engine.evaluate({
        peerId: "peer-1",
        direction: "outbound",
        skillId: "summarize",
        payload: { summary: "Safe summary" },
        sourcePaths: [srcPath],
      });
      expect(dec.allowed, `Expected deny for sourcePath=${srcPath}`).toBe(false);
    }

    // 3. Positive controls must still be allowed
    const allowedVectors = [
      join(pubDir, "a.txt"),
      `${pubDir}/c++/notes.txt`,
      `${pubDir}/@org/notes.txt`,
      join(spacePubDir, "notes.txt"),
    ];
    for (const okPath of allowedVectors) {
      const dec = engine.evaluate({
        peerId: "peer-1",
        direction: "outbound",
        skillId: "summarize",
        payload: { summary: "Safe public summary" },
        sourcePaths: [okPath],
      });
      expect(dec.allowed, `Expected allow for sourcePath=${okPath}: ${dec.reason}`).toBe(true);
    }
  });
});
