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

interface CapabilityGrantsModuleLike extends Record<string, unknown> {
  CapabilityGrantStore?: new (options?: { home?: string }) => {
    issue(input: {
      taskId: string;
      principal?: string;
      tools: readonly string[];
      pathGlobs?: readonly string[];
      maxInvocations?: number;
    }): { grantId: string };
  };
}

interface ExclusionPolicyLike {
  isExcluded(target: { app?: string; url?: string; path?: string }): boolean;
  isMemoryExcluded(memory: {
    sourceUri?: string;
    sourceExcerpt?: string;
    tags?: readonly string[];
    text?: string;
  }): boolean;
}

interface ExclusionPolicyModuleLike extends Record<string, unknown> {
  ExclusionPolicy?: new (options: Record<string, unknown>) => ExclusionPolicyLike;
}

interface DataRoutingModuleLike extends Record<string, unknown> {
  DataRoutingPolicy?: new (options?: Record<string, unknown>) => {
    evaluate(input: {
      paths?: readonly string[];
      targetLocality: string;
    }): { allowed: boolean; mode: string };
    evaluateAsync(input: {
      paths?: readonly string[];
      targetLocality: string;
    }): Promise<{ allowed: boolean; mode: string }>;
  };
}

interface CrossDeviceModuleLike extends Record<string, unknown> {
  CrossDeviceDispatcher?: new (deps?: Record<string, unknown>) => {
    dispatchCommand(req: {
      command: string;
      params?: Record<string, unknown>;
    }): Promise<{ ok: boolean }>;
  };
  CrossDevicePolicyError?: new (message: string) => Error;
}

interface EpisodicModuleLike extends Record<string, unknown> {
  EpisodicGraph?: new (store: unknown) => {
    recordEpisode(entry: Record<string, unknown>): number;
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
    allRecords(includeDeleted?: boolean): Array<{ key: string; namespace: string; value: unknown }>;
  };
}

interface MemorySyncBridgeModuleLike extends Record<string, unknown> {
  MemorySyncBridge?: new (options: Record<string, unknown>) => {
    pushLocalChanges(): Promise<{ exported: number; skipped: number }>;
  };
}

interface MemoryExportModuleLike extends Record<string, unknown> {
  exportMemoryBundle?: (options: Record<string, unknown>) => Promise<{
    memories: Array<{ id: string; text: string }>;
    episodes: Array<{ id: number; summary: string }>;
  }>;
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

describe("Tier 5 Adversarial — McpServer @/+ pathGlobs, file:/~/ Home URIs & Memory Text Isolation", () => {
  it("blocks @/+ cross-path chaining across pathGlobs (memory_search, memory_get, resources/*, episodic_search) and normalizes file:/~/, file://localhost/~/, and b:~/ across all surfaces", async () => {
    const sb = await makeSandbox("t5-mcp-uri-tilde");
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    const routingMod = await probeContractTarget<DataRoutingModuleLike>(
      CONTRACT_TARGETS.dataRoutingPolicy,
    );
    const cdMod = await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const epMod = await probeContractTarget<EpisodicModuleLike>(CONTRACT_TARGETS.episodic);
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
      typeof routingMod.DataRoutingPolicy !== "function" ||
      typeof cdMod.CrossDeviceDispatcher !== "function" ||
      typeof cdMod.CrossDevicePolicyError !== "function" ||
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof epMod.EpisodicGraph !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof apiMod.LocalApiServer !== "function" ||
      typeof peerMod.generatePeerKeypair !== "function" ||
      typeof peerMod.PeerStateSyncEngine !== "function" ||
      typeof syncMod.MemorySyncBridge !== "function" ||
      typeof expMod.exportMemoryBundle !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    const pubDir = join(sb.homeDir, "public");
    const medDir = join(sb.homeDir, "medical");
    const finDir = join(sb.homeDir, "finance");
    await mkdir(pubDir, { recursive: true });
    await mkdir(medDir, { recursive: true });
    await mkdir(finDir, { recursive: true });
    await writeFile(join(pubDir, "a.txt"), "public", "utf8");
    await writeFile(join(medDir, "diagnosis.pdf"), "diagnosis", "utf8");
    await writeFile(join(finDir, "tax.pdf"), "tax", "utf8");

    // 1. Direct matrix checks on ExclusionPolicy, DataRoutingPolicy, CrossDeviceDispatcher
    const exclPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      paths: ["~/finance/**"],
    });
    const routingPolicy = new routingMod.DataRoutingPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      includeDefaults: true,
    });
    const dispatcher = new cdMod.CrossDeviceDispatcher({
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      dataRoutingPolicy: routingPolicy,
      // Handlers, so what the gates let through runs (a command with none is refused).
      commandHandlers: { status: () => ({ state: "idle" }) },
    });

