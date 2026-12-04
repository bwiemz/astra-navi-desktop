import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { assertNoSecretsInOutput } from "../helpers/assertions.ts";
import { CONTRACT_TARGETS, probeContractTarget, probeTargetModule } from "../helpers/contractProbe.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";
import {
  createMcpHttpDriver,
  createMcpStdioDriver,
  createWyomingTcpDriver,
  generateMtlsFixtures,
  httpRequestRaw,
  httpsMtlsRequest,
  openSseClient,
  rawSocketHttp,
} from "./helpers/networkDrivers.ts";

interface LocalApiServerLike {
  readonly baseUrl: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  emitEvent(eventName: string, data?: Record<string, unknown>): void;
}

interface LocalApiModuleLike extends Record<string, unknown> {
  LocalApiServer?: new (options: Record<string, unknown>) => LocalApiServerLike;
}

interface McpServerLike {
  readonly baseUrl: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface McpServerModuleLike extends Record<string, unknown> {
  McpServer?: new (options: Record<string, unknown>) => McpServerLike;
}

interface A2aTransportLike {
  readonly url: string;
  start(): Promise<{ url: string; port: number }>;
  send(
    targetUrl: string,
    message: Record<string, unknown>,
  ): Promise<{ ok: boolean; status?: number; error?: string; response?: Record<string, unknown> }>;
  close(): Promise<void>;
}

interface A2aTransportModuleLike extends Record<string, unknown> {
  A2aTransport?: new (options: Record<string, unknown>) => A2aTransportLike;
  validateA2aPeerUrl?: (
    rawUrl: string,
    options?: Record<string, unknown>,
  ) => { ok: boolean; reason?: string };
}

interface A2aAgentCardModuleLike extends Record<string, unknown> {
  A2aTaskBroker?: new (options?: Record<string, unknown>) => { enabled: boolean };
  buildAstraAgentCard?: (options?: Record<string, unknown>) => Record<string, unknown>;
  startA2aLanServer?: (options: Record<string, unknown>) => Promise<{
    url: string;
    port: number;
    close(): Promise<void>;
  }>;
}

interface WyomingBridgeServerLike {
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

interface WyomingModuleLike extends Record<string, unknown> {
  WyomingBridgeServer?: new (options?: Record<string, unknown>) => WyomingBridgeServerLike;
}

interface StoreModuleLike extends Record<string, unknown> {
  HerStore?: new (dbPath: string) => {
    ensureM2Tables(): void;
    close(): void;
  };
}

interface MemoryModuleLike extends Record<string, unknown> {
  MemoryStore?: new (filePath: string, store?: unknown) => {
    load(): Promise<void>;
    save(input: Record<string, unknown>): Promise<{ memory: { id: string; text: string } }>;
  };
}

interface ActionLogModuleLike extends Record<string, unknown> {
  ActionLog?: new (filePath: string) => {
    entries?(): unknown[];
    recent?(n?: number): unknown[];
  };
}

interface CostAuditModuleLike extends Record<string, unknown> {
  CostAuditLog?: new (filePath: string) => {
    recent?(n?: number): unknown[];
    entries?(): unknown[];
  };
}

interface ExclusionModuleLike extends Record<string, unknown> {
  ExclusionPolicy?: new (options: Record<string, unknown>) => unknown;
}

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

function makeEd25519KeyPair(): { publicKey: string; privateKey: string } {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function certSha256(certPem: string): string {
  return createHash("sha256").update(new X509Certificate(certPem).raw).digest("hex").toLowerCase();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function portFromUrl(rawUrl: string): number {
  return Number(new URL(rawUrl).port);
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

describe("E2E-M2 F14: Listener Auth, Isolation, Caps & Limits", () => {
  it("[Tier 1][F14] LocalApiServer and McpServer accept valid Bearer with valid Host and same-origin Origin", async () => {
    const env = await makeIsolatedEnv("f14-t1-host-origin-ok");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const memMod = await probeContractTarget<MemoryModuleLike>(CONTRACT_TARGETS.memory);
    const storeMod = await probeContractTarget<StoreModuleLike>(CONTRACT_TARGETS.store);
    if (!apiMod.LocalApiServer || !mcpMod.McpServer || !memMod.MemoryStore || !storeMod.HerStore) {
      throw new Error("Missing required modules.");
    }

    const store = new storeMod.HerStore(join(env.dataDir, "her.db"));
    store.ensureM2Tables();
    env.onDispose(() => store.close());
    const memory = new memMod.MemoryStore(join(env.dataDir, "memory.json"), store);
    await memory.load();
    await memory.save({
      kind: "fact",
      text: "f14_host_origin_probe memory item",
      provenanceClass: "owner_direct",
    });

    const apiToken = "f14-api-valid-token";
    const mcpToken = "f14-mcp-valid-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: apiToken,
      memory,
      dataDir: env.dataDir,
      policyContext: { workspace: env.workspaceDir, home: env.homeDir },
    });
    env.onDispose(() => api.stop());
    await api.start();

    const apiPort = portFromUrl(api.baseUrl);
    const res1 = await httpRequestRaw<{ ok?: boolean }>(`${api.baseUrl}/v1/health`, {
      bearerToken: apiToken,
      headers: {
        Host: `127.0.0.1:${apiPort}`,
        Origin: `http://127.0.0.1:${apiPort}`,
      },
    });
    expect(res1.status).toBe(200);
    expect(res1.json().ok).toBe(true);

    const res2 = await httpRequestRaw<{ ok?: boolean }>(`${api.baseUrl}/v1/health`, {
      bearerToken: apiToken,
      headers: { Host: `localhost:${apiPort}` },
    });
    expect(res2.status).toBe(200);

    const mcp = new mcpMod.McpServer({
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      bearerToken: mcpToken,
      memory,
      dataDir: env.dataDir,
      policyContext: { workspace: env.workspaceDir, home: env.homeDir },
    });
    env.onDispose(() => mcp.stop());
    await mcp.start();

    const mcpPort = portFromUrl(mcp.baseUrl);
    const mcpDriver = createMcpHttpDriver(mcp.baseUrl, {
      bearerToken: mcpToken,
      headers: {
        Host: `127.0.0.1:${mcpPort}`,
        Origin: `http://127.0.0.1:${mcpPort}`,
      },
    });
    env.onDispose(() => mcpDriver.close());

    const init = await mcpDriver.initialize();
    expect(init.status).toBe(200);
    expect(init.sessionId).toBeTruthy();

    const list = await mcpDriver.rpc("tools/list");
    expect(list.status).toBe(200);

    const call = await mcpDriver.rpc("tools/call", {
      name: "memory_search",
      arguments: { query: "f14_host_origin_probe", limit: 5 },
    });
    expect(call.status).toBe(200);
    expect(call.rawText).toContain("f14_host_origin_probe");
  });

  it("[Tier 1][F14] Scoped tokens restrict readable memory and endpoints while owner token retains full read scope", async () => {
    const env = await makeIsolatedEnv("f14-t1-scoped-tokens");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const memMod = await probeContractTarget<MemoryModuleLike>(CONTRACT_TARGETS.memory);
    const storeMod = await probeContractTarget<StoreModuleLike>(CONTRACT_TARGETS.store);
    if (!apiMod.LocalApiServer || !mcpMod.McpServer || !memMod.MemoryStore || !storeMod.HerStore) {
      throw new Error("Missing required modules.");
    }

    const store = new storeMod.HerStore(join(env.dataDir, "her.db"));
    store.ensureM2Tables();
    env.onDispose(() => store.close());
    const memory = new memMod.MemoryStore(join(env.dataDir, "memory.json"), store);
    await memory.load();

    const publicFile = join(env.workspaceDir, "public", "readme.md");
    const workFile = join(env.workspaceDir, "work", "internal-spec.md");
    const publicMem = await memory.save({
      kind: "fact",
      text: "f14_scope_probe public readme summary",
      provenanceClass: "owner_direct",
      namespace: "public",
      tags: ["scope:public", `path:${publicFile}`],
      sourceExcerpt: publicFile,
    });
    const workMem = await memory.save({
      kind: "fact",
      text: "f14_scope_probe private work roadmap",
      provenanceClass: "owner_direct",
      namespace: "work",
      tags: ["scope:work", `path:${workFile}`],
      sourceExcerpt: workFile,
    });

    const ownerToken = "f14-owner-full-read-token";
    const healthOnlyToken = "f14-health-only-token";
    const publicOnlyToken = "f14-public-only-token";

    const tokens = [
      { token: healthOnlyToken, id: "health-reader", scopes: ["read:health"] },
      {
        token: publicOnlyToken,
        id: "public-reader",
        scopes: ["read:memory"],
        memoryScope: { namespaces: ["public"] },
      },
    ];
    const ownerMemoryScope = {
      namespaces: ["*"],
      visibilities: ["public", "shared", "private"] as const,
      allowEpisodes: true,
    };

    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: ownerToken,
      bearerTokenMemoryScope: ownerMemoryScope,
      tokens,
      memory,
      dataDir: env.dataDir,
      policyContext: { workspace: env.workspaceDir, home: env.homeDir },
    });
    env.onDispose(() => api.stop());
    await api.start();

    const ownerList = await httpRequestRaw<{ memories: Array<{ id: string }> }>(
      `${api.baseUrl}/v1/memory`,
      { bearerToken: ownerToken },
    );
    expect(ownerList.status).toBe(200);
    expect(ownerList.json().memories.map((m) => m.id)).toContain(publicMem.memory.id);
    expect(ownerList.json().memories.map((m) => m.id)).toContain(workMem.memory.id);

    const healthOk = await httpRequestRaw(`${api.baseUrl}/v1/health`, {
      bearerToken: healthOnlyToken,
    });
    expect(healthOk.status).toBe(200);

    const publicList = await httpRequestRaw<{ memories: Array<{ id: string }> }>(
      `${api.baseUrl}/v1/memory`,
      { bearerToken: publicOnlyToken },
    );
    expect(publicList.status).toBe(200);
    const pubIds = publicList.json().memories.map((m) => m.id);
    expect(pubIds).toContain(publicMem.memory.id);
    expect(pubIds).not.toContain(workMem.memory.id);

    const mcp = new mcpMod.McpServer({
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      bearerToken: ownerToken,
      bearerTokenMemoryScope: ownerMemoryScope,
      tokens,
      memory,
      dataDir: env.dataDir,
      policyContext: { workspace: env.workspaceDir, home: env.homeDir },
    });
    env.onDispose(() => mcp.stop());
    await mcp.start();

    const mcpPublic = createMcpHttpDriver(mcp.baseUrl, { bearerToken: publicOnlyToken });
    env.onDispose(() => mcpPublic.close());
    const initPub = await mcpPublic.initialize();
    expect(initPub.status).toBe(200);
    const searchPub = await mcpPublic.rpc("tools/call", {
      name: "memory_search",
      arguments: { query: "f14_scope_probe", limit: 10 },
    });
    expect(searchPub.status).toBe(200);
    expect(searchPub.rawText).toContain(publicMem.memory.id);
    expect(searchPub.rawText).not.toContain(workMem.memory.id);
  });

  it("[Tier 1][F14] Listeners enforce Bearer/session auth on SSE and DELETE without leaking tokens in responses or logs", async () => {
    const env = await makeIsolatedEnv("f14-t1-token-exposure-sse-delete");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const actionLogMod = await probeTargetModule<ActionLogModuleLike>(
      "src/core/actionLog.ts",
      "ActionLog",
      ["ActionLog"],
    );
    const costAuditMod = await probeContractTarget<CostAuditModuleLike>(CONTRACT_TARGETS.costAudit);
    if (!apiMod.LocalApiServer || !mcpMod.McpServer || !actionLogMod.ActionLog || !costAuditMod.CostAuditLog) {
      throw new Error("Missing required modules.");
    }

    const apiSecretToken = "sk-astra-localapi-secret-99887766";
    const mcpSecretToken = "sk-astra-mcpserver-secret-55443322";
    const actionLog = new actionLogMod.ActionLog(join(env.dataDir, "action-log.json"));
    const costAudit = new costAuditMod.CostAuditLog(join(env.dataDir, "cost-audit.json"));

    const mcp = new mcpMod.McpServer({
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      bearerToken: mcpSecretToken,
      dataDir: env.dataDir,
      actionLog,
      costAudit,
    });
    env.onDispose(() => mcp.stop());
    await mcp.start();

    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: apiSecretToken,
      dataDir: env.dataDir,
      mcpServer: mcp,
      actionLog,
      costAudit,
    });
    env.onDispose(() => api.stop());
    await api.start();

    // 1. 401 responses never echo expected or presented tokens
    const apiUnauth = await httpRequestRaw(`${api.baseUrl}/v1/health`, {
      bearerToken: "sk-wrong-presented-token-1122",
    });
    expect(apiUnauth.status).toBe(401);
    assertNoSecretsInOutput(apiUnauth.bodyText, [apiSecretToken, mcpSecretToken, "sk-wrong-presented-token-1122"]);

    const mcpUnauth = await httpRequestRaw(mcp.baseUrl, {
      method: "POST",
      bearerToken: "sk-wrong-mcp-presented-3344",
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(mcpUnauth.status).toBe(401);
    assertNoSecretsInOutput(mcpUnauth.bodyText, [apiSecretToken, mcpSecretToken, "sk-wrong-mcp-presented-3344"]);

    // 2. Status endpoints never leak tokens
    const mcpStatus = await httpRequestRaw(`${api.baseUrl}/v1/mcp`, { bearerToken: apiSecretToken });
    expect(mcpStatus.status).toBe(200);
    assertNoSecretsInOutput(mcpStatus.bodyText, [apiSecretToken, mcpSecretToken]);

    const a2aStatus = await httpRequestRaw(`${api.baseUrl}/v1/a2a`, { bearerToken: apiSecretToken });
    expect(a2aStatus.status).toBe(200);
    assertNoSecretsInOutput(a2aStatus.bodyText, [apiSecretToken, mcpSecretToken]);

    // 3. MCP GET SSE requires Bearer and DELETE requires Bearer + Mcp-Session-Id
    const unauthSse = await openSseClient(mcp.baseUrl);
    try {
      expect(unauthSse.status).toBe(401);
    } finally {
      await unauthSse.close();
    }

    const mcpDriver = createMcpHttpDriver(mcp.baseUrl, { bearerToken: mcpSecretToken });
    env.onDispose(() => mcpDriver.close());
    const init = await mcpDriver.initialize();
    expect(init.status).toBe(200);
    const sid = init.sessionId ?? "";
    expect(sid.length).toBeGreaterThan(0);

    const authSse = await mcpDriver.openSse();
    try {
      expect(authSse.status).toBe(200);
    } finally {
      await authSse.close();
    }

    const delNoAuth = await httpRequestRaw(mcp.baseUrl, {
      method: "DELETE",
      headers: { "Mcp-Session-Id": sid },
    });
    expect(delNoAuth.status).toBe(401);

    const delNoSid = await httpRequestRaw(mcp.baseUrl, {
      method: "DELETE",
      bearerToken: mcpSecretToken,
    });
    expect(delNoSid.status).toBe(400);

    const delOk = await mcpDriver.deleteSession(sid);
    expect(delOk.status).toBe(204);

    const delAgain = await mcpDriver.deleteSession(sid);
    expect(delAgain.status).toBe(404);
  });

  it("[Tier 1][F14] A2aTransport succeeds over mTLS + Bearer token + Ed25519 signed envelope", async () => {
    const env = await makeIsolatedEnv("f14-t1-a2a-mtls-bearer");
    const a2aMod = await probeContractTarget<A2aTransportModuleLike>(CONTRACT_TARGETS.a2aTransport);
    if (!a2aMod.A2aTransport) throw new Error("Missing A2aTransport.");

    const fixtures = await generateMtlsFixtures(join(env.tmpDir, "mtls"));
    const clientCertSha256 = certSha256(fixtures.clientCertPem);
    const keysA = makeEd25519KeyPair();
    const keysB = makeEd25519KeyPair();
    const a2aToken = "f14-a2a-shared-bearer-token";

    let receivedByB: Record<string, unknown> | null = null;
    const peerB = new a2aMod.A2aTransport({
      nodeId: "peer-b",
      host: "127.0.0.1",
      port: 0,
      mode: "https",
      privateKeyPem: keysB.privateKey,
      publicKeyPem: keysB.publicKey,
      bearerToken: a2aToken,
      trustedPeers: { "peer-a": keysA.publicKey },
      trustedPeerCerts: { "peer-a": clientCertSha256 },
      tls: {
        certPem: fixtures.serverCertPem,
        keyPem: fixtures.serverKeyPem,
        caPem: fixtures.caCertPem,
        requestCert: true,
      },
      onMessage: async (ctx: { payload: Record<string, unknown> }) => {
        receivedByB = ctx.payload;
        return { ack: true, echo: ctx.payload["greeting"] };
      },
    });
    env.onDispose(() => peerB.close());
    await peerB.start();

    const peerA = new a2aMod.A2aTransport({
      nodeId: "peer-a",
      host: "127.0.0.1",
      port: 0,
      mode: "https",
      privateKeyPem: keysA.privateKey,
      publicKeyPem: keysA.publicKey,
      // A's own inbound token is never sent out; B's token is A's credential for B.
      bearerToken: "f14-a2a-peer-a-inbound-token",
      peerBearerTokens: { "peer-b": a2aToken },
      trustedPeers: { "peer-b": keysB.publicKey },
      trustedPeerCerts: { "peer-b": fixtures.serverCertSha256 },
      tls: {
        certPem: fixtures.clientCertPem,
        keyPem: fixtures.clientKeyPem,
        caPem: fixtures.caCertPem,
        requestCert: true,
      },
    });
    env.onDispose(() => peerA.close());

    const sendRes = await peerA.send(peerB.url, {
      targetPeerId: "peer-b",
      skillId: "status.ping",
      payload: { greeting: "hello-mtls" },
      expectedCertSha256: fixtures.serverCertSha256,
    });
    expect(sendRes.ok).toBe(true);
    expect(sendRes.status).toBe(200);
    expect(sendRes.response).toEqual({ ack: true, echo: "hello-mtls" });
    expect(receivedByB).toEqual({ greeting: "hello-mtls" });

    // Valid mTLS + valid Bearer on raw HTTPS client reaches envelope validation (400), not 401
    const directRes = await httpsMtlsRequest(peerB.url, {
      method: "POST",
      caPem: fixtures.caCertPem,
      certPem: fixtures.clientCertPem,
      keyPem: fixtures.clientKeyPem,
      expectedCertSha256: fixtures.serverCertSha256,
      bearerToken: a2aToken,
      body: { malformed: true },
    });
    expect(directRes.status).toBe(400);
  });

  it("[Tier 1][F14] WyomingBridgeServer accepts authenticated satellite client for describe, ping, transcribe, and synthesize", async () => {
    const env = await makeIsolatedEnv("f14-t1-wyoming-auth-ok");
    const wyMod = await probeTargetModule<WyomingModuleLike>(
      "plugins/home-assistant-mqtt/wyoming.ts",
      "WyomingBridgeServer",
      ["WyomingBridgeServer"],
    );
    if (!wyMod.WyomingBridgeServer) throw new Error("Missing WyomingBridgeServer.");

    const wyToken = "f14-wyoming-satellite-token";
    const srv = new wyMod.WyomingBridgeServer({
      host: "127.0.0.1",
      port: 0,
      authToken: wyToken,
      onTranscribe: async (pcm: Buffer) => ({
        text: `transcribed-${pcm.byteLength}`,
        language: "en",
      }),
      onSynthesize: async (text: string) => ({
        audioPcm: Buffer.from(`pcm:${text}`, "utf8"),
        format: { rate: 24_000, width: 2, channels: 1 },
      }),
    });
    env.onDispose(() => srv.stop());
    const addr = await srv.start();

    const driver = createWyomingTcpDriver("127.0.0.1", addr.port);
    env.onDispose(() => driver.close());
    await driver.connect();

    // Authenticate first (works with dedicated auth frame or per-frame token)
    driver.sendFrame({ type: "auth", data: { token: wyToken } });
    driver.sendFrame({ type: "describe", data: { token: wyToken } });

    let infoFrame = await driver.nextFrame(2_000);
    if (infoFrame.type.startsWith("auth")) {
      infoFrame = await driver.nextFrame(2_000);
    }
    expect(infoFrame.type).toBe("info");

    driver.sendFrame({ type: "ping", data: { text: "keepalive", token: wyToken } });
    const pong = await driver.nextFrame(2_000);
    expect(pong.type).toBe("pong");
    expect(pong.data?.["text"]).toBe("keepalive");

    driver.sendFrame({ type: "transcribe", data: { language: "en" } });
    driver.sendFrame({ type: "audio-start", data: { rate: 16_000, width: 2, channels: 1 } });
    driver.sendFrame({
      type: "audio-chunk",
      data: { rate: 16_000, width: 2, channels: 1 },
      payload: Buffer.alloc(64, 1),
    });
    driver.sendFrame({ type: "audio-stop" });
    const transcript = await driver.nextFrame(2_000);
    expect(transcript.type).toBe("transcript");
    expect(transcript.data?.["text"]).toBe("transcribed-64");

    driver.sendFrame({ type: "synthesize", data: { text: "hello" } });
    const startEv = await driver.nextFrame(2_000);
    expect(startEv.type).toBe("audio-start");
    const chunkEv = await driver.nextFrame(2_000);
    expect(chunkEv.type).toBe("audio-chunk");
    expect(chunkEv.payload?.toString("utf8")).toBe("pcm:hello");
    const stopEv = await driver.nextFrame(2_000);
    expect(stopEv.type).toBe("audio-stop");

    await driver.close();
  });

  it("[Tier 1][F14] Per-client rate limiting isolates independent client quotas on LocalApiServer and McpServer", async () => {
    const env = await makeIsolatedEnv("f14-t1-per-client-ratelimit-ok");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    if (!apiMod.LocalApiServer || !mcpMod.McpServer) {
      throw new Error("Missing LocalApiServer or McpServer.");
    }

    const tokA = "f14-client-a-token";
    const tokB = "f14-client-b-token";
    const tokens = [
      { token: tokA, id: "client-a", scopes: ["read:health", "read:memory"] },
      { token: tokB, id: "client-b", scopes: ["read:health", "read:memory"] },
    ];

    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      tokens,
      rateLimitPerMinute: 4,
      dataDir: env.dataDir,
    });
    env.onDispose(() => api.stop());
    await api.start();

    // 3 requests from A + 3 requests from B = 6 > 4 global, both clients within own 4/min quota
    for (let i = 0; i < 3; i += 1) {
      const resA = await httpRequestRaw(`${api.baseUrl}/v1/health`, { bearerToken: tokA });
      expect(resA.status).toBe(200);
    }
    for (let i = 0; i < 3; i += 1) {
      const resB = await httpRequestRaw(`${api.baseUrl}/v1/health`, { bearerToken: tokB });
      expect(resB.status).toBe(200);
    }

    const mcp = new mcpMod.McpServer({
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      tokens,
      rateLimitPerMinute: 4,
      dataDir: env.dataDir,
    });
    env.onDispose(() => mcp.stop());
    await mcp.start();

    const drvA = createMcpHttpDriver(mcp.baseUrl, { bearerToken: tokA });
    const drvB = createMcpHttpDriver(mcp.baseUrl, { bearerToken: tokB });
    env.onDispose(() => drvA.close());
    env.onDispose(() => drvB.close());

    expect((await drvA.initialize()).status).toBe(200);
    expect((await drvA.rpc("tools/list")).status).toBe(200);
    expect((await drvA.rpc("tools/list")).status).toBe(200);

    expect((await drvB.initialize()).status).toBe(200);
    expect((await drvB.rpc("tools/list")).status).toBe(200);
    expect((await drvB.rpc("tools/list")).status).toBe(200);
  });

