import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertExcerptsStoredWhole,
  CONTRACT_TARGETS,
  createE2eSandbox,
  escapeToRootPrefix,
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
  readonly remainingInvocations: number;
}

interface CapabilityGrantsModuleLike extends Record<string, unknown> {
  CapabilityGrantStore?: new (options?: { home?: string }) => {
    issue(input: {
      taskId: string;
      principal?: string;
      tools: readonly string[];
      pathGlobs?: readonly string[];
      ttlMs?: number;
      maxInvocations?: number;
    }): CapabilityGrantRecordLike;
    get(grantId: string): CapabilityGrantRecordLike | null;
    listActive(taskId?: string): CapabilityGrantRecordLike[];
  };
}

interface McpServerLike {
  readonly baseUrl?: string;
  start?(): Promise<void>;
  close?(): Promise<void>;
  stop?(): Promise<void>;
}

interface McpServerModuleLike extends Record<string, unknown> {
  McpServer?: new (options: Record<string, unknown>) => McpServerLike;
  createMcpServer?: (options: Record<string, unknown>) => Promise<McpServerLike>;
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

describe("Tier 5 Adversarial — McpServer Cross-Task CapabilityGrant Isolation", () => {
  it("prevents unscoped or task-B MCP calls from using or exhausting task-A's CapabilityGrant, and enforces pathGlobs", async () => {
    const sb = await makeSandbox("t5-mcp-grant-iso");
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    if (
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof mcpMod.createMcpServer !== "function"
    ) {
      throw new Error("Missing CapabilityGrantStore or createMcpServer.");
    }

    const memory = await openTestMemory(sb);
    await memory.save({
      kind: "fact",
      text: "Task-A public project status alpha",
      provenanceClass: "owner_direct",
    });

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    const taskAGrant = grants.issue({
      taskId: "task-A",
      principal: "mcp:task-a",
      tools: ["memory_search", "memory_read"],
      maxInvocations: 1,
    });
    expect(taskAGrant.remainingInvocations).toBe(1);

    const bearerToken = "t5-mcp-grant-iso-token";
    const tokenUnscoped = `${bearerToken}-unscoped`;
    const tokenB = `${bearerToken}-task-b`;
    const tokenA = `${bearerToken}-task-a`;
    const srv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [tokenUnscoped]: { principal: "mcp:unscoped" },
        [tokenB]: { principal: "mcp:task-b", taskId: "task-B" },
        [tokenA]: { principal: "mcp:task-a", taskId: "task-A" },
      },
      memory,
      grants,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof srv.close === "function") await srv.close();
      else if (typeof srv.stop === "function") await srv.stop();
    });
    const baseUrl = srv.baseUrl ?? "";

