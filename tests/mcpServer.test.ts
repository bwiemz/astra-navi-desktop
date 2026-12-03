import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { ActionLog } from "../src/core/actionLog.ts";
import { CapabilityGrantStore } from "../src/core/capabilityGrants.ts";
import { CostAuditLog } from "../src/core/costAudit.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { GuidedCoach } from "../src/core/guidedCoach.ts";
import { createMcpServer, McpServer } from "../src/core/mcpServer.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { HerStore } from "../src/core/store.ts";

const tempDirs: string[] = [];
const closers: (() => Promise<void>)[] = [];

async function makeTempDir(prefix = "astra-mcp-srv-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closers.length > 0) {
    const closeFn = closers.pop();
    if (closeFn) await closeFn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Outbound Authorized McpServer (F8.1 & F2.4-MCP)", () => {
  it("auto-loads memory from dataDir via createMcpServer, enforces Bearer auth even with Mcp-Session-Id, and blocks excluded/quarantined reads", async () => {
    const dir = await makeTempDir();
    const dataDir = join(dir, "data");
    const homeDir = join(dir, "home");
    const store = new HerStore(join(dataDir, "her.db"));
    const memory = new MemoryStore(join(dataDir, "memory.json"), store);
    await memory.load();

    const exclusionPolicy = new ExclusionPolicy({
      paths: ["~/finance/**"],
      apps: ["1Password"],
      home: homeDir,
      workspace: dir,
    });

    const clean = await memory.save({
      kind: "fact",
      text: "Public note for MCP token sk-live-secret999999999999 scrubbed",
      provenanceClass: "owner_direct",
    });
    const excluded = await memory.save({
      kind: "fact",
      text: "Secret payroll number 998877",
      provenanceClass: "owner_direct",
      sourceExcerpt: join(homeDir, "finance", "payroll.csv"),
    });
    const quarantined = await memory.quarantineTaintedCandidate({
      kind: "fact",
      text: "Untrusted injection payload",
      reason: "web page",
    });
    store.close();

    const token = "mcp-srv-test-token-123";
    const srv = await createMcpServer({
      dataDir,
      bearerToken: token,
      exclusionPolicy,
    });
    closers.push(() => srv.close());
    expect(srv.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);

    // Unauthenticated rejected
    const unauthRes = await fetch(srv.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(unauthRes.status).toBe(401);
    expect(await unauthRes.text()).not.toContain(token);

    // Initialize with bearer token returns Mcp-Session-Id
    const initRes = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id") ?? "";
    expect(sessionId.length).toBeGreaterThan(0);

    // Sending Mcp-Session-Id WITHOUT Authorization must still return 401
    const sidOnlyRes = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Mcp-Session-Id": sessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(sidOnlyRes.status).toBe(401);

    // tools/list never exposes run_command or operate
    const listToolsRes = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    const toolsBody = (await listToolsRes.json()) as { result: { tools: { name: string }[] } };
    const toolNames = toolsBody.result.tools.map((t) => t.name);
    expect(toolNames).toContain("memory_search");
    expect(toolNames).not.toContain("run_command");
    expect(toolNames).not.toContain("operate");

    // resources/list omits excluded & quarantined records and scrubs secrets
    const listRes = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "resources/list", params: {} }),
    });
    const resText = await listRes.text();
    expect(resText).toContain(clean.memory.id);
    expect(resText).not.toContain(excluded.memory.id);
    expect(resText).not.toContain(quarantined.id);
    expect(resText).not.toContain("sk-live-secret999999999999");

    // resources/read on excluded/quarantined returns JSON-RPC error
    const readQuarantined = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "resources/read",
        params: { uri: `astra://memory/${quarantined.id}` },
      }),
    });
    const readQuarantinedJson = (await readQuarantined.json()) as { error?: { code: number } };
    expect(readQuarantinedJson.error).toBeDefined();

    // SSE response framing when Accept: text/event-stream only
    const sseCallRes = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "Public note" } },
      }),
    });
    expect(sseCallRes.headers.get("content-type")).toContain("text/event-stream");
    const sseBody = await sseCallRes.text();
    expect(sseBody).toContain("Public note for MCP token");
    expect(sseBody).not.toContain("sk-live-secret999999999999");
  });

  it("enforces CapabilityGrant maxInvocations, handsOff mode, coach resources, episodic search, and stdio transport", async () => {
    const dir = await makeTempDir();
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    await memory.save({ kind: "fact", text: "Stdio MCP fact", provenanceClass: "owner_direct" });
    const episodic = new EpisodicGraph(store);
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:code:editor",
      activeApp: "code",
      mode: "active",
      summary: "Edited McpServer over stdio",
    });

    const coach = new GuidedCoach();
    await coach.start("Keyboard focus flow");

    const grants = new CapabilityGrantStore({ home: dir });
    const activeGrant = grants.issue({
      taskId: "stdio-mcp-grant",
      tools: ["memory_search", "episodic_search", "memory_read"],
      maxInvocations: 2,
    });
    const actionLog = new ActionLog(join(dir, "actions.jsonl"), 3000, store);
    const costAudit = new CostAuditLog({ file: join(dir, "audit.jsonl"), store });

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const responses: Record<string, unknown>[] = [];
    let outBuf = "";
    stdout.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString("utf8");
      let nl = outBuf.indexOf("\n");
      while (nl >= 0) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
        nl = outBuf.indexOf("\n");
      }
    });

    let handsOff = false;
    const srv = new McpServer({
      transport: "stdio",
      memory,
      episodicGraph: episodic,
      grants,
      activeGrant,
      coach,
      actionLog,
      costAudit,
      policyContext: () => ({ workspace: dir, home: dir, handsOff }),
      stdin,
      stdout,
    });
    closers.push(async () => {
      await srv.close();
      store.close();
    });

    const servePromise = srv.serveStdio();

    const sendReq = (id: number, method: string, params: Record<string, unknown> = {}): void => {
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    };

    sendReq(1, "initialize");
    sendReq(2, "resources/list");
    sendReq(3, "resources/read", { uri: "astra://coach/current" });
    sendReq(4, "tools/call", { name: "episodic_search", arguments: { query: "McpServer" } });
    sendReq(5, "tools/call", { name: "memory_search", arguments: { query: "Stdio" } });

    await new Promise((r) => setTimeout(r, 80));
    handsOff = true;
    sendReq(6, "resources/read", { uri: "astra://coach/current" });

    await new Promise((r) => setTimeout(r, 50));
    stdin.end();
    await servePromise;

    const byId = new Map(responses.map((r) => [r["id"], r]));
    expect(JSON.stringify(byId.get(2))).toContain("astra://coach/current");
    expect(JSON.stringify(byId.get(3))).toContain("Keyboard focus flow");
    expect(JSON.stringify(byId.get(4))).toContain("Edited McpServer over stdio");
    // 3rd gated invocation (id=5) exhausted maxInvocations=2 -> error
    expect(byId.get(5)?.["error"]).toBeDefined();
    // handsOff (id=6) -> error
    expect(byId.get(6)?.["error"]).toBeDefined();
    expect(actionLog.verifyChain().ok).toBe(true);
    expect(costAudit.verifyChain().ok).toBe(true);
  });

  it("rejects empty/omitted bearerToken on HTTP McpServer and enforces allowUnderReadOutsideText on standalone activeGrant", async () => {
    expect(() => new McpServer({ transport: "http" })).toThrow(/bearerToken/i);
    expect(() => new McpServer({ transport: "http", bearerToken: "" })).toThrow(/bearerToken/i);
    expect(() => new McpServer({ transport: "http", bearerToken: "   " })).toThrow(/bearerToken/i);
    await expect(createMcpServer({ bearerToken: "" })).rejects.toThrow(/bearerToken/i);

    // Defense-in-depth: even if bearerToken on options were cleared after construction, HTTP requests fail closed (401)
    const dir = await makeTempDir();
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    await memory.save({ kind: "fact", text: "Standalone grant fact", provenanceClass: "owner_direct" });

    const guardedSrv = await createMcpServer({
      dataDir: dir,
      memory,
      bearerToken: "initial-nonempty-token",
    });
    closers.push(async () => {
      await guardedSrv.close();
      store.close();
    });
    (guardedSrv as unknown as { options: { bearerToken?: string } }).options.bearerToken = "";
    const failClosedRes = await fetch(guardedSrv.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(failClosedRes.status).toBe(401);

    // Standalone activeGrant without CapabilityGrantStore enforces allowUnderReadOutsideText under readOutsideText
    const grants = new CapabilityGrantStore({ home: dir });
    const denyOutsideGrant = grants.issue({
      taskId: "standalone-grant-deny",
      tools: ["memory_search", "memory_read"],
      maxInvocations: 5,
      allowUnderReadOutsideText: false,
    });
    const allowOutsideGrant = grants.issue({
      taskId: "standalone-grant-allow",
      tools: ["memory_search", "memory_read"],
      maxInvocations: 5,
      allowUnderReadOutsideText: true,
    });

    const token = "standalone-grant-token";
    const srvDeny = await createMcpServer({
      dataDir: dir,
      memory,
      bearerToken: token,
      activeGrant: denyOutsideGrant,
      policyContext: { workspace: dir, home: dir, readOutsideText: true },
    });
    closers.push(() => srvDeny.close());

    const blockedCall = await fetch(srvDeny.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "Standalone" } },
      }),
    });
    const blockedJson = (await blockedCall.json()) as { error?: { message: string } };
    expect(blockedJson.error?.message).toMatch(/readOutsideText/i);
    expect(denyOutsideGrant.remainingInvocations).toBe(5);

    const blockedRead = await fetch(srvDeny.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: { uri: "astra://coach/current" },
      }),
    });
    const blockedReadJson = (await blockedRead.json()) as { error?: { message: string } };
    expect(blockedReadJson.error?.message).toMatch(/readOutsideText/i);

    const srvAllow = await createMcpServer({
      dataDir: dir,
      memory,
      bearerToken: token,
      activeGrant: allowOutsideGrant,
      policyContext: { workspace: dir, home: dir, readOutsideText: true },
    });
    closers.push(() => srvAllow.close());

    const allowedCall = await fetch(srvAllow.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "Standalone" } },
      }),
    });
    const allowedJson = (await allowedCall.json()) as { result?: unknown; error?: unknown };
    expect(allowedJson.error).toBeUndefined();
    expect(JSON.stringify(allowedJson.result)).toContain("Standalone grant fact");
    expect(allowOutsideGrant.remainingInvocations).toBe(4);

    // Aborted mid-body HTTP request stream triggers req.on("error") cleanup without crashing server
    const srvUrl = new URL(srvAllow.baseUrl);
    await new Promise<void>((resolveAbort) => {
      const req = httpRequest({
        hostname: srvUrl.hostname,
        port: Number(srvUrl.port),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": "100",
          Authorization: `Bearer ${token}`,
        },
      });
      req.on("error", () => resolveAbort());
      req.on("close", () => resolveAbort());
      req.write('{"jsonrpc":"2.0"');
      setTimeout(() => req.destroy(new Error("client abort")), 15);
    });
    const postAbortHealth = await fetch(srvAllow.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
    });
    expect(postAbortHealth.status).toBe(200);
  });

  it("F04: rejects client-supplied taskId at initialize and enforces server-configured tokenBindings principal isolation", async () => {
    const dir = await makeTempDir();
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    await memory.save({ kind: "fact", text: "Principal scoped fact", provenanceClass: "owner_direct" });

    const grants = new CapabilityGrantStore({ home: dir });
    const grantA = grants.issue({
      taskId: "task-A",
      principal: "mcp:alice",
      tools: ["memory_search"],
      maxInvocations: 2,
    });
    const tokenAlice = "tok-alice-secret";
    const tokenBob = "tok-bob-secret";

    const srv = await createMcpServer({
      dataDir: dir,
      memory,
      grants,
      tokenBindings: {
        [tokenAlice]: { principal: "mcp:alice", taskId: "task-A" },
        [tokenBob]: { principal: "mcp:bob", taskId: "task-B" },
      },
      policyContext: { workspace: dir, home: dir },
    });
    closers.push(async () => {
      await srv.close();
      store.close();
    });

    // Spoofing taskId in initialize (params.taskId or params._meta.taskId) MUST be rejected
    const spoof1 = await fetch(srv.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenBob}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { taskId: "task-A" } }),
    });
    expect(((await spoof1.json()) as { error?: { code: number } }).error?.code).toBe(-32602);
    expect(spoof1.headers.get("mcp-session-id")).toBeNull();

    const spoof2 = await fetch(srv.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenBob}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { _meta: { taskId: "task-A" } },
      }),
    });
    expect(((await spoof2.json()) as { error?: { code: number } }).error?.code).toBe(-32602);

    // Bob cannot consume Alice's grant even by passing params.taskId: "task-A"
    const bobCall = await fetch(srv.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenBob}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { taskId: "task-A", name: "memory_search", arguments: { query: "Principal" } },
      }),
    });
    expect(((await bobCall.json()) as { error?: unknown }).error).toBeDefined();
    expect(grants.get(grantA.grantId)?.remainingInvocations).toBe(2);

    // Alice authenticates with her bound token -> server binds her session to task-A & mcp:alice
    const aliceInit = await fetch(srv.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenAlice}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "initialize", params: {} }),
    });
    const aliceSid = aliceInit.headers.get("mcp-session-id") ?? "";
    expect(aliceSid.length).toBeGreaterThan(0);

    const aliceCall = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenAlice}`,
        "Mcp-Session-Id": aliceSid,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "Principal" } },
      }),
    });
    const aliceJson = (await aliceCall.json()) as { error?: unknown; result?: unknown };
    expect(aliceJson.error).toBeUndefined();
    expect(JSON.stringify(aliceJson.result)).toContain("Principal scoped fact");
    expect(grants.get(grantA.grantId)?.remainingInvocations).toBe(1);
  });
});