  it("[Tier 1][F14] McpServer (transport: stdio) serves initialize, tools/list, and memory_search and blocks reads under handsOff", async () => {
    const env = await makeIsolatedEnv("f14-t1-mcp-stdio");
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const memMod = await probeContractTarget<MemoryModuleLike>(CONTRACT_TARGETS.memory);
    const storeMod = await probeContractTarget<StoreModuleLike>(CONTRACT_TARGETS.store);
    const exclMod = await probeContractTarget<ExclusionModuleLike>(CONTRACT_TARGETS.exclusionPolicy);
    if (!mcpMod.McpServer || !memMod.MemoryStore || !storeMod.HerStore || !exclMod.ExclusionPolicy) {
      throw new Error("Missing required MCP stdio dependencies.");
    }

    const store = new storeMod.HerStore(join(env.dataDir, "her.db"));
    store.ensureM2Tables();
    env.onDispose(() => store.close());
    const memory = new memMod.MemoryStore(join(env.dataDir, "memory.json"), store);
    await memory.load();

    const leakedSecret = "sk-ant-api03-STDIOSECRETVALUE1234567890";
    const pubMem = await memory.save({
      kind: "fact",
      text: `f14_stdio_probe allowed note ${leakedSecret}`,
      provenanceClass: "owner_direct",
    });
    const exclMem = await memory.save({
      kind: "fact",
      text: "f14_stdio_probe excluded finance note",
      provenanceClass: "owner_direct",
      sourceExcerpt: "~/finance/private.csv",
    });

    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: env.homeDir,
      workspace: env.workspaceDir,
      paths: ["~/finance/**"],
    });