    // 1. Unscoped tools/call (no taskId) must be rejected and leave task-A grant untouched
    const unscopedRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      baseUrl,
      "",
      {
        method: "POST",
        bearerToken: tokenUnscoped,
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "alpha" } },
        },
      },
    );
    expect(unscopedRes.json().error).toBeDefined();
    expect(unscopedRes.json().result).toBeUndefined();
    expect(grants.get(taskAGrant.grantId)?.remainingInvocations).toBe(1);
    expect(grants.listActive()).toHaveLength(1);

    // 2. Cross-task tools/call (server-bound task-B AND explicit params.taskId spoof) must be rejected
    const taskBRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      baseUrl,
      "",
      {
        method: "POST",
        bearerToken: tokenB,
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "alpha" } },
        },
      },
    );
    expect(taskBRes.json().error).toBeDefined();
    expect(taskBRes.json().result).toBeUndefined();
    expect(grants.get(taskAGrant.grantId)?.remainingInvocations).toBe(1);

    const taskBSpoofRes = await requestLocalApi<{
      error?: { code?: number; message: string };
      result?: unknown;
    }>(baseUrl, "", {
      method: "POST",
      bearerToken: tokenB,
      body: {
        jsonrpc: "2.0",
        id: 201,
        method: "tools/call",
        params: { taskId: "task-A", name: "memory_search", arguments: { query: "alpha" } },
      },
    });
    expect(taskBSpoofRes.json().error?.code).toBe(-32602);
    expect(taskBSpoofRes.json().result).toBeUndefined();
    expect(grants.get(taskAGrant.grantId)?.remainingInvocations).toBe(1);

    // 3. Server-bound task-A call succeeds once, consumes the quota, and fails on 2nd call
    const taskARes1 = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      baseUrl,
      "",
      {
        method: "POST",
        bearerToken: tokenA,
        body: {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "alpha" } },
        },
      },
    );
    expect(taskARes1.json().error).toBeUndefined();
    expect(JSON.stringify(taskARes1.json().result)).toContain("alpha");
    expect(grants.get(taskAGrant.grantId)?.remainingInvocations).toBe(0);

    const taskARes2 = await requestLocalApi<{ error?: { message: string } }>(baseUrl, "", {
      method: "POST",
      bearerToken: tokenA,
      body: {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "alpha" } },
      },
    });
    expect(taskARes2.json().error).toBeDefined();

    // 4. Path-restricted activeGrant must reject calls without matching paths, server-bound cross-task calls, AND params.taskId spoofs
    const pathGrant = grants.issue({
      taskId: "task-path",
      principal: "mcp:path",
      tools: ["memory_search"],
      pathGlobs: [sb.workspaceDir + "/allowed/**"],
      maxInvocations: 2,
    });
    const tokenPath = `${bearerToken}-path`;
    const tokenOther = `${bearerToken}-other`;
    const pathSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [tokenPath]: { principal: "mcp:path", taskId: "task-path" },
        [tokenOther]: { principal: "mcp:other", taskId: "task-other" },
      },
      memory,
      grants,
      activeGrant: pathGrant,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof pathSrv.close === "function") await pathSrv.close();
      else if (typeof pathSrv.stop === "function") await pathSrv.stop();
    });
    const pathUrl = pathSrv.baseUrl ?? "";

    const noPathRes = await requestLocalApi<{ error?: { message: string } }>(pathUrl, "", {
      method: "POST",
      bearerToken: tokenPath,
      body: {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "alpha" } },
      },
    });
    expect(noPathRes.json().error).toBeDefined();

    const wrongTaskRes = await requestLocalApi<{ error?: { message: string } }>(pathUrl, "", {
      method: "POST",
      bearerToken: tokenOther,
      body: {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "memory_search",
          paths: [sb.workspaceDir + "/allowed/doc.md"],
          arguments: { query: "alpha" },
        },
      },
    });
    expect(wrongTaskRes.json().error).toBeDefined();
    expect(grants.get(pathGrant.grantId)?.remainingInvocations).toBe(2);

    const spoofTaskRes = await requestLocalApi<{ error?: { code?: number; message: string } }>(
      pathUrl,
      "",
      {
        method: "POST",
        bearerToken: tokenPath,
        body: {
          jsonrpc: "2.0",
          id: 601,
          method: "tools/call",
          params: {
            taskId: "task-other",
            name: "memory_search",
            paths: [sb.workspaceDir + "/allowed/doc.md"],
            arguments: { query: "alpha" },
          },
        },
      },
    );
    expect(spoofTaskRes.json().error?.code).toBe(-32602);
    expect(grants.get(pathGrant.grantId)?.remainingInvocations).toBe(2);

    // 5. Reject client-supplied taskId at initialize AND isolate server-bound token principals
    const reinitGrants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    const reinitTaskAGrant = reinitGrants.issue({
      taskId: "task-A",
      principal: "mcp:client-a",
      tools: ["memory_search"],
      maxInvocations: 5,
    });
    const reinitTokenA = `${bearerToken}-reinit-a`;
    const reinitTokenAnon = `${bearerToken}-reinit-anon`;
    const reinitSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [reinitTokenA]: { principal: "mcp:client-a", taskId: "task-A" },
        [reinitTokenAnon]: { principal: "mcp:client-anon" },
      },
      memory,
      grants: reinitGrants,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof reinitSrv.close === "function") await reinitSrv.close();
      else if (typeof reinitSrv.stop === "function") await reinitSrv.stop();
    });
    const reinitUrl = reinitSrv.baseUrl ?? "";

    // Client attempting to pick its own taskId during initialize MUST be rejected
    const spoofedInit = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      reinitUrl,
      "",
      {
        method: "POST",
        bearerToken: reinitTokenAnon,
        body: { jsonrpc: "2.0", id: 9, method: "initialize", params: { taskId: "task-A" } },
      },
    );
    expect(spoofedInit.json().error).toBeDefined();
    expect(spoofedInit.json().result).toBeUndefined();
    expect(spoofedInit.headers["mcp-session-id"]).toBeUndefined();

    const initA = await requestLocalApi<{ result?: unknown }>(reinitUrl, "", {
      method: "POST",
      bearerToken: reinitTokenA,
      body: { jsonrpc: "2.0", id: 10, method: "initialize", params: {} },
    });
    expect(initA.status).toBe(200);

    const initAnon = await requestLocalApi<{ result?: unknown }>(reinitUrl, "", {
      method: "POST",
      bearerToken: reinitTokenAnon,
      body: { jsonrpc: "2.0", id: 11, method: "initialize", params: {} },
    });
    expect(initAnon.status).toBe(200);

    const leakedCall = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      reinitUrl,
      "",
      {
        method: "POST",
        bearerToken: reinitTokenAnon,
        body: {
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: { taskId: "task-A", name: "memory_search", arguments: { query: "alpha" } },
        },
      },
    );
    expect(leakedCall.json().error).toBeDefined();
    expect(leakedCall.json().result).toBeUndefined();
    expect(reinitGrants.get(reinitTaskAGrant.grantId)?.remainingInvocations).toBe(5);

    // 6. episodic_search MUST enforce filePattern and episode fileUri pathGlobs / private-path gating
    const episodicMod = await probeTargetModule<{
      EpisodicGraph?: new (store: unknown) => {
        recordEpisode(input: Record<string, unknown>): void;
      };
    }>("src/core/episodic.ts", "EpisodicGraph", ["EpisodicGraph"]);
    if (typeof episodicMod.EpisodicGraph !== "function") {
      throw new Error("Missing EpisodicGraph export.");
    }
    const epStore = await openTestStore(sb);
    sb.onDispose(async () => {
      epStore.close();
    });
    const episodic = new episodicMod.EpisodicGraph(epStore);
    const publicDir = join(sb.homeDir, "public");
    await mkdir(publicDir, { recursive: true });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:sec",
      activeApp: "code",
      mode: "active",
      summary: "Edited private SSH key",
      context: { fileUri: join(sb.homeDir, ".ssh", "id_rsa") },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:pub",
      activeApp: "code",
      mode: "active",
      summary: "Edited public readme",
      context: { fileUri: join(publicDir, "readme.md") },
    });

    const epGrants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    const epGrant = epGrants.issue({
      taskId: "task-ep",
      principal: "mcp:ep",
      tools: ["episodic_search"],
      pathGlobs: [`${publicDir}/**`],
      maxInvocations: 10,
    });
    const epSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [bearerToken]: { principal: "mcp:ep", taskId: "task-ep" },
      },
      memory,
      episodicGraph: episodic,
      grants: epGrants,
      activeGrant: epGrant,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof epSrv.close === "function") await epSrv.close();
      else if (typeof epSrv.stop === "function") await epSrv.stop();
    });
    const epUrl = epSrv.baseUrl ?? "";

    const sshPatternRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      epUrl,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: {
            name: "episodic_search",
            paths: [join(publicDir, "ok")],
            arguments: { filePattern: "*id_rsa*" },
          },
        },
      },
    );
    const sshBody = JSON.stringify(sshPatternRes.json());
    expect(sshBody).not.toContain("Edited private SSH key");
    expect(sshPatternRes.json().error).toBeDefined();

    const filteredEpisodesRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      epUrl,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: {
            name: "episodic_search",
            paths: [join(publicDir, "ok")],
            arguments: { query: "Edited" },
          },
        },
      },
    );
    expect(filteredEpisodesRes.json().error).toBeUndefined();
    const filteredText = JSON.stringify(filteredEpisodesRes.json().result ?? {});
    expect(filteredText).toContain("Edited public readme");
    expect(filteredText).not.toContain("Edited private SSH key");

    // 7. Uninitialized Client B & mismatched token principals MUST NOT hijack Client A's server-bound session or grant
    const hijackGrants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    const hijackGrantA = hijackGrants.issue({
      taskId: "task-A",
      principal: "mcp:hijack-a",
      tools: ["memory_search"],
      maxInvocations: 3,
    });
    const hijackTokenA = `${bearerToken}-hijack-a`;
    const hijackTokenB = `${bearerToken}-hijack-b`;
    const hijackSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [hijackTokenA]: { principal: "mcp:hijack-a", taskId: "task-A" },
        [hijackTokenB]: { principal: "mcp:hijack-b" },
      },
      memory,
      grants: hijackGrants,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof hijackSrv.close === "function") await hijackSrv.close();
      else if (typeof hijackSrv.stop === "function") await hijackSrv.stop();
    });
    const hijackUrl = hijackSrv.baseUrl ?? "";

    const clientAInit = await requestLocalApi<{ result?: unknown }>(hijackUrl, "", {
      method: "POST",
      bearerToken: hijackTokenA,
      body: { jsonrpc: "2.0", id: 30, method: "initialize", params: {} },
    });
    expect(clientAInit.status).toBe(200);
    const sidA = clientAInit.headers["mcp-session-id"];
    expect(typeof sidA === "string" && sidA.length > 0).toBe(true);

    // Client B skips initialize and omits Mcp-Session-Id & taskId -> MUST fail
    const clientBHijack = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      hijackUrl,
      "",
      {
        method: "POST",
        bearerToken: hijackTokenB,
        body: {
          jsonrpc: "2.0",
          id: 31,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "alpha" } },
        },
      },
    );
    expect(clientBHijack.json().error).toBeDefined();
    expect(clientBHijack.json().result).toBeUndefined();
    expect(clientBHijack.headers["mcp-session-id"]).toBeUndefined();
    expect(hijackGrants.get(hijackGrantA.grantId)?.remainingInvocations).toBe(3);

    // Client C with forged/unknown Mcp-Session-Id or cross-token sidA reuse MUST also fail
    const clientCForged = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      hijackUrl,
      "",
      {
        method: "POST",
        bearerToken: hijackTokenB,
        headers: { "Mcp-Session-Id": String(sidA) },
        body: {
          jsonrpc: "2.0",
          id: 32,
          method: "tools/call",
          params: { taskId: "task-A", name: "memory_search", arguments: { query: "alpha" } },
        },
      },
    );
    expect(clientCForged.json().error).toBeDefined();
    expect(hijackGrants.get(hijackGrantA.grantId)?.remainingInvocations).toBe(3);

    // Client A using its own issued Mcp-Session-Id & bound token succeeds
    const clientACall = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      hijackUrl,
      "",
      {
        method: "POST",
        bearerToken: hijackTokenA,
        headers: { "Mcp-Session-Id": String(sidA) },
        body: {
          jsonrpc: "2.0",
          id: 33,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "alpha" } },
        },
      },
    );
    expect(clientACall.json().error).toBeUndefined();
    expect(JSON.stringify(clientACall.json().result)).toContain("alpha");
    expect(hijackGrants.get(hijackGrantA.grantId)?.remainingInvocations).toBe(2);

    // 8. file:// URI episodes (file:///etc/shadow & file://<privateDir>/secret.txt) MUST be withheld from memory_search & episodic_search
    const privateDir = join(sb.homeDir, "vault-private");
    await mkdir(privateDir, { recursive: true });
    const uriStore = await openTestStore(sb);
    sb.onDispose(async () => {
      uriStore.close();
    });
    const uriEpisodic = new episodicMod.EpisodicGraph(uriStore);
    uriEpisodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:shadow",
      activeApp: "code",
      mode: "active",
      summary: "Opened etc shadow fileuri_probe",
      context: { fileUri: "file:///etc/shadow" },
    });
    uriEpisodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:priv",
      activeApp: "code",
      mode: "active",
      summary: "Opened private vault key fileuri_probe",
      context: { fileUri: `file://${join(privateDir, "secret.txt")}` },
    });
    uriEpisodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:pub",
      activeApp: "code",
      mode: "active",
      summary: "Opened public notes fileuri_probe",
      context: { fileUri: `file://${join(publicDir, "notes.txt")}` },
    });

    const uriSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      bearerToken,
      memory,
      episodicGraph: uriEpisodic,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir, privateDirs: [privateDir] },
    });
    sb.onDispose(async () => {
      if (typeof uriSrv.close === "function") await uriSrv.close();
      else if (typeof uriSrv.stop === "function") await uriSrv.stop();
    });
    const uriUrl = uriSrv.baseUrl ?? "";

    const memSearchUri = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      uriUrl,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 40,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "fileuri_probe" } },
        },
      },
    );
    const memSearchText = JSON.stringify(memSearchUri.json().result ?? {});
    expect(memSearchText).toContain("Opened public notes fileuri_probe");
    expect(memSearchText).not.toContain("Opened etc shadow fileuri_probe");
    expect(memSearchText).not.toContain("Opened private vault key fileuri_probe");

    const epSearchUri = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      uriUrl,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 41,
          method: "tools/call",
          params: { name: "episodic_search", arguments: { query: "fileuri_probe" } },
        },
      },
    );
    const epSearchText = JSON.stringify(epSearchUri.json().result ?? {});
    expect(epSearchText).toContain("Opened public notes fileuri_probe");
    expect(epSearchText).not.toContain("Opened etc shadow fileuri_probe");
    expect(epSearchText).not.toContain("Opened private vault key fileuri_probe");

    // 9. resources/list gating (handsOff, missing sessionId, missing grant), double-encoded file:// patterns & episodes, ~/vault/*, and scoped HTTP DELETE
    const vaultDir = join(sb.homeDir, "vault");
    await mkdir(vaultDir, { recursive: true });
    const hardStore = await openTestStore(sb);
    sb.onDispose(async () => {
      hardStore.close();
    });
    const hardEpisodic = new episodicMod.EpisodicGraph(hardStore);
    hardEpisodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:dbl",
      activeApp: "code",
      mode: "active",
      summary: "Double encoded shadow hard_probe",
      context: { fileUri: "file:///etc/%2573hadow" },
    });
    hardEpisodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:loc",
      activeApp: "code",
      mode: "active",
      summary: "Localhost shadow hard_probe",
      context: { fileUri: "file://localhost/etc/shadow" },
    });
    hardEpisodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:winbs",
      activeApp: "code",
      mode: "active",
      summary: "Windows backslash ssh hard_probe",
      context: { fileUri: "C:\\Users\\alice\\.ssh\\id_rsa" },
    });
    hardEpisodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:winpctbs",
      activeApp: "code",
      mode: "active",
      summary: "Windows percent backslash ssh hard_probe",
      context: { fileUri: "file:///C:%5CUsers%5Calice%5C.ssh%5Cid_rsa" },
    });
    hardEpisodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:tildebs",
      activeApp: "code",
      mode: "active",
      summary: "Windows tilde backslash ssh hard_probe",
      context: { fileUri: "~\\.ssh\\id_rsa" },
    });
    hardEpisodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:pub",
      activeApp: "code",
      mode: "active",
      summary: "Public readme hard_probe",
      context: { fileUri: `file://${join(publicDir, "readme2.md")}` },
    });

    const hardGrants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    const hardGrantA = hardGrants.issue({
      taskId: "hard-task-A",
      principal: "mcp:hard-a",
      tools: ["memory_search", "memory_read", "episodic_search"],
      maxInvocations: 10,
    });
    const hardGrantB = hardGrants.issue({
      taskId: "hard-task-B",
      principal: "mcp:hard-b",
      tools: ["memory_search"],
      maxInvocations: 5,
    });
    const hardTokenA = `${bearerToken}-hard-a`;
    const hardTokenB = `${bearerToken}-hard-b`;
    const hardTokenUnbound = `${bearerToken}-hard-unbound`;
    let hardHandsOff = false;
    const hardSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      bearerToken,
      tokenBindings: {
        [hardTokenA]: { principal: "mcp:hard-a", taskId: "hard-task-A" },
        [hardTokenB]: { principal: "mcp:hard-b", taskId: "hard-task-B" },
        [hardTokenUnbound]: { principal: "mcp:hard-unbound" },
      },
      memory,
      episodicGraph: hardEpisodic,
      grants: hardGrants,
      policyContext: () => ({
        workspace: sb.workspaceDir,
        home: sb.homeDir,
        privateDirs: [vaultDir],
        handsOff: hardHandsOff,
      }),
    });
    sb.onDispose(async () => {
      if (typeof hardSrv.close === "function") await hardSrv.close();
      else if (typeof hardSrv.stop === "function") await hardSrv.stop();
    });
    const hardUrl = hardSrv.baseUrl ?? "";

    // 9a. resources/list without sessionId or taskId (with grants configured) MUST fail
    const resListUnscoped = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      hardUrl,
      "",
      {
        method: "POST",
        bearerToken: hardTokenUnbound,
        body: { jsonrpc: "2.0", id: 50, method: "resources/list", params: {} },
      },
    );
    expect(resListUnscoped.json().error).toBeDefined();
    expect(resListUnscoped.json().result).toBeUndefined();

    // 9b. resources/list with server-bound task-B (lacking memory_read) MUST fail
    const initHardB = await requestLocalApi<{ result?: unknown }>(hardUrl, "", {
      method: "POST",
      bearerToken: hardTokenB,
      body: { jsonrpc: "2.0", id: 51, method: "initialize", params: {} },
    });
    const sidHardB = String(initHardB.headers["mcp-session-id"] ?? "");
    expect(sidHardB.length).toBeGreaterThan(0);

    const resListWrongGrant = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      hardUrl,
      "",
      {
        method: "POST",
        bearerToken: hardTokenB,
        headers: { "Mcp-Session-Id": sidHardB },
        body: { jsonrpc: "2.0", id: 52, method: "resources/list", params: {} },
      },
    );
    expect(resListWrongGrant.json().error).toBeDefined();
    expect(resListWrongGrant.json().result).toBeUndefined();

    // 9c. resources/list with server-bound task-A (has memory_read) succeeds without consuming quota, and is blocked under handsOff=true
    const initHardA = await requestLocalApi<{ result?: unknown }>(hardUrl, "", {
      method: "POST",
      bearerToken: hardTokenA,
      body: { jsonrpc: "2.0", id: 53, method: "initialize", params: {} },
    });
    const sidHardA = String(initHardA.headers["mcp-session-id"] ?? "");
    expect(sidHardA.length).toBeGreaterThan(0);

    const resListValid = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      hardUrl,
      "",
      {
        method: "POST",
        bearerToken: hardTokenA,
        headers: { "Mcp-Session-Id": sidHardA },
        body: { jsonrpc: "2.0", id: 54, method: "resources/list", params: {} },
      },
    );
    expect(resListValid.json().error).toBeUndefined();
    expect(JSON.stringify(resListValid.json().result)).toContain("alpha");
    expect(hardGrants.get(hardGrantA.grantId)?.remainingInvocations).toBe(10);

    hardHandsOff = true;
    const resListHandsOff = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      hardUrl,
      "",
      {
        method: "POST",
        bearerToken: hardTokenA,
        headers: { "Mcp-Session-Id": sidHardA },
        body: { jsonrpc: "2.0", id: 55, method: "resources/list", params: {} },
      },
    );
    expect(resListHandsOff.json().error).toBeDefined();
    expect(resListHandsOff.json().result).toBeUndefined();
    hardHandsOff = false;

    // 9d. Double-encoded file:///etc/%2573hadow & file://localhost/etc/shadow episodes filtered; ~/vault/* & file:///etc/%2573hadow filePattern blocked
    const hardSearchRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      hardUrl,
      "",
      {
        method: "POST",
        bearerToken: hardTokenA,
        headers: { "Mcp-Session-Id": sidHardA },
        body: {
          jsonrpc: "2.0",
          id: 56,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "hard_probe" } },
        },
      },
    );
    const hardSearchText = JSON.stringify(hardSearchRes.json().result ?? {});
    expect(hardSearchText).toContain("Public readme hard_probe");
    expect(hardSearchText).not.toContain("Double encoded shadow hard_probe");
    expect(hardSearchText).not.toContain("Localhost shadow hard_probe");
    expect(hardSearchText).not.toContain("Windows backslash ssh hard_probe");
    expect(hardSearchText).not.toContain("Windows percent backslash ssh hard_probe");
    expect(hardSearchText).not.toContain("Windows tilde backslash ssh hard_probe");

    const hardEpSearchRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      hardUrl,
      "",
      {
        method: "POST",
        bearerToken: hardTokenA,
        headers: { "Mcp-Session-Id": sidHardA },
        body: {
          jsonrpc: "2.0",
          id: 560,
          method: "tools/call",
          params: { name: "episodic_search", arguments: { query: "hard_probe" } },
        },
      },
    );
    const hardEpText = JSON.stringify(hardEpSearchRes.json().result ?? {});
    expect(hardEpText).toContain("Public readme hard_probe");
    expect(hardEpText).not.toContain("Windows backslash ssh hard_probe");
    expect(hardEpText).not.toContain("Windows percent backslash ssh hard_probe");
    expect(hardEpText).not.toContain("Windows tilde backslash ssh hard_probe");

    for (const badPattern of [
      "~/vault/*",
      "file:///etc/%2573hadow",
      "C:\\Users\\alice\\.ssh\\*",
      "file:///C:%5CUsers%5Calice%5C.ssh%5Cid_rsa",
      "~\\.ssh\\id_rsa",
    ]) {
      const patRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        hardUrl,
        "",
        {
          method: "POST",
          bearerToken: hardTokenA,
          headers: { "Mcp-Session-Id": sidHardA },
          body: {
            jsonrpc: "2.0",
            id: 57,
            method: "tools/call",
            params: { name: "episodic_search", arguments: { filePattern: badPattern } },
          },
        },
      );
      expect(patRes.json().error, `filePattern=${badPattern}`).toBeDefined();
      expect(patRes.json().result, `filePattern=${badPattern}`).toBeUndefined();
    }

    // 9e. HTTP DELETE without Mcp-Session-Id MUST NOT clear active sessions; DELETE with sidHardA closes ONLY sidHardA
    const unTargetedDelete = await requestLocalApi<{ error?: string }>(hardUrl, "", {
      method: "DELETE",
      bearerToken: hardTokenA,
    });
    expect(unTargetedDelete.status).toBe(400);

    // Client A and Client B sessions both remain intact
    const clientAAfterAnonDel = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      hardUrl,
      "",
      {
        method: "POST",
        bearerToken: hardTokenA,
        headers: { "Mcp-Session-Id": sidHardA },
        body: {
          jsonrpc: "2.0",
          id: 58,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "alpha" } },
        },
      },
    );
    expect(clientAAfterAnonDel.json().error).toBeUndefined();

    // Scoped DELETE for sidHardA returns 204 and invalidates ONLY sidHardA, keeping sidHardB alive
    const targetedDelete = await requestLocalApi<unknown>(hardUrl, "", {
      method: "DELETE",
      bearerToken: hardTokenA,
      headers: { "Mcp-Session-Id": sidHardA },
    });
    expect(targetedDelete.status).toBe(204);

    const clientAAfterTargetedDel = await requestLocalApi<{ error?: { message: string } }>(
      hardUrl,
      "",
      {
        method: "POST",
        bearerToken: hardTokenA,
        headers: { "Mcp-Session-Id": sidHardA },
        body: {
          jsonrpc: "2.0",
          id: 59,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "alpha" } },
        },
      },
    );
    expect(clientAAfterTargetedDel.json().error).toBeDefined();

    const clientBAfterADelete = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      hardUrl,
      "",
      {
        method: "POST",
        bearerToken: hardTokenB,
        headers: { "Mcp-Session-Id": sidHardB },
        body: {
          jsonrpc: "2.0",
          id: 60,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "alpha" } },
        },
      },
    );
    expect(clientBAfterADelete.json().error).toBeUndefined();
    expect(hardGrants.get(hardGrantB.grantId)?.remainingInvocations).toBe(4);

    // 10. activeGrant pathGlobs MUST deny %252e%252e double-encoded file:// escape in episodic_search
    const escapeGrant = {
      grantId: "standalone-ws-grant",
      taskId: "task-standalone-ws",
      principal: "mcp:standalone-ws",
      tools: ["episodic_search"],
      pathGlobs: [`${sb.workspaceDir}/**`],
      expiresAt: Date.now() + 60_000,
      maxInvocations: 5,
      remainingInvocations: 5,
      revoked: false,
      createdAt: Date.now(),
    };
    const escapeSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [bearerToken]: { principal: "mcp:standalone-ws", taskId: "task-standalone-ws" },
      },
      memory,
      episodicGraph: hardEpisodic,
      activeGrant: escapeGrant,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof escapeSrv.close === "function") await escapeSrv.close();
      else if (typeof escapeSrv.stop === "function") await escapeSrv.stop();
    });
    const escapeUrl = escapeSrv.baseUrl ?? "";

    const escapeRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      escapeUrl,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 70,
          method: "tools/call",
          params: {
            name: "episodic_search",
            arguments: {
              filePattern: `file://${sb.workspaceDir}/%252e%252e/home/Documents/*`,
            },
          },
        },
      },
    );
    expect(escapeRes.json().error).toBeDefined();
    expect(escapeRes.json().result).toBeUndefined();
    expect(escapeGrant.remainingInvocations).toBe(5);
  });

  it("withholds MemoryStore records referencing /etc/shadow, privateDirs, or out-of-scope pathGlobs across memory_search, memory_get, resources/list, and resources/read", async () => {
    const sb = await makeSandbox("t5-mcp-mem-path-iso");
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    if (
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof mcpMod.createMcpServer !== "function"
    ) {
      throw new Error("Missing CapabilityGrantStore or createMcpServer.");
    }

    const publicDir = join(sb.homeDir, "public");
    const privateDir = join(sb.homeDir, "vault-private");
    const otherDir = join(sb.homeDir, "other");
    await mkdir(publicDir, { recursive: true });
    await mkdir(privateDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });

    const isoMemory = await openTestMemory(sb);
    const shadowMem = await isoMemory.save({
      kind: "fact",
      text: "Shadow password hash note mem_iso_probe",
      provenanceClass: "owner_direct",
      tags: ["path:/etc/shadow"],
      sourceExcerpt: "/etc/shadow",
    });
    const privMem = await isoMemory.save({
      kind: "fact",
      text: "Private vault secret note mem_iso_probe",
      provenanceClass: "owner_direct",
      tags: [`path:${join(privateDir, "secret.txt")}`],
      sourceExcerpt: join(privateDir, "secret.txt"),
    });
    const otherMem = await isoMemory.save({
      kind: "fact",
      text: "Other dir secret note mem_iso_probe",
      provenanceClass: "owner_direct",
      tags: [`uri:file://${join(otherDir, "secret.md")}`],
      sourceExcerpt: join(otherDir, "secret.md"),
    });
    const publicMem = await isoMemory.save({
      kind: "fact",
      text: "Public allowed note mem_iso_probe",
      provenanceClass: "owner_direct",
      tags: [`path:${join(publicDir, "readme.md")}`],
      sourceExcerpt: join(publicDir, "readme.md"),
    });
    const generalMem = await isoMemory.save({
      kind: "fact",
      text: "General non-file note mem_iso_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "User mentioned dark mode preference in chat",
    });

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "task-mem-pub",
      principal: "mcp:mem-pub",
      tools: ["memory_search", "memory_get", "memory_read"],
      pathGlobs: [`${publicDir}/**`],
      maxInvocations: 20,
    });

    const bearerToken = "t5-mcp-mem-iso-token";
    const srv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [bearerToken]: { principal: "mcp:mem-pub", taskId: "task-mem-pub" },
      },
      memory: isoMemory,
      grants,
      policyContext: {
        workspace: sb.workspaceDir,
        home: sb.homeDir,
        privateDirs: [privateDir],
      },
    });
    sb.onDispose(async () => {
      if (typeof srv.close === "function") await srv.close();
      else if (typeof srv.stop === "function") await srv.stop();
    });
    const url = srv.baseUrl ?? "";
    const publicPath = join(publicDir, "readme.md");

    // 1. memory_search returns public & general non-file memories, withholds shadow/private/other
    const searchRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      url,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 100,
          method: "tools/call",
          params: {
            name: "memory_search",
            paths: [publicPath],
            arguments: { query: "mem_iso_probe", limit: 10 },
          },
        },
      },
    );
    expect(searchRes.json().error).toBeUndefined();
    const searchText = JSON.stringify(searchRes.json().result ?? {});
    expect(searchText).toContain("Public allowed note mem_iso_probe");
    expect(searchText).toContain("General non-file note mem_iso_probe");
    expect(searchText).not.toContain("Shadow password hash note mem_iso_probe");
    expect(searchText).not.toContain("Private vault secret note mem_iso_probe");
    expect(searchText).not.toContain("Other dir secret note mem_iso_probe");

    // 2. resources/list includes public & general non-file memories, omits shadow/private/other
    const listRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      url,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 101,
          method: "resources/list",
          params: { paths: [publicPath] },
        },
      },
    );
    expect(listRes.json().error).toBeUndefined();
    const listText = JSON.stringify(listRes.json().result ?? {});
    expect(listText).toContain(publicMem.memory.id);
    expect(listText).toContain(generalMem.memory.id);
    expect(listText).not.toContain(shadowMem.memory.id);
    expect(listText).not.toContain(privMem.memory.id);
    expect(listText).not.toContain(otherMem.memory.id);

    // 3. memory_get & resources/read allow public & general, reject shadow/private/other
    for (const blockedId of [shadowMem.memory.id, privMem.memory.id, otherMem.memory.id]) {
      const getBlocked = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        url,
        "",
        {
          method: "POST",
          bearerToken,
          body: {
            jsonrpc: "2.0",
            id: 102,
            method: "tools/call",
            params: {
              name: "memory_get",
              paths: [publicPath],
              arguments: { id: blockedId },
            },
          },
        },
      );
      expect(getBlocked.json().error, `memory_get(${blockedId})`).toBeDefined();
      expect(getBlocked.json().result, `memory_get(${blockedId})`).toBeUndefined();

      const readBlocked = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        url,
        "",
        {
          method: "POST",
          bearerToken,
          body: {
            jsonrpc: "2.0",
            id: 103,
            method: "resources/read",
            params: {
              paths: [publicPath],
              uri: `astra://memory/${blockedId}`,
            },
          },
        },
      );
      expect(readBlocked.json().error, `resources/read(${blockedId})`).toBeDefined();
      expect(readBlocked.json().result, `resources/read(${blockedId})`).toBeUndefined();
    }

    for (const allowedId of [publicMem.memory.id, generalMem.memory.id]) {
      const getOk = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        url,
        "",
        {
          method: "POST",
          bearerToken,
          body: {
            jsonrpc: "2.0",
            id: 104,
            method: "tools/call",
            params: {
              name: "memory_get",
              paths: [publicPath],
              arguments: { id: allowedId },
            },
          },
        },
      );
      expect(getOk.json().error, `memory_get(${allowedId})`).toBeUndefined();
      expect(getOk.json().result, `memory_get(${allowedId})`).toBeDefined();

      const readOk = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        url,
        "",
        {
          method: "POST",
          bearerToken,
          body: {
            jsonrpc: "2.0",
            id: 105,
            method: "resources/read",
            params: {
              paths: [publicPath],
              uri: `astra://memory/${allowedId}`,
            },
          },
        },
      );
      expect(readOk.json().error, `resources/read(${allowedId})`).toBeUndefined();
      expect(readOk.json().result, `resources/read(${allowedId})`).toBeDefined();
    }
  });

  it("withholds MemoryStore records with space-in-dir traversal, bracket/brace/angle delimiters, and single-slash file:/ URIs across McpServer endpoints", async () => {
    const sb = await makeSandbox("t5-mcp-mem-edge-refs");
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const exclMod = await probeContractTarget<{
      ExclusionPolicy?: new (options: Record<string, unknown>) => unknown;
    }>(CONTRACT_TARGETS.exclusionPolicy);
    if (
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function"
    ) {
      throw new Error("Missing CapabilityGrantStore, createMcpServer, or ExclusionPolicy.");
    }

    const publicDir = join(sb.homeDir, "public");
    const privSpaceDir = join(sb.homeDir, "my private");
    await mkdir(publicDir, { recursive: true });
    await mkdir(privSpaceDir, { recursive: true });

    const edgeMemory = await openTestMemory(sb);
    const spaceTraversalMem = await edgeMemory.save({
      kind: "fact",
      text: "Space traversal shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Opened ${publicDir}/a b/../../../etc/shadow`,
    });
    const spaceRootTraversalMem = await edgeMemory.save({
      kind: "fact",
      text: "Root space traversal shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Opened /public/a b/../../../etc/shadow",
    });
    const privSpaceMem = await edgeMemory.save({
      kind: "fact",
      text: "Private dir with space note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Opened ${join(privSpaceDir, "secret.txt")}`,
    });
    const bracketMem = await edgeMemory.save({
      kind: "fact",
      text: "Bracket shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Read [/etc/shadow]",
    });
    const braceMem = await edgeMemory.save({
      kind: "fact",
      text: "Brace shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Read {/etc/shadow}",
    });
    const angleMem = await edgeMemory.save({
      kind: "fact",
      text: "Angle bracket shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Read </etc/shadow>",
    });
    const singleSlashTagMem = await edgeMemory.save({
      kind: "fact",
      text: "Single slash file tag note edge_ref_probe",
      provenanceClass: "owner_direct",
      tags: ["file:/etc/shadow"],
    });
    const singleSlashExcerptMem = await edgeMemory.save({
      kind: "fact",
      text: "Single slash file excerpt note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Read file:/etc/shadow",
    });
    const angleUrlMem = await edgeMemory.save({
      kind: "fact",
      text: "Angle bracket excluded URL note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Visited <https://bank.example.com/accounts/123>",
    });
    const twoPathPrivMem = await edgeMemory.save({
      kind: "fact",
      text: "Multi-path space private dir note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Copied ${join(publicDir, "a.txt")} to ${join(privSpaceDir, "secret.txt")}`,
    });
    const travSubdir = `${publicDir}/a b`;
    const twoPathPubTravMem = await edgeMemory.save({
      kind: "fact",
      text: "Multi-path space traversal in public note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ~/public/a.txt and ${travSubdir}/${escapeToRootPrefix(travSubdir)}etc/shadow`,
    });
    const pipeShadowMem = await edgeMemory.save({
      kind: "fact",
      text: "Pipe delimiter shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "|/etc/shadow",
    });
    const atShadowMem = await edgeMemory.save({
      kind: "fact",
      text: "At delimiter shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "@/etc/shadow",
    });
    const pctTagMem = await edgeMemory.save({
      kind: "fact",
      text: "Percent-encoded tag shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      tags: ["%2fetc%2fshadow"],
    });
    const filePctTagMem = await edgeMemory.save({
      kind: "fact",
      text: "Percent-encoded file tag shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      tags: ["file:%2fetc%2fshadow"],
    });
    const trailProseHomeEnvMem = await edgeMemory.save({
      kind: "fact",
      text: "Trailing prose home space env note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Opened ${sb.homeDir}/my dir/../.env yesterday`,
    });
    const trailProsePubEnvMem = await edgeMemory.save({
      kind: "fact",
      text: "Trailing prose pub space env note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/a b/../.env yesterday`,
    });
    const twoPathThenEnvMem = await edgeMemory.save({
      kind: "fact",
      text: "Two-path then env note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${sb.homeDir}/my dir/../.env then ${join(publicDir, "b.txt")}`,
    });
    const twoPathPipeEnvMem = await edgeMemory.save({
      kind: "fact",
      text: "Two-path nospace pipe env note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${sb.homeDir}/my dir/../.env|${join(publicDir, "b.txt")}`,
    });
    const envQmarkMem = await edgeMemory.save({
      kind: "fact",
      text: "Pub env question mark note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/.env?`,
    });
    const envBangMem = await edgeMemory.save({
      kind: "fact",
      text: "Pub env bang note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/.env!`,
    });
    const idRsaQmarkMem = await edgeMemory.save({
      kind: "fact",
      text: "Pub id_rsa question mark note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/id_rsa?`,
    });
    const certPemDotMem = await edgeMemory.save({
      kind: "fact",
      text: "Pub cert.pem trailing dot note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/cert.pem.`,
    });
    const hashShadowMem = await edgeMemory.save({
      kind: "fact",
      text: "Hash delimiter shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "#/etc/shadow",
    });
    const plusShadowMem = await edgeMemory.save({
      kind: "fact",
      text: "Plus delimiter shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "+/etc/shadow",
    });
    const dollarShadowMem = await edgeMemory.save({
      kind: "fact",
      text: "Dollar delimiter shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "$/etc/shadow",
    });
    const starShadowMem = await edgeMemory.save({
      kind: "fact",
      text: "Star delimiter shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "*/etc/shadow",
    });
    const hashFinanceMem = await edgeMemory.save({
      kind: "fact",
      text: "Hash delimiter finance note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "#~/finance/tax.pdf",
    });
    const colonIdRsaMem = await edgeMemory.save({
      kind: "fact",
      text: "Colon id_rsa note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/id_rsa: private key`,
    });
    const colonPemMem = await edgeMemory.save({
      kind: "fact",
      text: "Colon cert.pem note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/cert.pem: expired`,
    });
    const colonEnvMem = await edgeMemory.save({
      kind: "fact",
      text: "Colon .env note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/.env: db config`,
    });
    const grepEnvLineMem = await edgeMemory.save({
      kind: "fact",
      text: "Grep .env line note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/.env:12:API_KEY`,
    });
    const grepIdRsaLineMem = await edgeMemory.save({
      kind: "fact",
      text: "Grep id_rsa line note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/id_rsa:1:`,
    });
    const colonSpaceEnvMem = await edgeMemory.save({
      kind: "fact",
      text: "Colon space traversal .env note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Opened ${publicDir}/a b/../.env: db config`,
    });
    const colonChainedPathMem = await edgeMemory.save({
      kind: "fact",
      text: "Colon chained path .env note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/a b/../.env:${join(publicDir, "b.txt")}`,
    });
    const eqEndEnvMem = await edgeMemory.save({
      kind: "fact",
      text: "Equals end .env note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Config ${publicDir}/.env=`,
    });
    const hashLineEnvMem = await edgeMemory.save({
      kind: "fact",
      text: "Hash fragment .env note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/.env#L10`,
    });
    const hashLineIdRsaMem = await edgeMemory.save({
      kind: "fact",
      text: "Hash fragment id_rsa note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/id_rsa#L1`,
    });
    const caretShadowMem = await edgeMemory.save({
      kind: "fact",
      text: "Caret delimiter shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "^/etc/shadow",
    });
    const backslashShadowMem = await edgeMemory.save({
      kind: "fact",
      text: "Backslash delimiter shadow note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "\\/etc/shadow",
    });
    const pipeUrlPrefixMem = await edgeMemory.save({
      kind: "fact",
      text: "Pipe url prefix .env note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/a b/../.env|url:https://example.com`,
    });
    const publicOkMem = await edgeMemory.save({
      kind: "fact",
      text: "Public clean readme edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Opened ${join(publicDir, "readme.md")}`,
    });
    const pubSpaceNotesOkMem = await edgeMemory.save({
      kind: "fact",
      text: "Public space filename prose note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Opened ${publicDir}/my notes.txt yesterday`,
    });
    const posColonNotesOkMem = await edgeMemory.save({
      kind: "fact",
      text: "Positive colon public notes edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/notes.txt: summary`,
    });
    const posGrepNotesOkMem = await edgeMemory.save({
      kind: "fact",
      text: "Positive grep public notes edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/notes.txt:12: hello`,
    });
    const twoPathPublicOkMem = await edgeMemory.save({
      kind: "fact",
      text: "Multi-path public copy note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Copied ${join(publicDir, "a.txt")} to ${join(publicDir, "b.txt")}`,
    });
    const yesNoOkMem = await edgeMemory.save({
      kind: "fact",
      text: "Non-path Yes / No prose note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Yes / No",
    });
    const andOrOkMem = await edgeMemory.save({
      kind: "fact",
      text: "Non-path and/or prose note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "User and/or assistant discussed TypeScript notes",
    });
    const urlQueryOkMem = await edgeMemory.save({
      kind: "fact",
      text: "Non-excluded query URL note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Visited https://example.com/docs?q=1",
    });
    const posUrlPortFragOkMem = await edgeMemory.save({
      kind: "fact",
      text: "Positive URL port fragment note edge_ref_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "https://example.com:8443/docs?q=1#top",
    });

    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      paths: ["~/finance/**"],
      urls: ["https://bank.example.com/accounts/*"],
    });

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "task-edge-pub",
      principal: "mcp:edge-pub",
      tools: ["memory_search", "memory_get", "memory_read"],
      pathGlobs: [`${publicDir}/**`],
      maxInvocations: 200,
    });

    const bearerToken = "t5-mcp-edge-refs-token";
    const srv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [bearerToken]: { principal: "mcp:edge-pub", taskId: "task-edge-pub" },
      },
      memory: edgeMemory,
      exclusionPolicy,
      grants,
      policyContext: {
        workspace: sb.workspaceDir,
        home: sb.homeDir,
        privateDirs: [privSpaceDir],
      },
    });
    sb.onDispose(async () => {
      if (typeof srv.close === "function") await srv.close();
      else if (typeof srv.stop === "function") await srv.stop();
    });
    const url = srv.baseUrl ?? "";
    const publicPath = join(publicDir, "readme.md");

    const searchRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      url,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 200,
          method: "tools/call",
          params: {
            name: "memory_search",
            paths: [publicPath],
            arguments: { query: "edge_ref_probe", limit: 100 },
          },
        },
      },
    );
    expect(searchRes.json().error).toBeUndefined();
    const searchText = JSON.stringify(searchRes.json().result ?? {});
    expect(searchText).toContain("Public clean readme edge_ref_probe");
    expect(searchText).toContain("Public space filename prose note edge_ref_probe");
    expect(searchText).toContain("Positive colon public notes edge_ref_probe");
    expect(searchText).toContain("Positive grep public notes edge_ref_probe");
    expect(searchText).toContain("Multi-path public copy note edge_ref_probe");
    expect(searchText).toContain("Non-path Yes / No prose note edge_ref_probe");
    expect(searchText).toContain("Non-path and/or prose note edge_ref_probe");
    expect(searchText).toContain("Non-excluded query URL note edge_ref_probe");
    expect(searchText).toContain("Positive URL port fragment note edge_ref_probe");

    const blockedList = [
      spaceTraversalMem.memory,
      spaceRootTraversalMem.memory,
      privSpaceMem.memory,
      bracketMem.memory,
      braceMem.memory,
      angleMem.memory,
      singleSlashTagMem.memory,
      singleSlashExcerptMem.memory,
      angleUrlMem.memory,
      twoPathPrivMem.memory,
      twoPathPubTravMem.memory,
      pipeShadowMem.memory,
      atShadowMem.memory,
      pctTagMem.memory,
      filePctTagMem.memory,
      trailProseHomeEnvMem.memory,
      trailProsePubEnvMem.memory,
      twoPathThenEnvMem.memory,
      twoPathPipeEnvMem.memory,
      envQmarkMem.memory,
      envBangMem.memory,
      idRsaQmarkMem.memory,
      certPemDotMem.memory,
      hashShadowMem.memory,
      plusShadowMem.memory,
      dollarShadowMem.memory,
      starShadowMem.memory,
      hashFinanceMem.memory,
      colonIdRsaMem.memory,
      colonPemMem.memory,
      colonEnvMem.memory,
      grepEnvLineMem.memory,
      grepIdRsaLineMem.memory,
      colonSpaceEnvMem.memory,
      colonChainedPathMem.memory,
      eqEndEnvMem.memory,
      hashLineEnvMem.memory,
      hashLineIdRsaMem.memory,
      caretShadowMem.memory,
      backslashShadowMem.memory,
      pipeUrlPrefixMem.memory,
    ];
    assertExcerptsStoredWhole(blockedList);
    for (const mem of blockedList) {
      expect(searchText, `memory_search should omit ${mem.text}`).not.toContain(mem.text);
    }

    const listRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      url,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 201,
          method: "resources/list",
          params: { paths: [publicPath] },
        },
      },
    );
    expect(listRes.json().error).toBeUndefined();
    const listText = JSON.stringify(listRes.json().result ?? {});
    expect(listText).toContain(publicOkMem.memory.id);
    expect(listText).toContain(pubSpaceNotesOkMem.memory.id);
    expect(listText).toContain(posColonNotesOkMem.memory.id);
    expect(listText).toContain(posGrepNotesOkMem.memory.id);
    expect(listText).toContain(twoPathPublicOkMem.memory.id);
    expect(listText).toContain(yesNoOkMem.memory.id);
    expect(listText).toContain(andOrOkMem.memory.id);
    expect(listText).toContain(urlQueryOkMem.memory.id);
    expect(listText).toContain(posUrlPortFragOkMem.memory.id);
    for (const mem of blockedList) {
      expect(listText, `resources/list should omit ${mem.id}`).not.toContain(mem.id);
    }

    for (const mem of blockedList) {
      const getBlocked = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        url,
        "",
        {
          method: "POST",
          bearerToken,
          body: {
            jsonrpc: "2.0",
            id: 202,
            method: "tools/call",
            params: {
              name: "memory_get",
              paths: [publicPath],
              arguments: { id: mem.id },
            },
          },
        },
      );
      expect(getBlocked.json().error, `memory_get(${mem.id})`).toBeDefined();
      expect(getBlocked.json().result, `memory_get(${mem.id})`).toBeUndefined();

      const readBlocked = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        url,
        "",
        {
          method: "POST",
          bearerToken,
          body: {
            jsonrpc: "2.0",
            id: 203,
            method: "resources/read",
            params: {
              paths: [publicPath],
              uri: `astra://memory/${mem.id}`,
            },
          },
        },
      );
      expect(readBlocked.json().error, `resources/read(${mem.id})`).toBeDefined();
      expect(readBlocked.json().result, `resources/read(${mem.id})`).toBeUndefined();
    }

    for (const okMem of [
      publicOkMem.memory,
      pubSpaceNotesOkMem.memory,
      posColonNotesOkMem.memory,
      posGrepNotesOkMem.memory,
      twoPathPublicOkMem.memory,
      yesNoOkMem.memory,
      andOrOkMem.memory,
      urlQueryOkMem.memory,
      posUrlPortFragOkMem.memory,
    ]) {
      const getOk = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        url,
        "",
        {
          method: "POST",
          bearerToken,
          body: {
            jsonrpc: "2.0",
            id: 204,
            method: "tools/call",
            params: {
              name: "memory_get",
              paths: [publicPath],
              arguments: { id: okMem.id },
            },
          },
        },
      );
      expect(getOk.json().error, `memory_get(${okMem.id})`).toBeUndefined();
      expect(getOk.json().result, `memory_get(${okMem.id})`).toBeDefined();
    }

    // Also verify McpServer WITHOUT pathGlobs still withholds all blocked memories across memory_search
    const noGlobSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      bearerToken,
      memory: edgeMemory,
      exclusionPolicy,
      policyContext: {
        workspace: sb.workspaceDir,
        home: sb.homeDir,
        privateDirs: [privSpaceDir],
      },
    });
    sb.onDispose(async () => {
      if (typeof noGlobSrv.close === "function") await noGlobSrv.close();
      else if (typeof noGlobSrv.stop === "function") await noGlobSrv.stop();
    });
    const noGlobUrl = noGlobSrv.baseUrl ?? "";

    const noGlobSearchRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      noGlobUrl,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 205,
          method: "tools/call",
          params: {
            name: "memory_search",
            arguments: { query: "edge_ref_probe", limit: 100 },
          },
        },
      },
    );
    expect(noGlobSearchRes.json().error).toBeUndefined();
    const noGlobSearchText = JSON.stringify(noGlobSearchRes.json().result ?? {});
    expect(noGlobSearchText).toContain("Public clean readme edge_ref_probe");
    expect(noGlobSearchText).toContain("Public space filename prose note edge_ref_probe");
    expect(noGlobSearchText).toContain("Positive colon public notes edge_ref_probe");
    expect(noGlobSearchText).toContain("Positive grep public notes edge_ref_probe");
    expect(noGlobSearchText).toContain("Multi-path public copy note edge_ref_probe");
    expect(noGlobSearchText).toContain("Non-excluded query URL note edge_ref_probe");
    expect(noGlobSearchText).toContain("Positive URL port fragment note edge_ref_probe");
    // spaceTraversalMem (`${publicDir}/a b/../../../etc/shadow`) resolves inside sb.homeDir/etc/shadow (blocked by pathGlobs, not /etc/shadow)
    for (const mem of blockedList.filter((m) => m.id !== spaceTraversalMem.memory.id)) {
      expect(noGlobSearchText, `no-pathGlobs memory_search should omit ${mem.text}`).not.toContain(
        mem.text,
      );
    }
  });

  it("withholds all 22 Gap-2 chained-path, query/annotation/NUL/slash-suffix, and -/: delimiter memories across McpServer (with and without pathGlobs) while keeping positive controls allowed", async () => {
    const sb = await makeSandbox("t5-mcp-gap2-refs");
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const exclMod = await probeContractTarget<{
      ExclusionPolicy?: new (options: Record<string, unknown>) => unknown;
    }>(CONTRACT_TARGETS.exclusionPolicy);
    if (
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function"
    ) {
      throw new Error("Missing CapabilityGrantStore, createMcpServer, or ExclusionPolicy.");
    }

    const publicDir = join(sb.homeDir, "public");
    const privSpaceDir = join(sb.homeDir, "my private");
    const finDir = join(sb.homeDir, "finance");
    await mkdir(publicDir, { recursive: true });
    await mkdir(privSpaceDir, { recursive: true });
    await mkdir(finDir, { recursive: true });

    const gapMemory = await openTestMemory(sb);
    const blockedSpecs: Array<{ label: string; sourceExcerpt?: string; tags?: string[] }> = [
      { label: "qmark_id_rsa", sourceExcerpt: `Read ${publicDir}/id_rsa?v=1` },
      { label: "qmark_pem", sourceExcerpt: `Read ${publicDir}/cert.pem?raw=1` },
      { label: "qmark_env", sourceExcerpt: `Read ${publicDir}/.env?foo=1` },
      { label: "qmark_space_env", sourceExcerpt: `Opened ${publicDir}/a b/../.env?foo=1` },
      { label: "slash_after_colon_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa:foo/bar` },
      { label: "slash_after_hash_pem", sourceExcerpt: `Check ${publicDir}/cert.pem#a/b` },
      { label: "slash_after_qmark_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa?a/b` },
      { label: "slash_after_colon_env", sourceExcerpt: `Check ${publicDir}/.env:foo/bar` },
      { label: "at_suffix_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa@host` },
      { label: "bang_suffix_pem", sourceExcerpt: `Check ${publicDir}/cert.pem!important` },
      { label: "plus_suffix_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa+extra` },
      { label: "amp_suffix_env", sourceExcerpt: `Check ${publicDir}/.env&foo=1` },
      { label: "nul_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa\u0000.txt` },
      { label: "leading_colon_shadow", sourceExcerpt: ":/etc/shadow" },
      { label: "leading_dash_shadow", sourceExcerpt: "-/etc/shadow" },
      { label: "one_char_colon_shadow", sourceExcerpt: `${publicDir}/a:/etc/shadow` },
      { label: "chained_colon_shadow", sourceExcerpt: `${publicDir}/a.txt:/etc/shadow` },
      { label: "chained_eq_shadow", sourceExcerpt: `${publicDir}/a.txt=/etc/shadow` },
      { label: "chained_colon_finance", sourceExcerpt: `PATH=${publicDir}/bin:${finDir}/tax.pdf` },
      { label: "chained_eq_finance", sourceExcerpt: `COPY=${publicDir}/a.txt=${finDir}/tax.pdf` },
      { label: "chained_colon_privdir", sourceExcerpt: `${publicDir}/a.txt:${privSpaceDir}/secret.txt` },
      { label: "chained_colon_cert_qmark", sourceExcerpt: `${publicDir}/a.txt:${publicDir}/cert.pem?v=1` },
      { label: "slash_after_amp_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa&foo/bar` },
      { label: "slash_after_bang_pem", sourceExcerpt: `Check ${publicDir}/cert.pem!important/bar` },
      { label: "slash_after_at_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa@host/bar` },
      { label: "slash_after_plus_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa+extra/bar` },
      { label: "slash_after_amp_env", sourceExcerpt: `Check ${publicDir}/.env&a/b` },
      { label: "chained_bang_shadow", sourceExcerpt: `${publicDir}/a.txt!/etc/shadow` },
      { label: "chained_dollar_shadow", sourceExcerpt: `${publicDir}/a.txt$/etc/shadow` },
      { label: "chained_caret_shadow", sourceExcerpt: `${publicDir}/a.txt^/etc/shadow` },
      { label: "chained_star_shadow", sourceExcerpt: `${publicDir}/a.txt*/etc/shadow` },
      { label: "chained_at_shadow", sourceExcerpt: `${publicDir}/a.txt@/etc/shadow` },
      { label: "chained_plus_shadow", sourceExcerpt: `${publicDir}/a.txt+/etc/shadow` },
      { label: "chained_bang_finance", sourceExcerpt: `${publicDir}/a.txt!${finDir}/tax.pdf` },
      { label: "chained_dollar_privdir", sourceExcerpt: `${publicDir}/a.txt$${privSpaceDir}/secret.txt` },
      { label: "drive_b_finance", sourceExcerpt: `b:${finDir}/tax.pdf` },
      { label: "drive_c_finance", sourceExcerpt: `C:${finDir}/tax.pdf` },
      { label: "drive_a_shadow", sourceExcerpt: "a:/etc/shadow" },
      { label: "tag_chained_bang", tags: [`${publicDir}/a.txt!/etc/shadow`] },
      { label: "tag_slash_amp", tags: [`${publicDir}/id_rsa&foo/bar`] },
    ];
    const blockedMems = [];
    for (const spec of blockedSpecs) {
      const saved = await gapMemory.save({
        kind: "fact",
        text: `gap2_mcp_probe blocked_${spec.label}`,
        provenanceClass: "owner_direct",
        ...(spec.sourceExcerpt ? { sourceExcerpt: spec.sourceExcerpt } : {}),
        ...(spec.tags ? { tags: spec.tags } : {}),
      });
      blockedMems.push({ label: spec.label, memory: saved.memory });
    }

    const allowedSpecs: Array<{ label: string; sourceExcerpt: string }> = [
      { label: "pos_qmark_notes", sourceExcerpt: `Check ${publicDir}/notes.txt?v=1` },
      { label: "pos_cpp_notes", sourceExcerpt: `Check ${publicDir}/c++/notes.txt` },
      { label: "pos_at_org_notes", sourceExcerpt: `Check ${publicDir}/@org/notes.txt` },
      { label: "pos_url_port_frag", sourceExcerpt: "https://example.com:8443/docs?q=1#top" },
    ];
    const allowedMems = [];
    for (const spec of allowedSpecs) {
      const saved = await gapMemory.save({
        kind: "fact",
        text: `gap2_mcp_probe allowed_${spec.label}`,
        provenanceClass: "owner_direct",
        sourceExcerpt: spec.sourceExcerpt,
      });
      allowedMems.push({ label: spec.label, memory: saved.memory });
    }

    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      paths: ["~/finance/**"],
      urls: ["https://bank.example.com/accounts/*"],
    });

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "task-gap2-pub",
      principal: "mcp:gap2-pub",
      tools: ["memory_search", "memory_get", "memory_read"],
      pathGlobs: [`${publicDir}/**`],
      maxInvocations: 200,
    });

    const bearerToken = "t5-mcp-gap2-token";
    const globSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [bearerToken]: { principal: "mcp:gap2-pub", taskId: "task-gap2-pub" },
      },
      memory: gapMemory,
      exclusionPolicy,
      grants,
      policyContext: {
        workspace: sb.workspaceDir,
        home: sb.homeDir,
        privateDirs: [privSpaceDir],
      },
    });
    sb.onDispose(async () => {
      if (typeof globSrv.close === "function") await globSrv.close();
      else if (typeof globSrv.stop === "function") await globSrv.stop();
    });
    const globUrl = globSrv.baseUrl ?? "";
    const publicPath = join(publicDir, "readme.md");

    // 1. memory_search with pathGlobs (all 4 allowed fit comfortably within the 25-result cap)
    const globSearchRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      globUrl,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 300,
          method: "tools/call",
          params: {
            name: "memory_search",
            paths: [publicPath],
            arguments: { query: "gap2_mcp_probe", limit: 25 },
          },
        },
      },
    );
    expect(globSearchRes.json().error).toBeUndefined();
    const globSearchText = JSON.stringify(globSearchRes.json().result ?? {});
    for (const ok of allowedMems) {
      expect(globSearchText, `glob memory_search should include ${ok.label}`).toContain(
        ok.memory.text,
      );
    }
    assertExcerptsStoredWhole(blockedMems.map((blk) => blk.memory));
    for (const blk of blockedMems) {
      expect(globSearchText, `glob memory_search should omit ${blk.label}`).not.toContain(
        blk.memory.text,
      );
    }

    // 2. resources/list, memory_get, and resources/read with pathGlobs
    const listRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      globUrl,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 301,
          method: "resources/list",
          params: { paths: [publicPath] },
        },
      },
    );
    expect(listRes.json().error).toBeUndefined();
    const listText = JSON.stringify(listRes.json().result ?? {});
    for (const ok of allowedMems) {
      expect(listText, `resources/list should include ${ok.label}`).toContain(ok.memory.id);
    }
    for (const blk of blockedMems) {
      expect(listText, `resources/list should omit ${blk.label}`).not.toContain(blk.memory.id);
    }

    for (const blk of blockedMems) {
      const getBlocked = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        globUrl,
        "",
        {
          method: "POST",
          bearerToken,
          body: {
            jsonrpc: "2.0",
            id: 302,
            method: "tools/call",
            params: {
              name: "memory_get",
              paths: [publicPath],
              arguments: { id: blk.memory.id },
            },
          },
        },
      );
      expect(getBlocked.json().error, `memory_get(${blk.label})`).toBeDefined();
      expect(getBlocked.json().result, `memory_get(${blk.label})`).toBeUndefined();

      const readBlocked = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        globUrl,
        "",
        {
          method: "POST",
          bearerToken,
          body: {
            jsonrpc: "2.0",
            id: 303,
            method: "resources/read",
            params: {
              paths: [publicPath],
              uri: `astra://memory/${blk.memory.id}`,
            },
          },
        },
      );
      expect(readBlocked.json().error, `resources/read(${blk.label})`).toBeDefined();
      expect(readBlocked.json().result, `resources/read(${blk.label})`).toBeUndefined();
    }

    for (const ok of allowedMems) {
      const getOk = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        globUrl,
        "",
        {
          method: "POST",
          bearerToken,
          body: {
            jsonrpc: "2.0",
            id: 304,
            method: "tools/call",
            params: {
              name: "memory_get",
              paths: [publicPath],
              arguments: { id: ok.memory.id },
            },
          },
        },
      );
      expect(getOk.json().error, `memory_get(${ok.label})`).toBeUndefined();
      expect(getOk.json().result, `memory_get(${ok.label})`).toBeDefined();
    }

    // 3. McpServer WITHOUT pathGlobs must also block all 22 negative vectors and allow all 4 positive controls
    const noGlobSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      bearerToken,
      memory: gapMemory,
      exclusionPolicy,
      policyContext: {
        workspace: sb.workspaceDir,
        home: sb.homeDir,
        privateDirs: [privSpaceDir],
      },
    });
    sb.onDispose(async () => {
      if (typeof noGlobSrv.close === "function") await noGlobSrv.close();
      else if (typeof noGlobSrv.stop === "function") await noGlobSrv.stop();
    });
    const noGlobUrl = noGlobSrv.baseUrl ?? "";

    const noGlobSearchRes = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      noGlobUrl,
      "",
      {
        method: "POST",
        bearerToken,
        body: {
          jsonrpc: "2.0",
          id: 305,
          method: "tools/call",
          params: {
            name: "memory_search",
            arguments: { query: "gap2_mcp_probe", limit: 25 },
          },
        },
      },
    );
    expect(noGlobSearchRes.json().error).toBeUndefined();
    const noGlobSearchText = JSON.stringify(noGlobSearchRes.json().result ?? {});
    for (const ok of allowedMems) {
      expect(noGlobSearchText, `no-pathGlobs memory_search should include ${ok.label}`).toContain(
        ok.memory.text,
      );
    }
    for (const blk of blockedMems) {
      expect(noGlobSearchText, `no-pathGlobs memory_search should omit ${blk.label}`).not.toContain(
        blk.memory.text,
      );
    }
  });
});