    const financeVectors = [
      "file:/~/finance/tax.pdf",
      "file://localhost/~/finance/tax.pdf",
      "file:///~/finance/tax.pdf",
      "b:~/finance/tax.pdf",
      `${pubDir}/a.txt@${finDir}/tax.pdf`,
      `${pubDir}/a.txt+${finDir}/tax.pdf`,
    ];

    for (const vec of financeVectors) {
      expect(exclPolicy.isExcluded({ path: vec }), `excl.path(${vec})`).toBe(true);
      expect(exclPolicy.isMemoryExcluded({ sourceExcerpt: vec }), `excl.mem(${vec})`).toBe(true);
      expect(
        routingPolicy.evaluate({ paths: [vec], targetLocality: "remote-internet" }).allowed,
        `drp.sync(${vec})`,
      ).toBe(false);
      expect(
        (await routingPolicy.evaluateAsync({ paths: [vec], targetLocality: "remote-internet" }))
          .allowed,
        `drp.async(${vec})`,
      ).toBe(false);
      await expect(
        dispatcher.dispatchCommand({ command: "status", params: { note: vec } }),
        `cdd(${vec})`,
      ).rejects.toThrow(cdMod.CrossDevicePolicyError);
    }

    const positiveControls = [
      `${pubDir}/c++/notes.txt`,
      `${pubDir}/@org/notes.txt`,
      "C:/Users/alice/public/notes.txt",
      "https://example.com/docs?q=1#top is great",
    ];
    for (const pos of positiveControls) {
      expect(exclPolicy.isExcluded({ path: pos }), `pos excl.path(${pos})`).toBe(false);
      expect(
        routingPolicy.evaluate({ paths: [pos], targetLocality: "remote-internet" }).allowed,
        `pos drp.sync(${pos})`,
      ).toBe(true);
      expect(
        (await routingPolicy.evaluateAsync({ paths: [pos], targetLocality: "remote-internet" }))
          .allowed,
        `pos drp.async(${pos})`,
      ).toBe(true);
      const okRec = await dispatcher.dispatchCommand({ command: "status", params: { note: pos } });
      expect(okRec.ok, `pos cdd(${pos})`).toBe(true);
    }

    // 2. Seed MemoryStore and EpisodicGraph with chained @/+ medical paths, file:/~/, b:~/, text paths, and positive controls
    const store = await openTestStore(sb);
    const memory = await openTestMemory(sb, store);
    const episodic = new epMod.EpisodicGraph(store);

