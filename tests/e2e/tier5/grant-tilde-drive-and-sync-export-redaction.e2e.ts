import { randomBytes } from "node:crypto";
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

interface CapabilityGrantRecordLike {
  readonly grantId: string;
  readonly taskId: string;
  readonly tools: readonly string[];
  readonly pathGlobs?: readonly string[];
  readonly maxInvocations: number;
  readonly remainingInvocations: number;
}

interface CapabilityGrantsModuleLike extends Record<string, unknown> {
  CapabilityGrantStore?: new (options?: { home?: string }) => {
    issue(input: {
      taskId: string;
      principal?: string;
      tools: readonly string[];
      pathGlobs?: readonly string[];
      maxInvocations?: number;
      workspace?: string;
      home?: string;
    }): CapabilityGrantRecordLike;
    match(query: {
      taskId: string;
      principal?: string;
      toolName: string;
      paths?: readonly string[];
      requiresPathMatch?: boolean;
      home?: string;
      workspace?: string;
    }): CapabilityGrantRecordLike | null;
  };
  canonicalizeGrantPathSync?: (
    rawPath: string,
    options?: { home?: string; workspace?: string },
  ) => string;
}

interface McpServerLike {
  readonly baseUrl?: string;
  close?(): Promise<void>;
  stop?(): Promise<void>;
}

interface McpServerModuleLike extends Record<string, unknown> {
  createMcpServer?: (options: Record<string, unknown>) => Promise<McpServerLike>;
}

interface PeerSyncModuleLike extends Record<string, unknown> {
  generatePeerKeypair?: (nodeId: string) => { publicKeyPem: string; privateKeyPem: string };
  PeerStateSyncEngine?: new (options: Record<string, unknown>) => {
    allRecords(includeDeleted?: boolean): Array<{ key: string; namespace: string; value: unknown }>;
  };
}

interface MemorySyncBridgeModuleLike extends Record<string, unknown> {
  MemorySyncBridge?: new (options: Record<string, unknown>) => {
    pushLocalChanges(): Promise<{ exported: number; skipped: number; tombstones: number }>;
  };
}

interface EpisodicModuleLike extends Record<string, unknown> {
  EpisodicGraph?: new (store: unknown) => {
    recordEpisode(entry: Record<string, unknown>): number;
  };
}

