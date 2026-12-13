import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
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
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { createMcpServer, McpServer } from "../src/core/mcpServer.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { HerStore } from "../src/core/store.ts";
import { chunkedPieces, filler, plainSocket, postInPieces } from "./helpers/rawHttpPost.ts";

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

  it("reads a refused body to its end before the 413, so the client gets the 413 rather than a reset", async () => {
    // Answering while the client is still sending, then closing, resets the connection, and a
    // reset makes the client's system throw away the 413 it has not read yet (at once on Windows).
    const bearerToken = "mcp-heard-out-token-0123456789abcdef";
    const srv = new McpServer({ transport: "http", bearerToken, maxBodyBytes: 2048 });
    await srv.start();
    closers.push(() => srv.close());
    const url = new URL(srv.baseUrl);
    const port = Number(url.port);
    const head =
      `POST ${url.pathname} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
      `Authorization: Bearer ${bearerToken}\r\nContent-Type: application/json\r\n`;

    // 5 KiB: over the 2 KiB cap, well within what is read so that the refusal can be read.
    const { pieces, length } = filler(5, 1024);
    const declared = await postInPieces(
      plainSocket(port),
      `${head}Content-Length: ${length}\r\n\r\n`,
      pieces,
    );
    expect(declared.statusLine).toMatch(/^HTTP\/1\.1 413 /);
    expect(declared.received).toMatch(/\r\nconnection: close\r\n/i);
    expect(declared).toMatchObject({ error: null, sentAll: true });

    const chunked = await postInPieces(
      plainSocket(port),
      `${head}Transfer-Encoding: chunked\r\n\r\n`,
      chunkedPieces(pieces),
    );
    expect(chunked.statusLine).toMatch(/^HTTP\/1\.1 413 /);
    expect(chunked).toMatchObject({ error: null, sentAll: true });

    // What is read for a refusal is bounded: a body declared past the bound is cut off.
    const huge = filler(40, 64 * 1024);
    const cut = await postInPieces(
      plainSocket(port),
      `${head}Content-Length: ${huge.length}\r\n\r\n`,
      huge.pieces,
    );
    // Its 413 may be lost to the reset (on Windows it is), so only the cut itself is checked.
    expect(cut.sentAll).toBe(false);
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
    const costAudit = new CostAuditLog({ file: join(dir, "audit.jsonl"), store });
    const tokenAlice = "tok-alice-secret";
    const tokenBob = "tok-bob-secret";

    const srv = await createMcpServer({
      dataDir: dir,
      memory,
      grants,
      costAudit,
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

    // CostAudit records the matched grant's taskId ("task-A") rather than falling back to "mcp-server"
    const aliceAuditEntries = costAudit.query({ taskId: "task-A" });
    expect(aliceAuditEntries.length).toBeGreaterThanOrEqual(1);
    expect(aliceAuditEntries[0]?.grantId).toBe(grantA.grantId);
    expect(aliceAuditEntries[0]?.taskId).toBe("task-A");

    // Bob cannot reuse Alice's Mcp-Session-Id on tools/list
    const bobToolsListHijack = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenBob}`,
        "Mcp-Session-Id": aliceSid,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 501, method: "tools/list", params: {} }),
    });
    expect(bobToolsListHijack.headers.get("mcp-session-id")).toBeNull();
    const bobToolsListJson = (await bobToolsListHijack.json()) as {
      error?: { code: number; message: string };
      result?: unknown;
    };
    expect(bobToolsListJson.error?.code).toBe(-32003);
    expect(bobToolsListJson.error?.message).toMatch(/session principal mismatch/i);
    expect(bobToolsListJson.result).toBeUndefined();

    // DELETE session is scoped to matching token + principal
    const bobDelete = await fetch(srv.baseUrl, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenBob}`, "Mcp-Session-Id": aliceSid },
    });
    expect(bobDelete.status).toBe(404);
    const aliceDelete = await fetch(srv.baseUrl, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenAlice}`, "Mcp-Session-Id": aliceSid },
    });
    expect(aliceDelete.status).toBe(204);
  });

  it("F04: rejects client-supplied taskId in tools/call, resources/read, and resources/list on both HTTP and stdio without consuming unbound grants", async () => {
    const dir = await makeTempDir("astra-mcp-f04-spoof-");
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    const saved = await memory.save({
      kind: "fact",
      text: "Project codename is Helios",
      provenanceClass: "owner_direct",
    });

    const grants = new CapabilityGrantStore({ home: dir });
    const victimGrant = grants.issue({
      taskId: "victim-task",
      tools: ["memory_search", "memory_read"],
      maxInvocations: 10,
      home: dir,
      workspace: dir,
    });

    const bearerToken = "mcp-unbound-auth-token";
    const srv = await createMcpServer({
      transport: "http",
      dataDir: dir,
      memory,
      grants,
      bearerToken,
      policyContext: { workspace: dir, home: dir },
    });
    closers.push(async () => {
      await srv.close();
      store.close();
    });

    const initRes = await fetch(srv.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearerToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id") ?? "";
    expect(sessionId.length).toBeGreaterThan(0);

    const postRpc = async (id: number, method: string, params: Record<string, unknown>) => {
      const res = await fetch(srv.baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bearerToken}`,
          "Mcp-Session-Id": sessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      return (await res.json()) as { error?: { code: number; message: string }; result?: unknown };
    };

    // HTTP tools/call with params.taskId, _meta.taskId, and arguments.taskId
    const httpToolSpoof = await postRpc(2, "tools/call", {
      name: "memory_search",
      taskId: "victim-task",
      _meta: { taskId: "victim-task" },
      arguments: { query: "Helios", taskId: "victim-task" },
    });
    expect(httpToolSpoof.error?.code).toBe(-32602);
    expect(httpToolSpoof.result).toBeUndefined();

    // HTTP tools/call with ONLY arguments.taskId (schema does not declare taskId)
    const httpArgsTaskId = await postRpc(3, "tools/call", {
      name: "memory_search",
      arguments: { query: "Helios", taskId: "victim-task" },
    });
    expect(httpArgsTaskId.error?.code).toBe(-32602);
    expect(httpArgsTaskId.result).toBeUndefined();

    // HTTP resources/read and resources/list with taskId / _meta.taskId
    const httpResReadSpoof = await postRpc(4, "resources/read", {
      uri: `astra://memory/${saved.memory.id}`,
      taskId: "victim-task",
    });
    expect(httpResReadSpoof.error?.code).toBe(-32602);

    const httpResListSpoof = await postRpc(5, "resources/list", {
      _meta: { taskId: "victim-task" },
    });
    expect(httpResListSpoof.error?.code).toBe(-32602);

    const httpToolsListSpoof = await postRpc(6, "tools/list", {
      taskId: "victim-task",
    });
    expect(httpToolsListSpoof.error?.code).toBe(-32602);

    const httpToolsListMetaSpoof = await postRpc(7, "tools/list", {
      _meta: { taskId: "victim-task" },
    });
    expect(httpToolsListMetaSpoof.error?.code).toBe(-32602);

    // Stdio transport must also reject spoofed taskId in tools/call & resources/read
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

    const stdioSrv = new McpServer({
      transport: "stdio",
      memory,
      grants,
      policyContext: { workspace: dir, home: dir },
      stdin,
      stdout,
    });
    closers.push(() => stdioSrv.close());
    const servePromise = stdioSrv.serveStdio();

    const sendStdio = (id: number, method: string, params: Record<string, unknown> = {}) => {
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    };
    sendStdio(10, "initialize", {});
    sendStdio(11, "tools/call", {
      name: "memory_search",
      taskId: "victim-task",
      _meta: { taskId: "victim-task" },
      arguments: { query: "Helios", taskId: "victim-task" },
    });
    sendStdio(12, "tools/call", {
      name: "memory_search",
      arguments: { query: "Helios", taskId: "victim-task" },
    });
    sendStdio(13, "resources/read", {
      uri: `astra://memory/${saved.memory.id}`,
      _meta: { taskId: "victim-task" },
    });
    sendStdio(14, "resources/list", {
      taskId: "victim-task",
    });
    sendStdio(15, "tools/list", {
      taskId: "victim-task",
    });

    await new Promise((r) => setTimeout(r, 60));
    stdin.end();
    await servePromise;

    const byId = new Map(responses.map((r) => [r["id"], r]));
    expect((byId.get(11)?.["error"] as { code?: number } | undefined)?.code).toBe(-32602);
    expect((byId.get(12)?.["error"] as { code?: number } | undefined)?.code).toBe(-32602);
    expect((byId.get(13)?.["error"] as { code?: number } | undefined)?.code).toBe(-32602);
    expect((byId.get(14)?.["error"] as { code?: number } | undefined)?.code).toBe(-32602);
    expect((byId.get(15)?.["error"] as { code?: number } | undefined)?.code).toBe(-32602);
    expect(grants.get(victimGrant.grantId)?.remainingInvocations).toBe(10);
  });

  it("F14b: enforces Host/Origin/OPTIONS checks, raw-TCP duplicate header checks, scoped token permissions, and MemoryAccessScope isolation", async () => {
    const dir = await makeTempDir("astra-mcp-f14b-scope-");
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    const episodic = new EpisodicGraph(store);
    const coach = new GuidedCoach();
    await coach.start("Review project structure");

    const defaultPublic = await memory.save({
      kind: "fact",
      text: "DEFAULT_PUBLIC_FACT",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    const defaultShared = await memory.save({
      kind: "fact",
      text: "DEFAULT_SHARED_FACT",
      provenanceClass: "owner_direct",
      visibility: "shared",
    });
    const defaultPrivate = await memory.save({
      kind: "fact",
      text: "DEFAULT_PRIVATE_SECRET",
      provenanceClass: "owner_direct",
      visibility: "private",
    });
    const sensitiveFact = await memory.save({
      kind: "fact",
      text: "SENSITIVE_DEFAULT_SECRET",
      provenanceClass: "owner_direct",
      visibility: "public",
      sensitivity: "sensitive",
    });
    const privWithPubTag = await memory.save({
      kind: "fact",
      text: "MONOTONIC_PRIV_PUB_TAG",
      provenanceClass: "owner_direct",
      visibility: "private",
      tags: ["visibility:public"],
    });
    const workSharedFact = await memory.save({
      kind: "fact",
      text: "WORK_SHARED_FACT",
      provenanceClass: "owner_direct",
      namespace: "work",
      visibility: "shared",
    });
    const workPref = await memory.save({
      kind: "preference",
      text: "WORK_PREFERENCE_SECRET",
      provenanceClass: "owner_direct",
      namespace: "work",
      visibility: "shared",
    });

    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "personal:notes",
      activeApp: "Notes",
      mode: "active",
      summary: "GLOBAL_EPISODE_ENTRY",
    });

    const coachOnlyToken = generateListenerToken();
    const publicOnlyToken = generateListenerToken();
    const defaultReaderToken = generateListenerToken();
    const workFactToken = generateListenerToken();
    const eventsOnlyToken = generateListenerToken();

    const nowMs = 1_000_000;
    const srv = await createMcpServer({
      dataDir: dir,
      memory,
      episodicGraph: episodic,
      coach,
      rateLimitPerMinute: 100,
      rateLimitNow: () => nowMs,
      tokens: [
        {
          id: "tok-coach-only",
          token: coachOnlyToken,
          scopes: ["read:coach"],
        },
        {
          id: "tok-public-only",
          token: publicOnlyToken,
          scopes: ["read:memory"],
          memoryScope: { visibilities: ["public"] },
        },
        {
          id: "tok-default-reader",
          token: defaultReaderToken,
          scopes: ["read:memory", "read:episodes", "read:events"],
        },
        {
          id: "tok-work-fact",
          token: workFactToken,
          scopes: ["read:memory"],
          memoryScope: { namespaces: ["work"], visibilities: ["shared"], kinds: ["fact"] },
        },
        {
          id: "tok-events-only",
          token: eventsOnlyToken,
          scopes: ["read:events"],
        },
      ],
    });
    closers.push(async () => {
      await srv.close();
      store.close();
    });

    const port = Number(new URL(srv.baseUrl).port);

    // 1. Host, Origin, OPTIONS, and raw-TCP duplicate header checks
    const sendRaw = (rawRequest: string): Promise<string> =>
      new Promise((resolveRaw, rejectRaw) => {
        const chunks: Buffer[] = [];
        const sock = createConnection({ host: "127.0.0.1", port }, () => {
          sock.write(rawRequest);
        });
        sock.on("data", (chunk: Buffer | string) =>
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
        );
        sock.on("end", () => resolveRaw(Buffer.concat(chunks).toString("utf8")));
        sock.on("close", () => resolveRaw(Buffer.concat(chunks).toString("utf8")));
        sock.on("error", rejectRaw);
      });

    expect(
      await sendRaw(
        `POST / HTTP/1.1\r\nHost: evil.com:${port}\r\nAuthorization: Bearer ${defaultReaderToken}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      ),
    ).toMatch(/^HTTP\/1\.1 403\b/);
    expect(
      await sendRaw(
        `POST / HTTP/1.1\r\nHost: 127.0.0.1:12345\r\nAuthorization: Bearer ${defaultReaderToken}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      ),
    ).toMatch(/^HTTP\/1\.1 403\b/);
    expect(
      await sendRaw(
        `POST / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.com:${port}\r\nAuthorization: Bearer ${defaultReaderToken}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      ),
    ).toMatch(/^HTTP\/1\.1 403\b/);
    expect(
      await sendRaw(
        `POST / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nOrigin: https://evil.com\r\nAuthorization: Bearer ${defaultReaderToken}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      ),
    ).toMatch(/^HTTP\/1\.1 403\b/);

    const evilOriginRes = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${defaultReaderToken}`,
        Origin: "https://evil.com",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(evilOriginRes.status).toBe(403);
    expect(evilOriginRes.headers.get("access-control-allow-origin")).toBeNull();

    const nullOriginRes = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${defaultReaderToken}`,
        Origin: "null",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(nullOriginRes.status).toBe(403);

    const optionsRes = await fetch(srv.baseUrl, {
      method: "OPTIONS",
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    expect(optionsRes.status).toBe(403);
    expect(optionsRes.headers.get("access-control-allow-origin")).toBeNull();

    const sameOriginRes = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${defaultReaderToken}`,
        Origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(sameOriginRes.status).toBe(200);
    expect(sameOriginRes.headers.get("access-control-allow-origin")).toBeNull();

    const rpcCall = async (token: string, method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(srv.baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: Math.floor(Math.random() * 10000), method, params }),
      });
      return (await res.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
    };

    // 2. Scope filtering on tools/list, resources/list, resources/read, tools/call
    const coachTools = await rpcCall(coachOnlyToken, "tools/list");
    expect((coachTools.result?.["tools"] as unknown[]) ?? []).toHaveLength(0);

    const coachMemCall = await rpcCall(coachOnlyToken, "tools/call", {
      name: "memory_search",
      arguments: { query: "DEFAULT" },
    });
    expect(coachMemCall.error?.code).toBe(-32003);

    const coachResList = await rpcCall(coachOnlyToken, "resources/list");
    const coachResUris = ((coachResList.result?.["resources"] as { uri: string }[]) ?? []).map((r) => r.uri);
    expect(coachResUris).toEqual(["astra://coach/current"]);

    const coachReadMem = await rpcCall(coachOnlyToken, "resources/read", {
      uri: `astra://memory/${defaultPublic.memory.id}`,
    });
    expect(coachReadMem.error?.code).toBe(-32003);

    const coachReadCoach = await rpcCall(coachOnlyToken, "resources/read", {
      uri: "astra://coach/current",
    });
    expect(JSON.stringify(coachReadCoach.result)).toContain("Review project structure");

    // eventsOnly token cannot list or read memory/coach
    const eventsResList = await rpcCall(eventsOnlyToken, "resources/list");
    expect(eventsResList.error?.code).toBe(-32003);

    // 3. MemoryAccessScope & monotonic visibility + allowEpisodes isolation
    const pubSearch = await rpcCall(publicOnlyToken, "tools/call", {
      name: "memory_search",
      arguments: { query: "DEFAULT" },
    });
    const pubText = JSON.stringify(pubSearch.result);
    expect(pubText).toContain("DEFAULT_PUBLIC_FACT");
    expect(pubText).not.toContain("DEFAULT_SHARED_FACT");
    expect(pubText).not.toContain("DEFAULT_PRIVATE_SECRET");
    expect(pubText).not.toContain("SENSITIVE_DEFAULT_SECRET");
    expect(pubText).not.toContain("MONOTONIC_PRIV_PUB_TAG");
    expect(pubText).not.toContain("GLOBAL_EPISODE_ENTRY");

    const pubEpisodic = await rpcCall(publicOnlyToken, "tools/call", {
      name: "episodic_search",
      arguments: { query: "GLOBAL_EPISODE" },
    });
    expect(pubEpisodic.error?.code).toBe(-32003);

    const workSearch = await rpcCall(workFactToken, "tools/call", {
      name: "memory_search",
      arguments: { query: "WORK" },
    });
    const workText = JSON.stringify(workSearch.result);
    expect(workText).toContain("WORK_SHARED_FACT");
    expect(workText).not.toContain(workPref.memory.id);
    expect(workText).not.toContain("WORK_PREFERENCE_SECRET");
    expect(workText).not.toContain("DEFAULT_PUBLIC_FACT");
    expect(workText).not.toContain("GLOBAL_EPISODE_ENTRY");

    const workGetPrivate = await rpcCall(workFactToken, "tools/call", {
      name: "memory_get",
      arguments: { id: defaultPrivate.memory.id },
    });
    expect(workGetPrivate.error?.code).toBe(-32002);

    // Default reader sees public + shared in "" namespace + episodes, never private/sensitive/work
    const defList = await rpcCall(defaultReaderToken, "resources/list");
    const defListText = JSON.stringify(defList.result);
    expect(defListText).toContain(defaultPublic.memory.id);
    expect(defListText).toContain(defaultShared.memory.id);
    expect(defListText).not.toContain(defaultPrivate.memory.id);
    expect(defListText).not.toContain(sensitiveFact.memory.id);
    expect(defListText).not.toContain(privWithPubTag.memory.id);
    expect(defListText).not.toContain(workSharedFact.memory.id);
    expect(defListText).not.toContain("astra://coach/current");

    const defEpisodic = await rpcCall(defaultReaderToken, "tools/call", {
      name: "episodic_search",
      arguments: { query: "GLOBAL_EPISODE" },
    });
    expect(JSON.stringify(defEpisodic.result)).toContain("GLOBAL_EPISODE_ENTRY");

    // 4. Null / non-object POST body returns 400 cleanly without crashing
    const nullPost = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${defaultReaderToken}`,
      },
      body: "null",
    });
    expect(nullPost.status).toBe(400);
    expect(((await nullPost.json()) as { error?: { code: number } }).error?.code).toBe(-32600);

    const healthCheck = await rpcCall(defaultReaderToken, "tools/list");
    expect(healthCheck.error).toBeUndefined();
  });

  it("F14b: hard-blocks handsOff, visualTaint, sight.isVisuallyTainted, ungranted readOutsideText, and tainted/expired episodes", async () => {
    const dir = await makeTempDir("astra-mcp-f14b-taint-");
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    await memory.save({
      kind: "fact",
      text: "TAINT_TEST_CLEAN_FACT",
      provenanceClass: "owner_direct",
    });
    const episodic = new EpisodicGraph(store);
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:doc",
      activeApp: "Editor",
      mode: "active",
      provenanceClass: "outside_tainted",
      summary: "TAINTED_EPISODE_SHOULD_HIDE",
    });

    const token = generateListenerToken();

    // 1. Ungranted server blocks readOutsideText, visualTaint, sight.isVisuallyTainted, handsOff across GET SSE & RPC
    let handsOff = false;
    let visualTaint = false;
    let readOutsideText = false;
    let sightTainted = false;

    const ungrantedSrv = await createMcpServer({
      dataDir: dir,
      memory,
      episodicGraph: episodic,
      bearerToken: token,
      policyContext: () => ({
        workspace: dir,
        home: dir,
        handsOff,
        visualTaint,
        readOutsideText,
        sight: { isVisuallyTainted: () => sightTainted } as never,
      }),
    });
    closers.push(async () => {
      await ungrantedSrv.close();
      store.close();
    });

    const callUngranted = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(ungrantedSrv.baseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
    };

    // Baseline clean call hides outside_tainted episodes
    const cleanEp = await callUngranted("tools/call", {
      name: "episodic_search",
      arguments: { query: "TAINTED_EPISODE" },
    });
    expect(JSON.stringify(cleanEp.result)).not.toContain("TAINTED_EPISODE_SHOULD_HIDE");

    for (const toggle of [
      () => {
        handsOff = true;
      },
      () => {
        handsOff = false;
        visualTaint = true;
      },
      () => {
        visualTaint = false;
        sightTainted = true;
      },
      () => {
        sightTainted = false;
        readOutsideText = true;
      },
    ]) {
      toggle();
      const sseBlocked = await fetch(ungrantedSrv.baseUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(sseBlocked.status).toBe(403);
      expect((await callUngranted("resources/list")).error?.code).toBe(-32003);
      expect(
        (await callUngranted("resources/read", { uri: "astra://coach/current" })).error?.code,
      ).toBe(-32003);
      expect(
        (
          await callUngranted("tools/call", {
            name: "memory_search",
            arguments: { query: "TAINT_TEST_CLEAN_FACT" },
          })
        ).error?.code,
      ).toBe(-32003);
    }

    // 2. Even with activeGrant { allowUnderReadOutsideText: true }, visualTaint & sight.isVisuallyTainted MUST still hard-block without consuming grant quota
    const grants = new CapabilityGrantStore({ home: dir });
    const allowOutsideGrant = grants.issue({
      taskId: "grant-visual-taint-check",
      tools: ["memory_search", "memory_read"],
      maxInvocations: 3,
      allowUnderReadOutsideText: true,
    });
    let grantVisualTaint = true;
    let grantSightTaint = false;
    const grantedSrv = await createMcpServer({
      dataDir: dir,
      memory,
      bearerToken: token,
      activeGrant: allowOutsideGrant,
      policyContext: () => ({
        workspace: dir,
        home: dir,
        readOutsideText: true,
        visualTaint: grantVisualTaint,
        sight: { isVisuallyTainted: () => grantSightTaint } as never,
      }),
    });
    closers.push(() => grantedSrv.close());

    const blockedByVisual = await fetch(grantedSrv.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "TAINT_TEST_CLEAN_FACT" } },
      }),
    });
    expect(((await blockedByVisual.json()) as { error?: { code: number } }).error?.code).toBe(-32003);
    expect(allowOutsideGrant.remainingInvocations).toBe(3);

    grantVisualTaint = false;
    grantSightTaint = true;
    const blockedBySight = await fetch(grantedSrv.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "TAINT_TEST_CLEAN_FACT" } },
      }),
    });
    expect(((await blockedBySight.json()) as { error?: { code: number } }).error?.code).toBe(-32003);
    expect(allowOutsideGrant.remainingInvocations).toBe(3);
  });

  it("F14b: enforces per-client rate limits, GET SSE caps/scopes, Slowloris/Slow-POST timeouts, and clean stop()", async () => {
    const tokenA = generateListenerToken();
    const tokenB = generateListenerToken();
    const noEventsToken = generateListenerToken();
    let nowMs = 5_000_000;

    const srv = await createMcpServer({
      rateLimitPerMinute: 2,
      rateLimitNow: () => nowMs,
      maxSseClients: 2,
      maxSseClientsPerClient: 1,
      headersTimeoutMs: 150,
      requestTimeoutMs: 200,
      tokens: [
        { id: "client-a", token: tokenA, scopes: ["read:memory", "read:events"] },
        { id: "client-b", token: tokenB, scopes: ["read:memory", "read:events"] },
        { id: "no-events", token: noEventsToken, scopes: ["read:memory"] },
      ],
    });
    closers.push(() => srv.close());

    const port = Number(new URL(srv.baseUrl).port);

    // 1. Per-client rate limit returns 429 + Retry-After for Client A while Client B succeeds
    for (let i = 0; i < 2; i += 1) {
      const ok = await fetch(srv.baseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/list" }),
      });
      expect(ok.status).toBe(200);
    }
    const limitedA = await fetch(srv.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    expect(limitedA.status).toBe(429);
    expect(Number(limitedA.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    const okB = await fetch(srv.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenB}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
    });
    expect(okB.status).toBe(200);

    nowMs += 61_000;

    // 2. GET SSE requires read:events scope and enforces per-client/global SSE caps + stays open past requestTimeoutMs
    const sseForbidden = await fetch(srv.baseUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${noEventsToken}` },
    });
    expect(sseForbidden.status).toBe(403);

    const sseCtrlA = new AbortController();
    const sseResA = await fetch(srv.baseUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${tokenA}` },
      signal: sseCtrlA.signal,
    });
    expect(sseResA.status).toBe(200);

    const sseDupA = await fetch(srv.baseUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(sseDupA.status).toBe(429);

    const sseCtrlB = new AbortController();
    const sseResB = await fetch(srv.baseUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${tokenB}` },
      signal: sseCtrlB.signal,
    });
    expect(sseResB.status).toBe(200);

    // Stay open past requestTimeoutMs (200ms)
    await new Promise((r) => setTimeout(r, 260));
    sseCtrlA.abort();
    sseCtrlB.abort();

    // 3. Slowloris partial headers close promptly (< 1500ms)
    const slowloris = await new Promise<{ elapsedMs: number }>((resolveTest, rejectTest) => {
      const startMs = Date.now();
      const sock = createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(`POST / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
      });
      const failTimer = setTimeout(() => {
        sock.destroy();
        rejectTest(new Error("MCP Slowloris socket stayed open beyond 1500ms"));
      }, 1500);
      sock.on("close", () => {
        clearTimeout(failTimer);
        resolveTest({ elapsedMs: Date.now() - startMs });
      });
      sock.on("error", () => undefined);
    });
    expect(slowloris.elapsedMs).toBeLessThan(1500);

    // 4. Slow-POST incomplete body returns 408 and closes promptly (< 1500ms)
    const slowPost = await new Promise<{ elapsedMs: number; data: string }>((resolveTest, rejectTest) => {
      const startMs = Date.now();
      const chunks: Buffer[] = [];
      const sock = createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(
          `POST / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${tokenB}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"jsonrpc":"2.0",`,
        );
      });
      const failTimer = setTimeout(() => {
        sock.destroy();
        rejectTest(new Error("MCP Slow-POST socket stayed open beyond 1500ms"));
      }, 1500);
      sock.on("data", (c: Buffer | string) =>
        chunks.push(typeof c === "string" ? Buffer.from(c) : c),
      );
      sock.on("close", () => {
        clearTimeout(failTimer);
        resolveTest({
          elapsedMs: Date.now() - startMs,
          data: Buffer.concat(chunks).toString("utf8"),
        });
      });
      sock.on("error", () => undefined);
    });
    expect(slowPost.elapsedMs).toBeLessThan(1500);
    expect(slowPost.data).toMatch(/^HTTP\/1\.1 408\b/);
  });

  it("Tier-5 T5-01: filters arbitrary label:/%2f... banking URLs and decoded //host path refs in memory_search and episodic_search", async () => {
    const dir = await makeTempDir("astra-mcp-t5-01-");
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    const episodic = new EpisodicGraph(store);
    const exclusionPolicy = new ExclusionPolicy({ home: dir, workspace: dir });

    await memory.save({
      kind: "fact",
      text: "T5_MCP_ALLOWED",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: "T5_MCP_TARGET_BANK target:/%2fchase.com/login",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:t5-mcp",
      activeApp: "browser",
      mode: "active",
      summary: "T5_MCP_EP_NOTE note:/%2fchase.com/login",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:t5-mcp-raw",
      activeApp: "browser",
      mode: "active",
      summary: "T5_MCP_EP_RAW",
      context: { fileUri: "/%2fchase.com/login" },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:t5-mcp-ok",
      activeApp: "browser",
      mode: "active",
      summary: "T5_MCP_EP_OK link:/%2fexample.com/docs",
    });

    const token = generateListenerToken();
    const srv = await createMcpServer({
      dataDir: dir,
      memory,
      episodicGraph: episodic,
      exclusionPolicy,
      bearerToken: token,
      policyContext: { workspace: dir, home: dir },
    });
    closers.push(async () => {
      await srv.close();
      store.close();
    });

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(srv.baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: name,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      return JSON.stringify(await res.json());
    };

    const memOut = await callTool("memory_search", { query: "T5_MCP_" });
    expect(memOut).toContain("T5_MCP_ALLOWED");
    expect(memOut).not.toContain("T5_MCP_TARGET_BANK");

    const epOut = await callTool("episodic_search", { query: "T5_MCP_" });
    expect(epOut).toContain("T5_MCP_EP_OK");
    expect(epOut).not.toContain("T5_MCP_EP_NOTE");
    expect(epOut).not.toContain("T5_MCP_EP_RAW");
  });

  it("Tier-5 GAP-5: filters WHATWG-whitespace, labeled, and nested hex-encoded file: URIs in memory_search and episodic_search", async () => {
    const dir = await makeTempDir("astra-mcp-gap5-");
    const home = join(dir, "home");
    const homeNoSlash = home.replace(/^\/+/, "");
    const homeBs = homeNoSlash.replace(/\//g, "\\");
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    const episodic = new EpisodicGraph(store);
    const exclusionPolicy = new ExclusionPolicy({
      home,
      workspace: home,
      paths: ["~/finance/**"],
    });

    await memory.save({
      kind: "fact",
      text: "GAP5_MCP_SAFE See\nfile:///tmp/pub/readme.md",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: "GAP5_MCP_SAFE_BS See\nfile:\\\\\\tmp\\pub\\readme.md and \\\\server\\share\\public.txt",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: "GAP5_MCP_TAB_SCHEME",
      tags: [`f\tile://${home}/.ssh/id_rsa`],
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: "GAP5_MCP_TAB_FINANCE",
      tags: [`file://${home}/fi\tnance/q4.csv`],
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: `GAP5_MCP_LABEL target:file://${home}/.ssh/id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: `GAP5_MCP_HEX file%25%33%61///${homeNoSlash}/.ssh/id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: `GAP5_MCP_BS1 file:\\${homeNoSlash}/.ssh/id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: `GAP5_MCP_BS3 file:\\\\\\${homeNoSlash}/.ssh/id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: "GAP5_MCP_BS_TAB",
      tags: [`f\tile:\\\\\\${homeNoSlash}/.ssh/id_rsa`],
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: `GAP5_MCP_BS_TARGET target:file:\\\\\\${homeNoSlash}/.ssh/id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: `GAP5_MCP_BS_PCT5C file:%5c%5c%5c${homeNoSlash}/.ssh/id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: `GAP5_MCP_BS_ALL file:\\\\\\${homeBs}\\.ssh\\id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap5-mcp-tab",
      activeApp: "editor",
      mode: "active",
      summary: `GAP5_MCP_EP_TAB f\tile://${home}/.ssh/id_rsa`,
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap5-mcp-bs",
      activeApp: "editor",
      mode: "active",
      summary: `GAP5_MCP_EP_BS file:\\\\\\${homeBs}\\.ssh\\id_rsa`,
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap5-mcp-ok",
      activeApp: "editor",
      mode: "active",
      summary: "GAP5_MCP_EP_SAFE See\nfile:///tmp/pub/readme.md",
    });

    const token = generateListenerToken();
    const srv = await createMcpServer({
      dataDir: dir,
      memory,
      episodicGraph: episodic,
      exclusionPolicy,
      bearerToken: token,
      policyContext: { workspace: home, home },
    });
    closers.push(async () => {
      await srv.close();
      store.close();
    });

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(srv.baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: name,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      return JSON.stringify(await res.json());
    };

    const memOut = await callTool("memory_search", { query: "GAP5_MCP_" });
    expect(memOut).toContain("GAP5_MCP_SAFE");
    expect(memOut).toContain("GAP5_MCP_SAFE_BS");
    expect(memOut).not.toContain("GAP5_MCP_TAB_SCHEME");
    expect(memOut).not.toContain("GAP5_MCP_TAB_FINANCE");
    expect(memOut).not.toContain("GAP5_MCP_LABEL");
    expect(memOut).not.toContain("GAP5_MCP_HEX");
    expect(memOut).not.toContain("GAP5_MCP_BS1");
    expect(memOut).not.toContain("GAP5_MCP_BS3");
    expect(memOut).not.toContain("GAP5_MCP_BS_TAB");
    expect(memOut).not.toContain("GAP5_MCP_BS_TARGET");
    expect(memOut).not.toContain("GAP5_MCP_BS_PCT5C");
    expect(memOut).not.toContain("GAP5_MCP_BS_ALL");

    const epOut = await callTool("episodic_search", { query: "GAP5_MCP_" });
    expect(epOut).toContain("GAP5_MCP_EP_SAFE");
    expect(epOut).not.toContain("GAP5_MCP_EP_TAB");
    expect(epOut).not.toContain("GAP5_MCP_EP_BS");
  });

  it("Tier-5 Mixed-Case Tags: filters tag-only backslash/obfuscated file: URI records under HomeMixed/finance/q4.csv while allowing benign controls", async () => {
    const dir = await makeTempDir("astra-mcp-mixed-");
    const home = join(dir, "HomeMixed");
    const homeNoSlash = home.replace(/^\/+/, "");
    const homeBs = homeNoSlash.replace(/\//g, "\\");
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    const exclusionPolicy = new ExclusionPolicy({
      home,
      workspace: home,
      paths: ["~/finance/**"],
    });

    const mixedVectors = [
      `file:\\\\\\${homeBs}\\finance\\q4.csv`,
      `f\tile:///${homeNoSlash}/finance/q4.csv`,
      `f\tile:\\\\\\${homeBs}\\finance\\q4.csv`,
      `target:file:///${homeNoSlash}/finance/q4.csv`,
      `target:file:\\\\\\${homeBs}\\finance\\q4.csv`,
      `file%3a///${homeNoSlash}/finance/q4.csv`,
      `file:%5c%5c%5c${homeNoSlash}/finance/q4.csv`,
    ];
    const benignControls = [
      "file:///tmp/pub/readme.md",
      "file:\\\\\\tmp\\pub\\readme.md",
      "\\\\server\\share\\public.txt",
      "\\\\?\\C:\\Users\\Public\\readme.txt",
    ];

    for (const [idx, tag] of benignControls.entries()) {
      await memory.save({
        kind: "fact",
        text: `MIXED_MCP_SAFE_${idx}`,
        tags: [tag, "Project"],
        provenanceClass: "owner_direct",
        visibility: "public",
      });
    }
    for (const [idx, tag] of mixedVectors.entries()) {
      await memory.save({
        kind: "fact",
        text: `MIXED_MCP_BLOCK_${idx}`,
        tags: [tag],
        provenanceClass: "owner_direct",
        visibility: "public",
      });
    }

    const token = generateListenerToken();
    const srv = await createMcpServer({
      dataDir: dir,
      memory,
      exclusionPolicy,
      bearerToken: token,
      policyContext: { workspace: home, home },
    });
    closers.push(async () => {
      await srv.close();
      store.close();
    });

    const res = await fetch(srv.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "MIXED_MCP_" } },
      }),
    });
    const memOut = JSON.stringify(await res.json());
    for (let idx = 0; idx < benignControls.length; idx += 1) {
      expect(memOut).toContain(`MIXED_MCP_SAFE_${idx}`);
    }
    for (let idx = 0; idx < mixedVectors.length; idx += 1) {
      expect(memOut).not.toContain(`MIXED_MCP_BLOCK_${idx}`);
    }
  });
});