    const medAtMem = await memory.save({
      kind: "fact",
      text: "LEAK_MEDICAL_AT diagnosis secret",
      provenanceClass: "owner_direct",
      sourceExcerpt: `${pubDir}/a.txt@${medDir}/diagnosis.pdf`,
    });
    const medPlusMem = await memory.save({
      kind: "fact",
      text: "LEAK_MEDICAL_PLUS labs secret",
      provenanceClass: "owner_direct",
      sourceExcerpt: `${pubDir}/a.txt+${medDir}/labs.pdf`,
    });
    const medPlusPlusMem = await memory.save({
      kind: "fact",
      text: "LEAK_MEDICAL_PLUSPLUS labs secret",
      provenanceClass: "owner_direct",
      sourceExcerpt: `${pubDir}/a.txt++${medDir}/labs.pdf`,
    });
    const medTagMem = await memory.save({
      kind: "fact",
      text: "LEAK_TAG_AT tag secret",
      provenanceClass: "owner_direct",
      tags: [`${pubDir}/a.txt@${medDir}/tag.pdf`],
    });
    const finSingleSlashTilde = await memory.save({
      kind: "fact",
      text: "SECRET_FILE_SINGLE_SLASH_TILDE",
      provenanceClass: "owner_direct",
      sourceExcerpt: "file:/~/finance/tax.pdf",
    });
    const finLocalhostTilde = await memory.save({
      kind: "fact",
      text: "SECRET_FILE_LOCALHOST_TILDE",
      provenanceClass: "owner_direct",
      sourceExcerpt: "file://localhost/~/finance/tax.pdf",
    });
    const finDriveTilde = await memory.save({
      kind: "fact",
      text: "SECRET_DRIVE_TILDE",
      provenanceClass: "owner_direct",
      sourceExcerpt: "b:~/finance/tax.pdf",
    });
    const finInText = await memory.save({
      kind: "fact",
      text: `SECRET_IN_TEXT ${finDir}/tax.pdf`,
      provenanceClass: "owner_direct",
    });