    let currentCtx: Record<string, unknown> = {
      workspace: env.workspaceDir,
      home: env.homeDir,
    };

    const inStream = new PassThrough();
    const outStream = new PassThrough();
    const stdioDriver = createMcpStdioDriver(inStream, outStream);

    const mcp = new mcpMod.McpServer({
      transport: "stdio",
      stdin: inStream,
      stdout: outStream,
      memory,
      exclusionPolicy,
      dataDir: env.dataDir,
      policyContext: () => currentCtx,
    });
    const servePromise = mcp.start();
    env.onDispose(async () => {
      stdioDriver.close();
      await mcp.stop();
      inStream.end();
      outStream.end();
      await servePromise.catch(() => undefined);
    });

    const init = await stdioDriver.rpc("initialize", {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "stdio-e2e", version: "1.0.0" },
    });
    expect(asRecord(init["result"])?.["protocolVersion"]).toBeTruthy();

    const listRes = await stdioDriver.rpc("tools/list");
    const tools = (asRecord(listRes["result"])?.["tools"] ?? []) as Array<{ name?: string }>;
    const names = tools.map((t) => t.name);
    expect(names).toContain("memory_search");
    expect(names).toContain("memory_get");
    expect(names).not.toContain("run_command");
    expect(names).not.toContain("operate");

    const searchRes = await stdioDriver.rpc("tools/call", {
      name: "memory_search",
      arguments: { query: "f14_stdio_probe", limit: 10 },
    });
    const searchRaw = JSON.stringify(searchRes["result"] ?? {});
    expect(searchRaw).toContain(pubMem.memory.id);
    expect(searchRaw).not.toContain(exclMem.memory.id);
    expect(searchRaw).not.toContain(leakedSecret);

    // handsOff blocks stdio reads
    currentCtx = { workspace: env.workspaceDir, home: env.homeDir, handsOff: true };
    const handsOffList = await stdioDriver.rpc("resources/list");
    expect(asRecord(handsOffList["error"])?.["code"]).toBe(-32003);
    const handsOffCall = await stdioDriver.rpc("tools/call", {
      name: "memory_search",
      arguments: { query: "f14_stdio_probe" },
    });
    expect(asRecord(handsOffCall["error"])?.["code"]).toBe(-32003);
  });

  it("[Tier 2][F14] Invalid, missing, or duplicate Host headers and evil Origin headers are rejected on LocalApiServer and McpServer", async () => {
    const env = await makeIsolatedEnv("f14-t2-host-origin-reject");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    if (!apiMod.LocalApiServer || !mcpMod.McpServer) {
      throw new Error("Missing LocalApiServer or McpServer.");
    }

    const apiToken = "f14-t2-host-api-token";
    const mcpToken = "f14-t2-host-mcp-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: apiToken,
      dataDir: env.dataDir,
    });
    env.onDispose(() => api.stop());
    await api.start();

    const mcp = new mcpMod.McpServer({
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      bearerToken: mcpToken,
      dataDir: env.dataDir,
    });
    env.onDispose(() => mcp.stop());
    await mcp.start();

    const apiPort = portFromUrl(api.baseUrl);
    const mcpPort = portFromUrl(mcp.baseUrl);

    // Evil Host (DNS rebinding)
    const apiBadHost = await httpRequestRaw(`${api.baseUrl}/v1/health`, {
      bearerToken: apiToken,
      headers: { Host: "evil.rebind.local:9999" },
    });
    expect([400, 403]).toContain(apiBadHost.status);

    const mcpBadHost = await httpRequestRaw(mcp.baseUrl, {
      method: "POST",
      bearerToken: mcpToken,
      headers: { Host: "evil.rebind.local:9999" },
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect([400, 403]).toContain(mcpBadHost.status);

    // Duplicate Host header & Missing Host header via raw TCP socket
    const apiDupHost = await rawSocketHttp(
      "127.0.0.1",
      apiPort,
      `GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:${apiPort}\r\nHost: evil.example\r\nAuthorization: Bearer ${apiToken}\r\nConnection: close\r\n\r\n`,
    );
    expect([400, 403]).toContain(apiDupHost.status);

    const apiNoHost = await rawSocketHttp(
      "127.0.0.1",
      apiPort,
      `GET /v1/health HTTP/1.1\r\nAuthorization: Bearer ${apiToken}\r\nConnection: close\r\n\r\n`,
    );
    expect([400, 403]).toContain(apiNoHost.status);

    const mcpDupHost = await rawSocketHttp(
      "127.0.0.1",
      mcpPort,
      `POST / HTTP/1.1\r\nHost: 127.0.0.1:${mcpPort}\r\nHost: evil.example\r\nAuthorization: Bearer ${mcpToken}\r\nContent-Type: application/json\r\nContent-Length: 44\r\nConnection: close\r\n\r\n{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
    );
    expect([400, 403]).toContain(mcpDupHost.status);

    // Evil Origin (CSRF / cross-origin browser fetch)
    const apiEvilOriginGet = await httpRequestRaw(`${api.baseUrl}/v1/health`, {
      bearerToken: apiToken,
      headers: { Origin: "https://evil.example" },
    });
    expect(apiEvilOriginGet.status).toBe(403);

    const apiEvilOriginPost = await httpRequestRaw(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      bearerToken: apiToken,
      headers: { Origin: "https://evil.example" },
      body: { query: "test" },
    });
    expect(apiEvilOriginPost.status).toBe(403);

    const mcpEvilOriginPost = await httpRequestRaw(mcp.baseUrl, {
      method: "POST",
      bearerToken: mcpToken,
      headers: { Origin: "https://evil.example" },
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
    });
    expect(mcpEvilOriginPost.status).toBe(403);

    const mcpEvilOriginSse = await openSseClient(mcp.baseUrl, {
      bearerToken: mcpToken,
      headers: { Origin: "https://evil.example" },
    });
    try {
      expect(mcpEvilOriginSse.status).toBe(403);
    } finally {
      await mcpEvilOriginSse.close();
    }
  });

  it("[Tier 2][F14] Cross-scope tokens cannot read all memory across LocalApiServer or McpServer", async () => {
    const env = await makeIsolatedEnv("f14-t2-cross-scope-denied");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const memMod = await probeContractTarget<MemoryModuleLike>(CONTRACT_TARGETS.memory);
    const storeMod = await probeContractTarget<StoreModuleLike>(CONTRACT_TARGETS.store);
    if (!apiMod.LocalApiServer || !mcpMod.McpServer || !memMod.MemoryStore || !storeMod.HerStore) {
      throw new Error("Missing required modules.");
    }

    const store = new storeMod.HerStore(join(env.dataDir, "her.db"));
    store.ensureM2Tables();
    env.onDispose(() => store.close());
    const memory = new memMod.MemoryStore(join(env.dataDir, "memory.json"), store);
    await memory.load();

    const secretFile = join(env.workspaceDir, "private-notes", "strategy.md");
    const secretMem = await memory.save({
      kind: "fact",
      text: "f14_cross_scope_secret confidential strategy",
      provenanceClass: "owner_direct",
      namespace: "executive",
      tags: ["scope:executive", `path:${secretFile}`],
      sourceExcerpt: secretFile,
    });

    const ownerToken = "f14-t2-owner-token";
    const healthOnlyToken = "f14-t2-health-only";
    const publicOnlyToken = "f14-t2-public-only";
    const ownerMemoryScope = {
      namespaces: ["*"],
      visibilities: ["public", "shared", "private"] as const,
      allowEpisodes: true,
    };
    const tokens = [
      { token: healthOnlyToken, id: "health-only", scopes: ["read:health"] },
      {
        token: publicOnlyToken,
        id: "public-only",
        scopes: ["read:memory"],
        memoryScope: { namespaces: ["public"] },
      },
    ];

    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: ownerToken,
      bearerTokenMemoryScope: ownerMemoryScope,
      tokens,
      memory,
      dataDir: env.dataDir,
      policyContext: { workspace: env.workspaceDir, home: env.homeDir },
    });
    env.onDispose(() => api.stop());
    await api.start();

    // health-only token denied on memory endpoints
    const healthTryMem = await httpRequestRaw(`${api.baseUrl}/v1/memory`, {
      bearerToken: healthOnlyToken,
    });
    expect(healthTryMem.status).toBe(403);

    const healthTrySearch = await httpRequestRaw(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      bearerToken: healthOnlyToken,
      body: { query: "f14_cross_scope_secret" },
    });
    expect(healthTrySearch.status).toBe(403);

    // public-only token cannot read out-of-scope memory by ID or search
    const pubTryGetId = await httpRequestRaw(`${api.baseUrl}/v1/memory/${secretMem.memory.id}`, {
      bearerToken: publicOnlyToken,
    });
    expect([403, 404]).toContain(pubTryGetId.status);

    const pubTrySearch = await httpRequestRaw<{ results?: Array<{ id: string }> }>(
      `${api.baseUrl}/v1/memory/search`,
      {
        method: "POST",
        bearerToken: publicOnlyToken,
        body: { query: "f14_cross_scope_secret", limit: 10 },
      },
    );
    expect(pubTrySearch.bodyText).not.toContain(secretMem.memory.id);
    expect(pubTrySearch.bodyText).not.toContain("f14_cross_scope_secret");

    const mcp = new mcpMod.McpServer({
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      bearerToken: ownerToken,
      bearerTokenMemoryScope: ownerMemoryScope,
      tokens,
      memory,
      dataDir: env.dataDir,
      policyContext: { workspace: env.workspaceDir, home: env.homeDir },
    });
    env.onDispose(() => mcp.stop());
    await mcp.start();

    const mcpPub = createMcpHttpDriver(mcp.baseUrl, { bearerToken: publicOnlyToken });
    env.onDispose(() => mcpPub.close());
    await mcpPub.initialize();

    const resList = await mcpPub.rpc("resources/list");
    expect(resList.rawText).not.toContain(secretMem.memory.id);

    const resRead = await mcpPub.rpc("resources/read", {
      uri: `astra://memory/${secretMem.memory.id}`,
    });
    expect(resRead.body["error"]).toBeDefined();

    const memGet = await mcpPub.rpc("tools/call", {
      name: "memory_get",
      arguments: { id: secretMem.memory.id },
    });
    expect(memGet.rawText).not.toContain("f14_cross_scope_secret");
  });

  it("[Tier 2][F14] handsOff, readOutsideText/visualTaint block reads and per-client rate limiting returns 429 without starving other clients", async () => {
    const env = await makeIsolatedEnv("f14-t2-taint-handsoff-ratelimit");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const memMod = await probeContractTarget<MemoryModuleLike>(CONTRACT_TARGETS.memory);
    const storeMod = await probeContractTarget<StoreModuleLike>(CONTRACT_TARGETS.store);
    if (!apiMod.LocalApiServer || !mcpMod.McpServer || !memMod.MemoryStore || !storeMod.HerStore) {
      throw new Error("Missing required modules.");
    }

    const store = new storeMod.HerStore(join(env.dataDir, "her.db"));
    store.ensureM2Tables();
    env.onDispose(() => store.close());
    const memory = new memMod.MemoryStore(join(env.dataDir, "memory.json"), store);
    await memory.load();
    await memory.save({
      kind: "fact",
      text: "f14_taint_probe normal memory",
      provenanceClass: "owner_direct",
    });

    let currentCtx: Record<string, unknown> = {
      workspace: env.workspaceDir,
      home: env.homeDir,
    };

    const tokOwner = "f14-t2-owner-taint-token";
    const tokA = "f14-t2-rate-client-a";
    const tokB = "f14-t2-rate-client-b";
    const tokens = [
      { token: tokA, id: "client-a", scopes: ["read:health", "read:memory"] },
      { token: tokB, id: "client-b", scopes: ["read:health", "read:memory"] },
    ];

    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: tokOwner,
      tokens,
      rateLimitPerMinute: 60,
      memory,
      dataDir: env.dataDir,
      policyContext: () => currentCtx,
    });
    env.onDispose(() => api.stop());
    await api.start();

    const mcp = new mcpMod.McpServer({
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      bearerToken: tokOwner,
      tokens,
      rateLimitPerMinute: 60,
      memory,
      dataDir: env.dataDir,
      policyContext: () => currentCtx,
    });
    env.onDispose(() => mcp.stop());
    await mcp.start();

    const inStream = new PassThrough();
    const outStream = new PassThrough();
    const mcpStdioClient = createMcpStdioDriver(inStream, outStream);
    const mcpStdio = new mcpMod.McpServer({
      transport: "stdio",
      stdin: inStream,
      stdout: outStream,
      memory,
      dataDir: env.dataDir,
      policyContext: () => currentCtx,
    });
    const stdioServe = mcpStdio.start();
    env.onDispose(async () => {
      mcpStdioClient.close();
      await mcpStdio.stop();
      inStream.end();
      outStream.end();
      await stdioServe.catch(() => undefined);
    });
    await mcpStdioClient.rpc("initialize", {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "stdio-taint-e2e", version: "1.0.0" },
    });

    const mcpClientOwner = createMcpHttpDriver(mcp.baseUrl, { bearerToken: tokOwner });
    const mcpClientB = createMcpHttpDriver(mcp.baseUrl, { bearerToken: tokB });
    env.onDispose(() => mcpClientOwner.close());
    env.onDispose(() => mcpClientB.close());

    // 1. handsOff blocks LocalApiServer reads/SSE (/v1/memory, /v1/events, /v1/tasks, /v1/workflows, /v1/mcp, /v1/a2a) and McpServer (http + stdio)
    currentCtx = { workspace: env.workspaceDir, home: env.homeDir, handsOff: true };
    for (const route of ["/v1/memory", "/v1/tasks", "/v1/workflows", "/v1/mcp", "/v1/a2a"]) {
      const res = await httpRequestRaw(`${api.baseUrl}${route}`, { bearerToken: tokOwner });
      expect(res.status, `handsOff must block GET ${route}`).toBe(403);
    }
    const apiHandsOffScoped = await httpRequestRaw(`${api.baseUrl}/v1/memory`, { bearerToken: tokB });
    expect(apiHandsOffScoped.status).toBe(403);
    const apiHandsOffSse = await openSseClient(`${api.baseUrl}/v1/events`, { bearerToken: tokOwner });
    try {
      expect(apiHandsOffSse.status).toBe(403);
    } finally {
      await apiHandsOffSse.close();
    }

    const mcpHandsOffSse = await mcpClientOwner.openSse();
    try {
      expect(mcpHandsOffSse.status).toBe(403);
    } finally {
      await mcpHandsOffSse.close();
    }
    const stdioHandsOffList = await mcpStdioClient.rpc("resources/list");
    expect(asRecord(stdioHandsOffList["error"])?.["code"]).toBe(-32003);
    const stdioHandsOffCall = await mcpStdioClient.rpc("tools/call", {
      name: "memory_search",
      arguments: { query: "f14_taint_probe" },
    });
    expect(asRecord(stdioHandsOffCall["error"])?.["code"]).toBe(-32003);

    // 2. readOutsideText and visualTaint block reads on LocalApiServer & McpServer (http + stdio) without explicit grant
    currentCtx = { workspace: env.workspaceDir, home: env.homeDir, readOutsideText: true };
    for (const route of ["/v1/memory", "/v1/tasks", "/v1/workflows", "/v1/mcp", "/v1/a2a"]) {
      const res = await httpRequestRaw(`${api.baseUrl}${route}`, { bearerToken: tokOwner });
      expect(res.status, `readOutsideText must block GET ${route}`).toBe(403);
    }
    const apiTaintScoped = await httpRequestRaw(`${api.baseUrl}/v1/memory`, { bearerToken: tokB });
    expect(apiTaintScoped.status).toBe(403);
    const apiTaintSearch = await httpRequestRaw(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      bearerToken: tokOwner,
      body: { query: "f14_taint_probe" },
    });
    expect(apiTaintSearch.status).toBe(403);

    await mcpClientOwner.initialize();
    const mcpTaintList = await mcpClientOwner.rpc("resources/list");
    expect(asRecord(mcpTaintList.body["error"])?.["code"]).toBe(-32003);
    const mcpTaintCall = await mcpClientOwner.rpc("tools/call", {
      name: "memory_search",
      arguments: { query: "f14_taint_probe" },
    });
    expect(asRecord(mcpTaintCall.body["error"])?.["code"]).toBe(-32003);

    const stdioTaintList = await mcpStdioClient.rpc("resources/list");
    expect(asRecord(stdioTaintList["error"])?.["code"]).toBe(-32003);
    const stdioTaintCall = await mcpStdioClient.rpc("tools/call", {
      name: "memory_search",
      arguments: { query: "f14_taint_probe" },
    });
    expect(asRecord(stdioTaintCall["error"])?.["code"]).toBe(-32003);

    currentCtx = { workspace: env.workspaceDir, home: env.homeDir, visualTaint: true };
    for (const route of ["/v1/memory", "/v1/tasks", "/v1/workflows", "/v1/mcp", "/v1/a2a"]) {
      const res = await httpRequestRaw(`${api.baseUrl}${route}`, { bearerToken: tokOwner });
      expect(res.status, `visualTaint must block GET ${route}`).toBe(403);
    }
    const mcpVisualCall = await mcpClientOwner.rpc("tools/call", {
      name: "memory_search",
      arguments: { query: "f14_taint_probe" },
    });
    expect(asRecord(mcpVisualCall.body["error"])?.["code"]).toBe(-32003);
    const stdioVisualCall = await mcpStdioClient.rpc("tools/call", {
      name: "memory_search",
      arguments: { query: "f14_taint_probe" },
    });
    expect(asRecord(stdioVisualCall["error"])?.["code"]).toBe(-32003);

    // 3. Per-client rate limit: burst tokA -> 429, while tokB still gets 200
    currentCtx = { workspace: env.workspaceDir, home: env.homeDir };
    const apiRate = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: tokOwner,
      tokens,
      rateLimitPerMinute: 3,
      memory,
      dataDir: env.dataDir,
      policyContext: () => currentCtx,
    });
    env.onDispose(() => apiRate.stop());
    await apiRate.start();

    const mcpRate = new mcpMod.McpServer({
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      bearerToken: tokOwner,
      tokens,
      rateLimitPerMinute: 3,
      memory,
      dataDir: env.dataDir,
      policyContext: () => currentCtx,
    });
    env.onDispose(() => mcpRate.stop());
    await mcpRate.start();

    const rateClientA = createMcpHttpDriver(mcpRate.baseUrl, { bearerToken: tokA });
    const rateClientB = createMcpHttpDriver(mcpRate.baseUrl, { bearerToken: tokB });
    env.onDispose(() => rateClientA.close());
    env.onDispose(() => rateClientB.close());

    const apiBurstStatuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const r = await httpRequestRaw(`${apiRate.baseUrl}/v1/health`, { bearerToken: tokA });
      apiBurstStatuses.push(r.status);
    }
    expect(apiBurstStatuses).toContain(429);

    const apiClientBOk = await httpRequestRaw(`${apiRate.baseUrl}/v1/health`, { bearerToken: tokB });
    expect(apiClientBOk.status).toBe(200);

    const mcpBurstStatuses: number[] = [];
    await rateClientA.initialize();
    for (let i = 0; i < 4; i += 1) {
      const r = await rateClientA.rpc("tools/list");
      mcpBurstStatuses.push(r.status);
    }
    expect(mcpBurstStatuses).toContain(429);

    await rateClientB.initialize();
    const mcpClientBOk = await rateClientB.rpc("tools/list");
    expect(mcpClientBOk.status).toBe(200);
  });

  it("[Tier 2][F14] A2aTransport, validateA2aPeerUrl, and startA2aLanServer reject plain http:", async () => {
    const env = await makeIsolatedEnv("f14-t2-a2a-reject-http");
    const a2aMod = await probeContractTarget<A2aTransportModuleLike>(CONTRACT_TARGETS.a2aTransport);
    const a2aCardMod = await probeTargetModule<A2aAgentCardModuleLike>(
      "src/core/a2aAgentCard.ts",
      "A2aAgentCard",
      ["A2aTaskBroker", "buildAstraAgentCard", "startA2aLanServer"],
    );
    if (
      !a2aMod.A2aTransport ||
      !a2aMod.validateA2aPeerUrl ||
      !a2aCardMod.A2aTaskBroker ||
      !a2aCardMod.buildAstraAgentCard ||
      !a2aCardMod.startA2aLanServer
    ) {
      throw new Error("Missing A2A exports.");
    }

    const keys = makeEd25519KeyPair();

    // 1. A2aTransport mode: "http" or omitted TLS refused
    let httpTransport: A2aTransportLike | null = null;
    let httpStartErr: unknown;
    try {
      httpTransport = new a2aMod.A2aTransport({
        nodeId: "plain-http-node",
        host: "127.0.0.1",
        port: 0,
        mode: "http",
        privateKeyPem: keys.privateKey,
        publicKeyPem: keys.publicKey,
        bearerToken: "f14-a2a-token",
      });
      await httpTransport.start();
    } catch (err) {
      httpStartErr = err;
    } finally {
      if (httpTransport) await httpTransport.close().catch(() => undefined);
    }
    expect(httpStartErr).toBeInstanceOf(Error);

    // 2. validateA2aPeerUrl rejects plain http://
    const urlCheck = a2aMod.validateA2aPeerUrl("http://127.0.0.1:47910/a2a");
    expect(urlCheck.ok).toBe(false);

    // 3. send() refuses plain http:// target
    const fixtures = await generateMtlsFixtures(join(env.tmpDir, "mtls"));
    const tlsSender = new a2aMod.A2aTransport({
      nodeId: "tls-sender",
      host: "127.0.0.1",
      port: 0,
      mode: "https",
      privateKeyPem: keys.privateKey,
      publicKeyPem: keys.publicKey,
      bearerToken: "f14-a2a-token",
      tls: {
        certPem: fixtures.clientCertPem,
        keyPem: fixtures.clientKeyPem,
        caPem: fixtures.caCertPem,
        requestCert: true,
      },
    });
    env.onDispose(() => tlsSender.close());
    const sendPlainRes = await tlsSender.send("http://127.0.0.1:47910/a2a", {
      skillId: "ping",
      payload: {},
    });
    expect(sendPlainRes.ok).toBe(false);

    // 4. A2aTaskBroker uses validated AgentCard, startA2aLanServer rejects non-LAN public hosts,
    //    and AstraDaemon wires only https: A2aTransport (never plain-HTTP startA2aLanServer)
    const card = a2aCardMod.buildAstraAgentCard({ url: "https://127.0.0.1:47824" });
    const broker = new a2aCardMod.A2aTaskBroker({ card, enabled: true });
    expect(broker.enabled).toBe(true);

    let lanHandle: { url: string; close(): Promise<void> } | null = null;
    let lanErr: unknown;
    try {
      lanHandle = await a2aCardMod.startA2aLanServer({
        host: "8.8.8.8",
        port: 0,
        broker,
        bearerToken: "f14-a2a-token",
      });
    } catch (err) {
      lanErr = err;
    } finally {
      if (lanHandle) await lanHandle.close().catch(() => undefined);
    }
    expect(lanErr).toBeInstanceOf(Error);

    await env.scopedProcessEnv(async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: env.dataDir,
        workspaceDirOverride: env.workspaceDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      env.onDispose(() => daemon.stop());
      await daemon.start();
      await daemon.getConfigStore().update({
        listeners: {
          ...daemon.getConfigStore().value.listeners,
          a2a: {
            enabled: true,
            lanOptIn: false,
            host: "127.0.0.1",
            port: 0,
            bearerToken: "f14-a2a-token",
            allowPublicRelay: false,
          },
        },
      });
      await daemon.syncListenersFromConfig();

      const status = daemon.getListenersStatus().a2a;
      expect(status.running).toBe(true);
      expect(status.baseUrl).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);

      const plainHttpUrl = (status.baseUrl ?? "").replace(/^https:/, "http:");
      await expect(fetch(`${plainHttpUrl}/a2a`, { method: "POST", body: "{}" })).rejects.toThrow();
    });
  });

  it("[Tier 2][F14] A2aTransport rejects untrusted/missing mTLS cert, missing/wrong Bearer token, replay nonce (409), and oversized payload (413)", async () => {
    const env = await makeIsolatedEnv("f14-t2-a2a-auth-replay-size");
    const a2aMod = await probeContractTarget<A2aTransportModuleLike>(CONTRACT_TARGETS.a2aTransport);
    if (!a2aMod.A2aTransport) throw new Error("Missing A2aTransport.");

    const fixtures = await generateMtlsFixtures(join(env.tmpDir, "mtls"));
    const clientCertSha256 = certSha256(fixtures.clientCertPem);
    const keysA = makeEd25519KeyPair();
    const keysB = makeEd25519KeyPair();
    const a2aToken = "f14-t2-a2a-bearer-secret";

    const peerB = new a2aMod.A2aTransport({
      nodeId: "peer-b-strict",
      host: "127.0.0.1",
      port: 0,
      mode: "https",
      maxPayloadBytes: 32 * 1024,
      privateKeyPem: keysB.privateKey,
      publicKeyPem: keysB.publicKey,
      bearerToken: a2aToken,
      trustedPeers: { "peer-a": keysA.publicKey },
      trustedPeerCerts: { "peer-a": clientCertSha256 },
      tls: {
        certPem: fixtures.serverCertPem,
        keyPem: fixtures.serverKeyPem,
        caPem: fixtures.caCertPem,
        requestCert: true,
      },
      onMessage: async () => ({ ok: true }),
    });
    env.onDispose(() => peerB.close());
    await peerB.start();

    // 1. Missing or untrusted client mTLS cert fails TLS handshake
    await expect(
      httpsMtlsRequest(peerB.url, {
        method: "POST",
        caPem: fixtures.caCertPem,
        bearerToken: a2aToken,
        body: {},
      }),
    ).rejects.toThrow();

    await expect(
      httpsMtlsRequest(peerB.url, {
        method: "POST",
        caPem: fixtures.caCertPem,
        certPem: fixtures.untrustedCertPem,
        keyPem: fixtures.untrustedKeyPem,
        bearerToken: a2aToken,
        body: {},
      }),
    ).rejects.toThrow();

    // 2. Trusted mTLS cert with missing or wrong Bearer token returns 401
    const missingBearer = await httpsMtlsRequest(peerB.url, {
      method: "POST",
      caPem: fixtures.caCertPem,
      certPem: fixtures.clientCertPem,
      keyPem: fixtures.clientKeyPem,
      expectedCertSha256: fixtures.serverCertSha256,
      body: {},
    });
    expect(missingBearer.status).toBe(401);

    const wrongBearer = await httpsMtlsRequest(peerB.url, {
      method: "POST",
      caPem: fixtures.caCertPem,
      certPem: fixtures.clientCertPem,
      keyPem: fixtures.clientKeyPem,
      expectedCertSha256: fixtures.serverCertSha256,
      bearerToken: "wrong-a2a-bearer",
      body: {},
    });
    expect(wrongBearer.status).toBe(401);

    // 3. Capture a genuine signed envelope via local mTLS capture server, then test replay (409)
    let capturedEnvelopeRaw = "";
    const captureServer = createHttpsServer(
      {
        key: fixtures.serverKeyPem,
        cert: fixtures.serverCertPem,
        ca: fixtures.caCertPem,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          capturedEnvelopeRaw = Buffer.concat(chunks).toString("utf8");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, senderId: "capture", response: {} }));
        });
      },
    );
    await new Promise<void>((resolve) => captureServer.listen(0, "127.0.0.1", () => resolve()));
    env.onDispose(
      () =>
        new Promise<void>((resolve) => {
          captureServer.closeAllConnections?.();
          captureServer.close(() => resolve());
        }),
    );
    const capAddr = captureServer.address() as AddressInfo;

    const peerA = new a2aMod.A2aTransport({
      nodeId: "peer-a",
      host: "127.0.0.1",
      port: 0,
      mode: "https",
      privateKeyPem: keysA.privateKey,
      publicKeyPem: keysA.publicKey,
      bearerToken: a2aToken,
      tls: {
        certPem: fixtures.clientCertPem,
        keyPem: fixtures.clientKeyPem,
        caPem: fixtures.caCertPem,
        requestCert: true,
      },
    });
    env.onDispose(() => peerA.close());

    const capRes = await peerA.send(`https://127.0.0.1:${capAddr.port}/a2a`, {
      targetPeerId: "peer-b-strict",
      skillId: "status.ping",
      payload: { nonceTest: true },
      expectedCertSha256: fixtures.serverCertSha256,
    });
    expect(capRes.ok).toBe(true);
    expect(capturedEnvelopeRaw.length).toBeGreaterThan(20);

    const firstDelivery = await httpsMtlsRequest(peerB.url, {
      method: "POST",
      caPem: fixtures.caCertPem,
      certPem: fixtures.clientCertPem,
      keyPem: fixtures.clientKeyPem,
      expectedCertSha256: fixtures.serverCertSha256,
      bearerToken: a2aToken,
      headers: { "Content-Type": "application/json" },
      body: capturedEnvelopeRaw,
    });
    expect(firstDelivery.status).toBe(200);

    const replayDelivery = await httpsMtlsRequest(peerB.url, {
      method: "POST",
      caPem: fixtures.caCertPem,
      certPem: fixtures.clientCertPem,
      keyPem: fixtures.clientKeyPem,
      expectedCertSha256: fixtures.serverCertSha256,
      bearerToken: a2aToken,
      headers: { "Content-Type": "application/json" },
      body: capturedEnvelopeRaw,
    });
    expect(replayDelivery.status).toBe(409);

    // 4. Oversized payload > maxPayloadBytes returns 413
    const hugeBody = JSON.stringify({ pad: "A".repeat(40 * 1024) });
    const tooLarge = await httpsMtlsRequest(peerB.url, {
      method: "POST",
      caPem: fixtures.caCertPem,
      certPem: fixtures.clientCertPem,
      keyPem: fixtures.clientKeyPem,
      expectedCertSha256: fixtures.serverCertSha256,
      bearerToken: a2aToken,
      headers: { "Content-Type": "application/json" },
      body: hugeBody,
    });
    expect(tooLarge.status).toBe(413);
  });

  it("[Tier 2][F14] A2aTransport enforces outbound/inbound response-size cap, request timeout, and maxConnections limit", async () => {
    const env = await makeIsolatedEnv("f14-t2-a2a-caps-timeouts-conns");
    const a2aMod = await probeContractTarget<A2aTransportModuleLike>(CONTRACT_TARGETS.a2aTransport);
    if (!a2aMod.A2aTransport) throw new Error("Missing A2aTransport.");

    const fixtures = await generateMtlsFixtures(join(env.tmpDir, "mtls"));
    const keysA = makeEd25519KeyPair();
    const keysB = makeEd25519KeyPair();
    const a2aToken = "f14-t2-a2a-caps-token";

    // Mock mTLS peer for testing client response-size cap and request timeout
    let mode: "huge" | "slow" = "huge";
    const mockPeer = createHttpsServer(
      {
        key: fixtures.serverKeyPem,
        cert: fixtures.serverCertPem,
        ca: fixtures.caCertPem,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req, res) => {
        req.resume();
        if (mode === "huge") {
          const bigPayload = JSON.stringify({
            ok: true,
            senderId: "mock-peer",
            response: { blob: "Z".repeat(64 * 1024) },
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(bigPayload);
          return;
        }
        const t = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, senderId: "mock-peer", response: { late: true } }));
          }
        }, 1_400);
        t.unref();
        req.on("close", () => clearTimeout(t));
      },
    );
    await new Promise<void>((resolve) => mockPeer.listen(0, "127.0.0.1", () => resolve()));
    env.onDispose(
      () =>
        new Promise<void>((resolve) => {
          mockPeer.closeAllConnections?.();
          mockPeer.close(() => resolve());
        }),
    );
    const mockAddr = mockPeer.address() as AddressInfo;

    const clientTransport = new a2aMod.A2aTransport({
      nodeId: "peer-a-capped",
      host: "127.0.0.1",
      port: 0,
      mode: "https",
      maxResponseBytes: 4096,
      requestTimeoutMs: 250,
      timeoutMs: 250,
      privateKeyPem: keysA.privateKey,
      publicKeyPem: keysA.publicKey,
      bearerToken: a2aToken,
      tls: {
        certPem: fixtures.clientCertPem,
        keyPem: fixtures.clientKeyPem,
        caPem: fixtures.caCertPem,
        requestCert: true,
      },
    });
    env.onDispose(() => clientTransport.close());

    // 1. Response-size cap
    mode = "huge";
    const hugeRes = await clientTransport.send(`https://127.0.0.1:${mockAddr.port}/a2a`, {
      skillId: "status.ping",
      payload: {},
      expectedCertSha256: fixtures.serverCertSha256,
    });
    expect(hugeRes.ok).toBe(false);

    // 2. Request timeout (bounded mock at 1400ms vs 250ms timeout -> fails fast)
    mode = "slow";
    const startedAt = Date.now();
    const slowRes = await clientTransport.send(`https://127.0.0.1:${mockAddr.port}/a2a`, {
      skillId: "status.ping",
      payload: {},
      expectedCertSha256: fixtures.serverCertSha256,
    });
    expect(slowRes.ok).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1_100);

    // 3. Server maxConnections limit
    const cappedServer = new a2aMod.A2aTransport({
      nodeId: "peer-b-conn-cap",
      host: "127.0.0.1",
      port: 0,
      mode: "https",
      maxConnections: 2,
      privateKeyPem: keysB.privateKey,
      publicKeyPem: keysB.publicKey,
      bearerToken: a2aToken,
      tls: {
        certPem: fixtures.serverCertPem,
        keyPem: fixtures.serverKeyPem,
        caPem: fixtures.caCertPem,
        requestCert: true,
      },
    });
    env.onDispose(() => cappedServer.close());
    const started = await cappedServer.start();

    const openSockets: TLSSocket[] = [];
    env.onDispose(async () => {
      for (const s of openSockets) s.destroy();
      openSockets.length = 0;
    });

    const openHeldTls = (): Promise<TLSSocket> =>
      new Promise((resolve, reject) => {
        const sock = tlsConnect({
          host: "127.0.0.1",
          port: started.port,
          ca: fixtures.caCertPem,
          cert: fixtures.clientCertPem,
          key: fixtures.clientKeyPem,
          rejectUnauthorized: true,
        });
        sock.once("secureConnect", () => resolve(sock));
        sock.once("error", reject);
      });

    openSockets.push(await openHeldTls());
    openSockets.push(await openHeldTls());

    let thirdRejected = false;
    try {
      const third = await httpsMtlsRequest(cappedServer.url, {
        method: "POST",
        caPem: fixtures.caCertPem,
        certPem: fixtures.clientCertPem,
        keyPem: fixtures.clientKeyPem,
        expectedCertSha256: fixtures.serverCertSha256,
        bearerToken: a2aToken,
        timeoutMs: 800,
        body: {},
      });
      if (third.status === 429 || third.status === 503) {
        thirdRejected = true;
      }
    } catch {
      thirdRejected = true;
    }
    expect(thirdRejected).toBe(true);
  });

  it("[Tier 2][F14] WyomingBridgeServer rejects unauthenticated frames and public IPs", async () => {
    const env = await makeIsolatedEnv("f14-t2-wyoming-unauth-and-ip");
    const wyMod = await probeTargetModule<WyomingModuleLike>(
      "plugins/home-assistant-mqtt/wyoming.ts",
      "WyomingBridgeServer",
      ["WyomingBridgeServer"],
    );
    if (!wyMod.WyomingBridgeServer) throw new Error("Missing WyomingBridgeServer.");

    let synthCalls = 0;
    const srv = new wyMod.WyomingBridgeServer({
      host: "127.0.0.1",
      port: 0,
      authToken: "f14-t2-wyoming-secret-token",
      onSynthesize: async () => {
        synthCalls += 1;
        return {
          audioPcm: Buffer.from("should-not-run", "utf8"),
          format: { rate: 24_000, width: 2, channels: 1 },
        };
      },
    });
    env.onDispose(() => srv.stop());
    const addr = await srv.start();

    // 1. Unauthenticated describe must NOT return info
    const drv1 = createWyomingTcpDriver("127.0.0.1", addr.port);
    env.onDispose(() => drv1.close());
    await drv1.connect();
    drv1.sendFrame({ type: "describe" });

    let gotInfo = false;
    try {
      const frame = await drv1.nextFrame(600);
      if (frame.type === "info") gotInfo = true;
    } catch {
      // Closed socket or timeout after close is expected
    }
    await drv1.close();
    expect(gotInfo).toBe(false);

    // 2. Unauthenticated synthesize must NOT invoke onSynthesize
    const drv2 = createWyomingTcpDriver("127.0.0.1", addr.port);
    env.onDispose(() => drv2.close());
    await drv2.connect();
    drv2.sendFrame({ type: "synthesize", data: { text: "unauthorized" } });
    await new Promise((r) => setTimeout(r, 150));
    await drv2.close();
    expect(synthCalls).toBe(0);

    // 3. Public IP rejected on constructor/start
    const WyomingCtor = wyMod.WyomingBridgeServer;
    expect(
      () =>
        new WyomingCtor({
          host: "8.8.8.8",
          port: 0,
          allowLan: true,
          authToken: "f14-t2-wyoming-secret-token",
        }),
    ).toThrow(/non-LAN|refused/i);
  });

  it("[Tier 2][F14] WyomingBridgeServer enforces header/data/payload caps, maxConnections, idle timeout, and outbound response cap", async () => {
    const env = await makeIsolatedEnv("f14-t2-wyoming-caps-limits");
    const wyMod = await probeTargetModule<WyomingModuleLike>(
      "plugins/home-assistant-mqtt/wyoming.ts",
      "WyomingBridgeServer",
      ["WyomingBridgeServer"],
    );
    if (!wyMod.WyomingBridgeServer) throw new Error("Missing WyomingBridgeServer.");

    const wyToken = "f14-t2-wyoming-caps-token";
    const srv = new wyMod.WyomingBridgeServer({
      host: "127.0.0.1",
      port: 0,
      authToken: wyToken,
      maxConnections: 2,
      idleTimeoutMs: 250,
      authTimeoutMs: 250,
      maxResponseBytes: 16 * 1024,
      onSynthesize: async () => ({
        audioPcm: Buffer.alloc(128 * 1024, 0x41),
        format: { rate: 24_000, width: 2, channels: 1 },
      }),
    });
    env.onDispose(() => srv.stop());
    const addr = await srv.start();

    // 1. Oversized header line (> 16 KiB) triggers protocol error / close
    const drvHdr = createWyomingTcpDriver("127.0.0.1", addr.port);
    env.onDispose(() => drvHdr.close());
    await drvHdr.connect();
    drvHdr.sendRawLine(`{"type":"ping","pad":"${"A".repeat(20 * 1024)}"}`);
    const hdrClosed = await drvHdr.waitForClose(1_000);
    await drvHdr.close();
    expect(hdrClosed).toBe(true);

    // 2. Oversized data_length (> 64 KiB) triggers protocol error / close
    const drvData = createWyomingTcpDriver("127.0.0.1", addr.port);
    env.onDispose(() => drvData.close());
    await drvData.connect();
    drvData.sendRawLine(JSON.stringify({ type: "ping", data_length: 70_000 }));
    const dataClosed = await drvData.waitForClose(1_000);
    await drvData.close();
    expect(dataClosed).toBe(true);

    // 3. Oversized payload_length (> 2 MiB) triggers protocol error / close
    const drvPayload = createWyomingTcpDriver("127.0.0.1", addr.port);
    env.onDispose(() => drvPayload.close());
    await drvPayload.connect();
    drvPayload.sendRawLine(JSON.stringify({ type: "audio-chunk", payload_length: 3_000_000 }));
    const payloadClosed = await drvPayload.waitForClose(1_000);
    await drvPayload.close();
    expect(payloadClosed).toBe(true);

    // 4. Outbound synthesize response exceeding maxResponseBytes (16 KiB) is capped / rejected
    const drvResp = createWyomingTcpDriver("127.0.0.1", addr.port);
    env.onDispose(() => drvResp.close());
    await drvResp.connect();
    drvResp.sendFrame({ type: "auth", data: { token: wyToken } });
    drvResp.sendFrame({ type: "describe", data: { token: wyToken } });

    let authInfo = await drvResp.nextFrame(2_000);
    if (authInfo.type.startsWith("auth")) {
      authInfo = await drvResp.nextFrame(2_000);
    }
    expect(authInfo.type).toBe("info");

    drvResp.sendFrame({ type: "synthesize", data: { text: "giant audio", token: wyToken } });

    let totalSynthBytes = 0;
    let sawResponseError = false;
    for (let i = 0; i < 20; i += 1) {
      try {
        const f = await drvResp.nextFrame(600);
        if (f.type === "error") {
          const errText = JSON.stringify(f.data ?? {});
          expect(errText).not.toMatch(/unauth|invalid\s*token|auth.*required|forbidden/i);
          sawResponseError = true;
          break;
        }
        if (f.type === "audio-chunk" && f.payload) {
          totalSynthBytes += f.payload.byteLength;
        }
        if (f.type === "audio-stop") {
          break;
        }
      } catch {
        break;
      }
    }
    await drvResp.close();
    expect(sawResponseError || (totalSynthBytes > 0 && totalSynthBytes <= 16 * 1024)).toBe(true);

    // 5. Idle silent socket closes within idleTimeoutMs (250ms)
    const drvIdle = createWyomingTcpDriver("127.0.0.1", addr.port);
    env.onDispose(() => drvIdle.close());
    await drvIdle.connect();
    const idleClosed = await drvIdle.waitForClose(900);
    await drvIdle.close();
    expect(idleClosed).toBe(true);

    // 6. maxConnections (2) drops 3rd concurrent socket
    const held1 = createWyomingTcpDriver("127.0.0.1", addr.port);
    const held2 = createWyomingTcpDriver("127.0.0.1", addr.port);
    const third = createWyomingTcpDriver("127.0.0.1", addr.port);
    env.onDispose(() => held1.close());
    env.onDispose(() => held2.close());
    env.onDispose(() => third.close());
    await held1.connect();
    await held2.connect();
    let thirdDropped: boolean;
    try {
      await third.connect(800);
      thirdDropped = await third.waitForClose(800);
    } catch {
      thirdDropped = true;
    } finally {
      await held1.close();
      await held2.close();
      await third.close();
    }
    expect(thirdDropped).toBe(true);
  });
});