interface MemoryExportModuleLike extends Record<string, unknown> {
  exportMemoryBundle?: (options: Record<string, unknown>) => Promise<Record<string, unknown>>;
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

describe("Tier 5 Adversarial — Grant Chain ~/Drive Escapes & Memory Sync/Export Secret Redaction", () => {
  it("blocks c++/~/..., bare @~ / +~, and POSIX Windows-drive escapes in CapabilityGrantStore & McpServer while allowing @org and c++ workspace paths", async () => {
    const sb = await makeSandbox("t5-gap1-grant-tilde-drive");
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    if (
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof grantsMod.canonicalizeGrantPathSync !== "function" ||
      typeof mcpMod.createMcpServer !== "function"
    ) {
      throw new Error("Missing CapabilityGrantStore, canonicalizeGrantPathSync, or createMcpServer.");
    }

    const wsDir = join(sb.root, "AI Chan");
    const orgDir = join(wsDir, "@org");
    const cppDir = join(wsDir, "c++");
    const cppSrcDir = join(cppDir, "src");
    const finDir = join(sb.homeDir, "finance");
    await mkdir(orgDir, { recursive: true });
    await mkdir(cppSrcDir, { recursive: true });
    await mkdir(finDir, { recursive: true });
    await writeFile(join(orgDir, "notes.txt"), "org notes", "utf8");
    await writeFile(join(cppDir, "notes.txt"), "cpp notes", "utf8");
    await writeFile(join(cppSrcDir, "main.cpp"), "int main() { return 0; }", "utf8");
    await writeFile(join(finDir, "tax.pdf"), "tax secret", "utf8");

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "t5-gap1-task",
      principal: "mcp:t5-gap1",
      tools: ["files_read", "memory_search"],
      pathGlobs: [join(wsDir, "**")],
      workspace: wsDir,
      home: sb.homeDir,
      maxInvocations: 40,
    });

    // Windows-drive grant consistency check: Windows globs match Windows targets, never POSIX workspace
    grants.issue({
      taskId: "t5-win-glob-task",
      tools: ["files_read"],
      pathGlobs: ["C:/Users/alice/public/**"],
      workspace: wsDir,
      home: sb.homeDir,
      maxInvocations: 10,
    });
    expect(
      grants.match({
        taskId: "t5-win-glob-task",
        toolName: "files_read",
        paths: ["c:\\Users\\alice\\public\\notes.txt"],
        requiresPathMatch: true,
        home: sb.homeDir,
        workspace: wsDir,
      }),
    ).not.toBeNull();
    expect(
      grants.match({
        taskId: "t5-win-glob-task",
        toolName: "files_read",
        paths: ["C:/Users/alice/public/../../etc/passwd"],
        requiresPathMatch: true,
        home: sb.homeDir,
        workspace: wsDir,
      }),
    ).toBeNull();
    expect(
      grants.match({
        taskId: "t5-win-glob-task",
        toolName: "files_read",
        paths: ["C:/finance/tax.pdf"],
        requiresPathMatch: true,
        home: sb.homeDir,
        workspace: wsDir,
      }),
    ).toBeNull();

    // Positive controls on POSIX workspace
    const allowedPaths = [
      join(orgDir, "notes.txt"),
      join(cppDir, "notes.txt"),
      join(cppSrcDir, "main.cpp"),
      "c++/notes.txt",
      "@org/notes.txt",
    ];
    for (const p of allowedPaths) {
      expect(
        grants.match({
          taskId: "t5-gap1-task",
          principal: "mcp:t5-gap1",
          toolName: "files_read",
          paths: [p],
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: wsDir,
        }),
        `Expected positive grant match for "${p}"`,
      ).not.toBeNull();
    }

    // Negative adversarial paths
    const blockedPaths = [
      `${cppDir}/~/finance/tax.pdf`,
      `${cppDir}/~`,
      "c++/~/finance/tax.pdf",
      "a.txt@~",
      "a.txt+~",
      "a.txt@c:/finance/tax.pdf",
      "a.txt+c:/finance/tax.pdf",
      "c:/finance/tax.pdf",
      `${cppDir}/c:/finance/tax.pdf`,
      `${cppDir}/file:/~/finance/tax.pdf`,
    ];
    for (const p of blockedPaths) {
      expect(
        grants.match({
          taskId: "t5-gap1-task",
          principal: "mcp:t5-gap1",
          toolName: "files_read",
          paths: [p],
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: wsDir,
        }),
        `Expected blocked grant match for "${p}"`,
      ).toBeNull();
    }

    // McpServer parity (both grants store and standalone activeGrant)
    const memory = await openTestMemory(sb);
    await memory.save({
      kind: "fact",
      text: "Alpha release build verified",
      provenanceClass: "owner_direct",
    });

    const bearerStore = "t5-gap1-mcp-store";
    const srvStore = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [bearerStore]: { principal: "mcp:t5-gap1", taskId: "t5-gap1-task" },
      },
      memory,
      grants,
      policyContext: { workspace: wsDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof srvStore.close === "function") await srvStore.close();
      else if (typeof srvStore.stop === "function") await srvStore.stop();
    });

    for (const p of [join(orgDir, "notes.txt"), join(cppDir, "notes.txt"), "c++/notes.txt"]) {
      const res = await requestLocalApi<{ result?: unknown; error?: { message: string } }>(
        srvStore.baseUrl ?? "",
        "",
        {
          method: "POST",
          bearerToken: bearerStore,
          body: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "memory_search",
              arguments: { query: "Alpha", path: p },
            },
          },
        },
      );
      expect(res.json().error, `Expected MCP allow for ${p}`).toBeUndefined();
      expect(res.json().result).toBeDefined();
    }

    for (const p of blockedPaths) {
      const res = await requestLocalApi<{ result?: unknown; error?: { message: string } }>(
        srvStore.baseUrl ?? "",
        "",
        {
          method: "POST",
          bearerToken: bearerStore,
          body: {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "memory_search",
              arguments: { query: "Alpha", path: p },
            },
          },
        },
      );
      expect(res.json().error, `Expected MCP deny for ${p}`).toBeDefined();
    }

    // Standalone activeGrant without store
    const standaloneGrant = grants.issue({
      taskId: "t5-gap1-active",
      principal: "mcp:t5-gap1-active",
      tools: ["memory_search"],
      pathGlobs: [join(wsDir, "**")],
      workspace: wsDir,
      home: sb.homeDir,
      maxInvocations: 20,
    });
    const bearerActive = "t5-gap1-mcp-active";
    const srvActive = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [bearerActive]: { principal: "mcp:t5-gap1-active", taskId: "t5-gap1-active" },
      },
      memory,
      activeGrant: standaloneGrant,
      policyContext: { workspace: wsDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof srvActive.close === "function") await srvActive.close();
      else if (typeof srvActive.stop === "function") await srvActive.stop();
    });

    for (const p of blockedPaths) {
      const res = await requestLocalApi<{ result?: unknown; error?: { message: string } }>(
        srvActive.baseUrl ?? "",
        "",
        {
          method: "POST",
          bearerToken: bearerActive,
          body: {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "memory_search",
              arguments: { query: "Alpha", path: p },
            },
          },
        },
      );
      expect(res.json().error, `Expected activeGrant MCP deny for ${p}`).toBeDefined();
    }
  });

  it("redacts secrets in memory.tags, episode.activeApp, and all episode.context fields across MemorySyncBridge.pushLocalChanges and exportMemoryBundle (jsonld, markdown, yaml)", async () => {
    const sb = await makeSandbox("t5-gap2-sync-export-secrets");
    const peerMod = await probeTargetModule<PeerSyncModuleLike>(
      "src/core/peerSync.ts",
      "PeerStateSyncEngine",
      ["PeerStateSyncEngine", "generatePeerKeypair"],
    );
    const bridgeMod = await probeContractTarget<MemorySyncBridgeModuleLike>(
      CONTRACT_TARGETS.memorySyncBridge,
    );
    const epMod = await probeContractTarget<EpisodicModuleLike>(CONTRACT_TARGETS.episodic);
    const exportMod = await probeContractTarget<MemoryExportModuleLike>(
      CONTRACT_TARGETS.memoryExport,
    );
    if (
      typeof peerMod.PeerStateSyncEngine !== "function" ||
      typeof peerMod.generatePeerKeypair !== "function" ||
      typeof bridgeMod.MemorySyncBridge !== "function" ||
      typeof epMod.EpisodicGraph !== "function" ||
      typeof exportMod.exportMemoryBundle !== "function"
    ) {
      throw new Error("Missing PeerStateSyncEngine, MemorySyncBridge, EpisodicGraph, or exportMemoryBundle.");
    }

    const store = await openTestStore(sb);
    const memory = await openTestMemory(sb, store);
    const episodic = new epMod.EpisodicGraph(store);

    const secretSk = "sk-proj-1234567890abcdefghijklmnop";
    const secretGhp = "ghp_1234567890abcdefghijklmnop";
    const secretBearer = "Bearer supersecretbearertoken123456";
    const secretPass = "password=mysecretpass123";

    await memory.save({
      kind: "fact",
      text: "Public note for sync and export",
      tags: [secretSk, secretGhp, secretBearer, secretPass, "normaltag"],
      provenanceClass: "owner_direct",
    });

    episodic.recordEpisode({
      at: "2026-12-01T10:00:00.000Z",
      kind: "contextual_event",
      contextBucket: `work:notes:${secretPass}`,
      activeApp: `NotesApp ${secretSk} ${secretGhp}`,
      mode: "active",
      summary: "Reviewed workspace notes",
      context: {
        windowTitle: `Editor - ${secretSk}`,
        calendarEvent: `Sync call ${secretPass}`,
        transcriptExcerpt: `Auth header ${secretBearer}`,
        participants: [`alice ${secretGhp}`, "bob"],
        url: `https://example.com/callback?token=${secretGhp}&${secretPass}`,
        fileUri: `https://alice:mysecretpass123@files.example.com/notes.txt?token=${secretSk}`,
      },
    });

    const kp = peerMod.generatePeerKeypair("node-a");
    const sharedSecret = randomBytes(32);
    const syncEngine = new peerMod.PeerStateSyncEngine({
      nodeId: "node-a",
      privateKeyPem: kp.privateKeyPem,
      publicKeyPem: kp.publicKeyPem,
      sharedSecret,
    });
    const bridge = new bridgeMod.MemorySyncBridge({
      dataDir: sb.dataDir,
      store,
      memoryStore: memory,
      episodicGraph: episodic,
      syncEngine,
    });

    const pushRes = await bridge.pushLocalChanges();
    expect(pushRes.exported).toBe(1);

    const syncedJson = JSON.stringify(syncEngine.allRecords(false));
    expect(syncedJson).toContain("Public note for sync and export");
    expect(syncedJson).toContain("normaltag");
    for (const secret of [
      secretSk,
      secretGhp,
      "supersecretbearertoken123456",
      "mysecretpass123",
    ]) {
      expect(syncedJson, `Synced records leaked secret: ${secret}`).not.toContain(secret);
    }

    for (const format of ["jsonld", "markdown", "yaml"] as const) {
      const bundle = await exportMod.exportMemoryBundle({
        dataDir: sb.dataDir,
        format,
        store,
        memoryStore: memory,
        episodicGraph: episodic,
      });
      const serialized = JSON.stringify(bundle);
      expect(serialized).toContain("Public note for sync and export");
      for (const secret of [
        secretSk,
        secretGhp,
        "supersecretbearertoken123456",
        "mysecretpass123",
      ]) {
        expect(serialized, `Export (${format}) leaked secret: ${secret}`).not.toContain(secret);
      }
      if (format === "jsonld") {
        const mems = bundle["memories"] as Array<{ tags: string[] }>;
        expect(mems[0]?.tags).toContain("normaltag");
        const eps = bundle["episodes"] as Array<{
          activeApp: string;
          context?: { participants?: string[] };
        }>;
        expect(eps[0]?.activeApp).toContain("NotesApp");
        expect(eps[0]?.context?.participants).toContain("bob");
      }
    }
  });
});