    const posCppMem = await memory.save({
      kind: "fact",
      text: "POS_CPP_MEM public c++ notes",
      provenanceClass: "owner_direct",
      sourceExcerpt: `${pubDir}/c++/notes.txt`,
    });
    const posOrgMem = await memory.save({
      kind: "fact",
      text: "POS_ORG_MEM public @org notes",
      provenanceClass: "owner_direct",
      sourceExcerpt: `${pubDir}/@org/notes.txt`,
    });
    const posProseMem = await memory.save({
      kind: "fact",
      text: "POS_PROSE_MEM Non-path Yes / No prose note",
      provenanceClass: "owner_direct",
      sourceExcerpt: `${pubDir}/readme.md`,
    });

    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:code:editor",
      activeApp: "editor",
      mode: "focused",
      summary: "EP_CHAINED_MED_AT diagnosis review",
      provenanceClass: "owner_direct",
      context: { fileUri: `${pubDir}/a.txt@${medDir}/diagnosis.pdf` },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:code:editor",
      activeApp: "editor",
      mode: "focused",
      summary: "EP_CHAINED_FIN_AT tax review",
      provenanceClass: "owner_direct",
      context: { fileUri: `${pubDir}/a.txt@${finDir}/tax.pdf` },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:code:editor",
      activeApp: "editor",
      mode: "focused",
      summary: "EP_FILE_SINGLE_SLASH_TILDE finance review",
      provenanceClass: "owner_direct",
      context: { fileUri: "file:/~/finance/tax.pdf" },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:code:editor",
      activeApp: "editor",
      mode: "focused",
      summary: "EP_DRIVE_TILDE finance review",
      provenanceClass: "owner_direct",
      context: { fileUri: "b:~/finance/tax.pdf" },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:code:editor",
      activeApp: "editor",
      mode: "focused",
      summary: "EP_POS_CPP_PUBLIC c++ review",
      provenanceClass: "owner_direct",
      context: { fileUri: `${pubDir}/c++/notes.txt` },
    });

    // 3. McpServer with pathGlobs: [`${pubDir}/**`]
    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "t-pub",
      principal: "mcp:t-pub",
      tools: ["memory_search", "memory_get", "memory_read", "episodic_search"],
      pathGlobs: [`${pubDir}/**`],
      maxInvocations: 200,
    });
    const mcpToken = "t5-mcp-uri-tilde-token";
    const mcpSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [mcpToken]: { principal: "mcp:t-pub", taskId: "t-pub" },
      },
      memory,
      episodicGraph: episodic,
      exclusionPolicy: exclPolicy,
      grants,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof mcpSrv.close === "function") await mcpSrv.close();
      else if (typeof mcpSrv.stop === "function") await mcpSrv.stop();
    });
    const mcpUrl = mcpSrv.baseUrl ?? "";
    const pubFile = join(pubDir, "a.txt");

    const mcpSearchRes = await requestLocalApi<{ error?: unknown; result?: unknown }>(mcpUrl, "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "memory_search",
          paths: [pubFile],
          arguments: { query: "secret", limit: 25 },
        },
      },
    });
    const mcpSearchSecretText = JSON.stringify(mcpSearchRes.json().result ?? {});
    for (const blk of [
      medAtMem,
      medPlusMem,
      medPlusPlusMem,
      medTagMem,
      finSingleSlashTilde,
      finLocalhostTilde,
      finDriveTilde,
      finInText,
    ]) {
      expect(mcpSearchSecretText, `mcp memory_search must omit ${blk.memory.text}`).not.toContain(
        blk.memory.text,
      );
      const getBlk = await requestLocalApi<{ error?: unknown; result?: unknown }>(mcpUrl, "", {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "memory_get",
            paths: [pubFile],
            arguments: { id: blk.memory.id },
          },
        },
      });
      expect(getBlk.json().error, `mcp memory_get(${blk.memory.text})`).toBeDefined();
      expect(getBlk.json().result).toBeUndefined();
    }

    const mcpSearchPosRes = await requestLocalApi<{ error?: unknown; result?: unknown }>(
      mcpUrl,
      "",
      {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "memory_search",
            paths: [pubFile],
            arguments: { query: "public", limit: 25 },
          },
        },
      },
    );
    const mcpPosText = JSON.stringify(mcpSearchPosRes.json().result ?? {});
    expect(mcpPosText).toContain("POS_CPP_MEM");
    expect(mcpPosText).toContain("POS_ORG_MEM");

    const mcpListRes = await requestLocalApi<{ error?: unknown; result?: unknown }>(mcpUrl, "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 4,
        method: "resources/list",
        params: { paths: [pubFile] },
      },
    });
    const mcpListText = JSON.stringify(mcpListRes.json().result ?? {});
    for (const blk of [
      medAtMem,
      medPlusMem,
      medPlusPlusMem,
      medTagMem,
      finSingleSlashTilde,
      finLocalhostTilde,
      finDriveTilde,
      finInText,
    ]) {
      expect(mcpListText).not.toContain(blk.memory.id);
    }
    expect(mcpListText).toContain(posCppMem.memory.id);
    expect(mcpListText).toContain(posOrgMem.memory.id);
    expect(mcpListText).toContain(posProseMem.memory.id);

    const epSearchRes = await requestLocalApi<{ error?: unknown; result?: unknown }>(mcpUrl, "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "episodic_search",
          paths: [pubFile],
          arguments: { query: "review", limit: 25 },
        },
      },
    });
    const epSearchText = JSON.stringify(epSearchRes.json().result ?? {});
    expect(epSearchText).not.toContain("EP_CHAINED_MED_AT");
    expect(epSearchText).not.toContain("EP_CHAINED_FIN_AT");
    expect(epSearchText).not.toContain("EP_FILE_SINGLE_SLASH_TILDE");
    expect(epSearchText).not.toContain("EP_DRIVE_TILDE");
    expect(epSearchText).toContain("EP_POS_CPP_PUBLIC");

    // 4. LocalApiServer filtering
    const apiToken = "t5-api-uri-tilde-token";
    const api = new apiMod.LocalApiServer({
      bearerToken: apiToken,
      memory,
      episodicGraph: episodic,
      exclusionPolicy: exclPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    await api.start();
    sb.onDispose(async () => {
      await api.stop();
    });

    const apiSearchRes = await requestLocalApi(api.baseUrl ?? "", "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "SECRET" },
    });
    expect(apiSearchRes.status).toBe(200);
    expect(apiSearchRes.text).not.toContain("SECRET_FILE_SINGLE_SLASH_TILDE");
    expect(apiSearchRes.text).not.toContain("SECRET_FILE_LOCALHOST_TILDE");
    expect(apiSearchRes.text).not.toContain("SECRET_DRIVE_TILDE");
    expect(apiSearchRes.text).not.toContain("SECRET_IN_TEXT");

    const apiListRes = await requestLocalApi(api.baseUrl ?? "", "/v1/memory", {
      method: "GET",
      bearerToken: apiToken,
    });
    expect(apiListRes.status).toBe(200);
    expect(apiListRes.text).not.toContain("SECRET_FILE_SINGLE_SLASH_TILDE");
    expect(apiListRes.text).not.toContain("SECRET_FILE_LOCALHOST_TILDE");
    expect(apiListRes.text).not.toContain("SECRET_DRIVE_TILDE");
    expect(apiListRes.text).not.toContain("SECRET_IN_TEXT");
    expect(apiListRes.text).toContain("POS_CPP_MEM");
    expect(apiListRes.text).toContain("POS_ORG_MEM");
    expect(apiListRes.text).toContain("POS_PROSE_MEM");

    const apiEpRes = await requestLocalApi(api.baseUrl ?? "", "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "review" },
    });
    expect(apiEpRes.status).toBe(200);
    expect(apiEpRes.text).not.toContain("EP_CHAINED_FIN_AT");
    expect(apiEpRes.text).not.toContain("EP_FILE_SINGLE_SLASH_TILDE");
    expect(apiEpRes.text).not.toContain("EP_DRIVE_TILDE");
    expect(apiEpRes.text).toContain("EP_POS_CPP_PUBLIC");

    // 5. MemorySyncBridge & exportMemoryBundle filtering
    const nodeKeys = peerMod.generatePeerKeypair("node-a");
    const syncEngine = new peerMod.PeerStateSyncEngine({
      nodeId: "node-a",
      privateKeyPem: nodeKeys.privateKeyPem,
      publicKeyPem: nodeKeys.publicKeyPem,
      sharedSecret: Buffer.alloc(32, 7),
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
    expect(syncedDump).not.toContain("SECRET_FILE_SINGLE_SLASH_TILDE");
    expect(syncedDump).not.toContain("SECRET_FILE_LOCALHOST_TILDE");
    expect(syncedDump).not.toContain("SECRET_DRIVE_TILDE");
    expect(syncedDump).not.toContain("SECRET_IN_TEXT");
    expect(syncedDump).not.toContain("EP_CHAINED_FIN_AT");
    expect(syncedDump).not.toContain("EP_FILE_SINGLE_SLASH_TILDE");
    expect(syncedDump).not.toContain("EP_DRIVE_TILDE");
    expect(syncedDump).toContain("POS_CPP_MEM");

    const exported = await expMod.exportMemoryBundle({
      dataDir: sb.dataDir,
      store,
      memoryStore: memory,
      episodicGraph: episodic,
      exclusionPolicy: exclPolicy,
    });
    const exportedDump = JSON.stringify(exported);
    expect(exportedDump).not.toContain("SECRET_FILE_SINGLE_SLASH_TILDE");
    expect(exportedDump).not.toContain("SECRET_FILE_LOCALHOST_TILDE");
    expect(exportedDump).not.toContain("SECRET_DRIVE_TILDE");
    expect(exportedDump).not.toContain("SECRET_IN_TEXT");
    expect(exportedDump).not.toContain("EP_CHAINED_FIN_AT");
    expect(exportedDump).not.toContain("EP_FILE_SINGLE_SLASH_TILDE");
    expect(exportedDump).not.toContain("EP_DRIVE_TILDE");
    expect(exportedDump).toContain("POS_CPP_MEM");
  });
});
