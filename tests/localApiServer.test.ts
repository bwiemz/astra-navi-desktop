import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { LocalEventBus } from "../src/core/eventBus.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { LocalApiServer, registerEcosystemSubsystem } from "../src/core/localApiServer.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { OfflineCoordinator } from "../src/core/offlineCoordinator.ts";
import { HerStore } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { chunkedPieces, filler, plainSocket, postInPieces } from "./helpers/rawHttpPost.ts";

const tempDirs: string[] = [];
const closers: (() => Promise<void>)[] = [];

async function makeTempDir(prefix = "astra-local-api-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("LocalApiServer, OpenAPI Spec & Ecosystem Subsystem (F8.3)", () => {
  it("enforces Bearer auth, rate limits, body caps, memory filtering, tasks, and SSE + EventBus forwarding", async () => {
    const dir = await makeTempDir();
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();

    const exclusionPolicy = new ExclusionPolicy({
      paths: ["~/finance/**"],
      home: dir,
      workspace: dir,
    });

    const clean = await memory.save({
      kind: "fact",
      text: "Local API note token sk-live-secret1234567890 scrubbed",
      provenanceClass: "owner_direct",
    });
    const excluded = await memory.save({
      kind: "fact",
      text: "Hidden payroll 12345",
      provenanceClass: "owner_direct",
      sourceExcerpt: join(dir, "finance", "pay.csv"),
    });
    const qRec = await memory.quarantineTaintedCandidate({
      kind: "fact",
      text: "Quarantined web content",
      reason: "web",
    });

    const eventBus = new LocalEventBus({ enabled: true });
    const offlineCoordinator = new OfflineCoordinator({ forcedOffline: true });
    const token = "local-api-unit-token-77";

    const api = new LocalApiServer({
      bearerToken: token,
      memory,
      exclusionPolicy,
      offlineCoordinator,
      eventBus,
      rateLimitPerMinute: 20,
      maxBodyBytes: 2048,
    });
    closers.push(async () => {
      await api.stop();
      store.close();
    });
    await api.start();

    // 401 without auth
    const unauth = await fetch(`${api.baseUrl}/v1/health`);
    expect(unauth.status).toBe(401);

    // 200 health with offline mode
    const health = await fetch(`${api.baseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { ok: boolean; mode: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.mode).toBe("offline_reduced");

    // Memory search & single-get filter excluded/quarantined and scrub secrets
    const searchRes = await fetch(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query: "Local API note" }),
    });
    expect(searchRes.status).toBe(200);
    const searchText = await searchRes.text();
    expect(searchText).toContain(clean.memory.id);
    expect(searchText).not.toContain(excluded.memory.id);
    expect(searchText).not.toContain(qRec.id);
    expect(searchText).not.toContain("sk-live-secret1234567890");

    const getExcluded = await fetch(`${api.baseUrl}/v1/memory/${excluded.memory.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getExcluded.status).toBe(404);

    // Malformed percent-encoding returns 400 (never 500)
    const badMemUri = await fetch(`${api.baseUrl}/v1/memory/%ZZ`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(badMemUri.status).toBe(400);
    expect(await badMemUri.json()).toEqual({ error: "Invalid URL encoding" });

    const disabledWfRun = await fetch(`${api.baseUrl}/v1/workflows/%ZZ/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: "{}",
    });
    expect(disabledWfRun.status).toBe(404);

    // 413 oversized payload
    const oversized = await fetch(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query: "x".repeat(4000) }),
    });
    expect(oversized.status).toBe(413);

    // Strictly read-only: mutating/execution routes are disabled (F13b)
    const taskCreate = await fetch(`${api.baseUrl}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ title: "Unit test task" }),
    });
    expect(taskCreate.status).toBe(405);
    expect(taskCreate.headers.get("allow")).toBe("GET");

    const wfRun = await fetch(`${api.baseUrl}/v1/workflows/wf-1/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({}),
    });
    expect(wfRun.status).toBe(404);

    for (const forbiddenRoute of [
      "/v1/run_command",
      "/v1/operate",
      "/v1/commands",
      "/v1/tools/run_command",
    ]) {
      const forbiddenRes = await fetch(`${api.baseUrl}${forbiddenRoute}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ command: "whoami" }),
      });
      expect(forbiddenRes.status).toBe(404);
    }

    const memMutate = await fetch(`${api.baseUrl}/v1/memory`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ text: "should not write" }),
    });
    expect(memMutate.status).toBe(405);
    expect(memMutate.headers.get("allow")).toBe("GET");

    const taskList = await fetch(`${api.baseUrl}/v1/tasks`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(taskList.status).toBe(200);
    expect(await taskList.json()).toEqual({ tasks: [] });

    // OpenAPI + OPEN_SPEC docs exist and match v1 routes
    const rootDir = resolve(import.meta.dirname, "..");
    const openApi = await readFile(join(rootDir, "docs/api/openapi.yaml"), "utf8");
    const openSpec = await readFile(join(rootDir, "docs/OPEN_SPEC.md"), "utf8");
    expect(openApi).toMatch(/^openapi:\s*["']?3\.(?:0|1)\.\d+["']?/m);
    expect(openApi).toContain("/v1/health");
    expect(openApi).toContain("/v1/events");
    expect(openSpec).toContain("astra.memory.v1");
  });

  it("wires registerEcosystemSubsystem onto AstraDaemon cleanly", async () => {
    const dir = await makeTempDir();
    const daemon = new AstraDaemon({
      dataDirOverride: join(dir, "data"),
      socketPath: join(dir, "daemon.sock"),
      tokenFile: join(dir, "daemon.token"),
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    const handle = registerEcosystemSubsystem(daemon, {
      localApiOptions: { bearerToken: "daemon-eco-token" },
      mcpServerOptions: { bearerToken: "daemon-mcp-token" },
    });
    closers.push(() => daemon.stop());
    await daemon.start();

    const ecoHealth = await daemon.getRegisteredRpcHandler("ecosystem.health")?.({}, {} as never);
    expect(ecoHealth).toMatchObject({ ok: true });
    expect(handle.eventBus.isEnabled()).toBe(false);
  });

  it("enforces Host/Origin validation, scoped token memory isolation, handsOff/taint latches, per-client rate limits, and SSE caps (F14a)", async () => {
    const dir = await makeTempDir("astra-local-api-f14a-");
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();

    const defaultShared = await memory.save({
      kind: "fact",
      text: "Default shared note",
      provenanceClass: "owner_direct",
    });
    const defaultPrivate = await memory.save({
      kind: "fact",
      text: "Default private secret note",
      provenanceClass: "owner_direct",
      visibility: "private",
      sensitivity: "sensitive",
    });
    const alexPrivateFact = await memory.save({
      kind: "fact",
      text: "Alex private medical note",
      provenanceClass: "owner_direct",
      namespace: "alex",
      visibility: "private",
    });
    const alexPreference = await memory.save({
      kind: "preference",
      text: "Alex prefers matcha tea",
      provenanceClass: "owner_direct",
      namespace: "alex",
      visibility: "shared",
    });

    const healthOnlyToken = generateListenerToken();
    const defaultReaderToken = generateListenerToken();
    const alexFactToken = generateListenerToken();

    let handsOff = false;
    let visualTaint = false;
    let readOutsideText = false;
    let nowMs = 500_000;

    const api = new LocalApiServer({
      memory,
      rateLimitPerMinute: 3,
      rateLimitNow: () => nowMs,
      maxSseClients: 2,
      maxSseClientsPerClient: 1,
      policyContext: () => ({
        workspace: dir,
        handsOff,
        visualTaint,
        readOutsideText,
      }),
      tokens: [
        { id: "tok-health", token: healthOnlyToken, scopes: ["read:health"] },
        {
          id: "tok-default",
          token: defaultReaderToken,
          scopes: ["read:health", "read:memory", "read:events", "read:tasks", "read:workflows", "read:mcp", "read:a2a"],
        },
        {
          id: "tok-alex",
          token: alexFactToken,
          scopes: ["read:health", "read:memory"],
          memoryScope: {
            namespaces: ["alex"],
            visibilities: ["shared", "private"],
            kinds: ["fact"],
            allowEpisodes: false,
          },
        },
      ],
    });
    closers.push(async () => {
      await api.stop();
      store.close();
    });
    await api.start();

    const rawHttpGet = (path: string, headers: Record<string, string>): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> =>
      new Promise((resolveReq, rejectReq) => {
        const url = new URL(api.baseUrl);
        const req = httpRequest(
          {
            hostname: url.hostname,
            port: Number(url.port),
            path,
            method: "GET",
            headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolveReq({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
                headers: res.headers,
              }),
            );
          },
        );
        req.on("error", rejectReq);
        req.end();
      });

    // 1. Host header validation (DNS rebinding protection)
    const port = new URL(api.baseUrl).port;
    const evilHost = await rawHttpGet("/v1/health", {
      Host: `evil.com:${port}`,
      Authorization: `Bearer ${healthOnlyToken}`,
    });
    expect(evilHost.status).toBe(403);
    const wrongPortHost = await rawHttpGet("/v1/health", {
      Host: "127.0.0.1:12345",
      Authorization: `Bearer ${healthOnlyToken}`,
    });
    expect(wrongPortHost.status).toBe(403);

    // 2. Origin header validation (CSRF protection & zero wildcard CORS)
    const evilOrigin = await fetch(`${api.baseUrl}/v1/health`, {
      headers: {
        Authorization: `Bearer ${healthOnlyToken}`,
        Origin: "https://evil.com",
      },
    });
    expect(evilOrigin.status).toBe(403);
    expect(evilOrigin.headers.get("access-control-allow-origin")).toBeNull();

    const nullOrigin = await fetch(`${api.baseUrl}/v1/health`, {
      headers: {
        Authorization: `Bearer ${healthOnlyToken}`,
        Origin: "null",
      },
    });
    expect(nullOrigin.status).toBe(403);

    const samePortOrigin = await fetch(`${api.baseUrl}/v1/health`, {
      headers: {
        Authorization: `Bearer ${healthOnlyToken}`,
        Origin: `http://127.0.0.1:${port}`,
      },
    });
    expect(samePortOrigin.status).toBe(200);
    expect(samePortOrigin.headers.get("access-control-allow-origin")).toBeNull();

    // 3. Scoped token permissions & memory namespace/visibility isolation
    const missingScopeMem = await fetch(`${api.baseUrl}/v1/memory`, {
      headers: { Authorization: `Bearer ${healthOnlyToken}` },
    });
    expect(missingScopeMem.status).toBe(403);

    nowMs += 61_000;
    const defaultMemRes = await fetch(`${api.baseUrl}/v1/memory`, {
      headers: { Authorization: `Bearer ${defaultReaderToken}` },
    });
    expect(defaultMemRes.status).toBe(200);
    const defaultMemText = await defaultMemRes.text();
    expect(defaultMemText).toContain(defaultShared.memory.id);
    expect(defaultMemText).not.toContain(defaultPrivate.memory.id);
    expect(defaultMemText).not.toContain(alexPrivateFact.memory.id);
    expect(defaultMemText).not.toContain(alexPreference.memory.id);

    const alexMemRes = await fetch(`${api.baseUrl}/v1/memory`, {
      headers: { Authorization: `Bearer ${alexFactToken}` },
    });
    expect(alexMemRes.status).toBe(200);
    const alexMemText = await alexMemRes.text();
    expect(alexMemText).toContain(alexPrivateFact.memory.id);
    expect(alexMemText).not.toContain(defaultShared.memory.id);
    expect(alexMemText).not.toContain(alexPreference.memory.id); // kind filtered out

    // Direct GET by ID also blocked across scope
    const crossGet = await fetch(`${api.baseUrl}/v1/memory/${defaultPrivate.memory.id}`, {
      headers: { Authorization: `Bearer ${defaultReaderToken}` },
    });
    expect(crossGet.status).toBe(404);

    // 4. handsOff and taint latches block private routes while keeping /v1/health at 200
    nowMs += 61_000;
    handsOff = true;
    const healthHandsOff = await fetch(`${api.baseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${defaultReaderToken}` },
    });
    expect(healthHandsOff.status).toBe(200);
    expect((await healthHandsOff.json() as { handsOff: boolean }).handsOff).toBe(true);
    expect(
      (await fetch(`${api.baseUrl}/v1/memory`, {
        headers: { Authorization: `Bearer ${defaultReaderToken}` },
      })).status,
    ).toBe(403);
    expect(
      (await fetch(`${api.baseUrl}/v1/tasks`, {
        headers: { Authorization: `Bearer ${defaultReaderToken}` },
      })).status,
    ).toBe(403);

    handsOff = false;
    nowMs += 61_000;
    visualTaint = true;
    expect(
      (await fetch(`${api.baseUrl}/v1/memory/search`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${defaultReaderToken}`,
        },
        body: JSON.stringify({ query: "note" }),
      })).status,
    ).toBe(403);
    visualTaint = false;
    nowMs += 61_000;
    readOutsideText = true;
    expect(
      (await fetch(`${api.baseUrl}/v1/workflows`, {
        headers: { Authorization: `Bearer ${defaultReaderToken}` },
      })).status,
    ).toBe(403);
    readOutsideText = false;

    // 5. Per-client rate limiting isolates noisy Client A from Client B
    nowMs += 61_000;
    for (let i = 0; i < 3; i += 1) {
      const ok = await fetch(`${api.baseUrl}/v1/health`, {
        headers: { Authorization: `Bearer ${healthOnlyToken}` },
      });
      expect(ok.status).toBe(200);
    }
    const limited = await fetch(`${api.baseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${healthOnlyToken}` },
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // Client B (different token) is completely unaffected
    const clientBOk = await fetch(`${api.baseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${alexFactToken}` },
    });
    expect(clientBOk.status).toBe(200);

    // 6. SSE per-client cap returns 429 cleanly
    const sseController1 = new AbortController();
    const sse1 = await fetch(`${api.baseUrl}/v1/events`, {
      headers: { Authorization: `Bearer ${defaultReaderToken}` },
      signal: sseController1.signal,
    });
    expect(sse1.status).toBe(200);
    const sse2 = await fetch(`${api.baseUrl}/v1/events`, {
      headers: { Authorization: `Bearer ${defaultReaderToken}` },
    });
    expect(sse2.status).toBe(429);
    sseController1.abort();
  });

  it("rejects duplicate Host and Origin headers over raw TCP with 403", async () => {
    const token = generateListenerToken();
    const api = new LocalApiServer({ bearerToken: token });
    closers.push(() => api.stop());
    await api.start();

    const port = Number(new URL(api.baseUrl).port);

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

    const dupHostValidFirst = await sendRaw(
      `GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.com:${port}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
    );
    expect(dupHostValidFirst).toMatch(/^HTTP\/1\.1 403\b/);

    const dupHostSame = await sendRaw(
      `GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
    );
    expect(dupHostSame).toMatch(/^HTTP\/1\.1 403\b/);

    const dupOrigin = await sendRaw(
      `GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nOrigin: https://evil.com\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
    );
    expect(dupOrigin).toMatch(/^HTTP\/1\.1 403\b/);
  });

  it("reads a refused body to its end before the 413, so the client gets the 413 rather than a reset", async () => {
    // Answering while the client is still sending, then closing, resets the connection, and a
    // reset makes the client's system throw away the 413 it has not read yet (at once on Windows).
    const dir = await makeTempDir();
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    const token = "local-api-heard-out-token-0123456789";
    const api = new LocalApiServer({
      bearerToken: token,
      memory,
      offlineCoordinator: new OfflineCoordinator({ forcedOffline: true }),
      maxBodyBytes: 2048,
    });
    closers.push(async () => {
      await api.stop();
      store.close();
    });
    await api.start();
    const port = Number(new URL(api.baseUrl).port);
    const head =
      `POST /v1/memory/search HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
      `Authorization: Bearer ${token}\r\nContent-Type: application/json\r\n`;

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

  it("withholds global episodes from namespace- or visibility-scoped tokens in direct LocalApiServer and AstraDaemon", async () => {
    const dir = await makeTempDir("astra-local-api-ep-scope-");
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    const episodic = new EpisodicGraph(store);

    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "personal:notes",
      activeApp: "Notes",
      mode: "active",
      summary: "alpha personal medical episode",
    });

    const defaultToken = generateListenerToken();
    const workScopedToken = generateListenerToken();
    const publicOnlyToken = generateListenerToken();

    const api = new LocalApiServer({
      memory,
      episodicGraph: episodic,
      tokens: [
        {
          id: "tok-default",
          token: defaultToken,
          scopes: ["read:health", "read:memory"],
        },
        {
          id: "tok-work",
          token: workScopedToken,
          scopes: ["read:health", "read:memory"],
          memoryScope: { namespaces: ["work"] },
        },
        {
          id: "tok-public",
          token: publicOnlyToken,
          scopes: ["read:health", "read:memory"],
          memoryScope: { visibilities: ["public"] },
        },
      ],
    });
    closers.push(async () => {
      await api.stop();
      store.close();
    });
    await api.start();

    const defaultRes = await fetch(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${defaultToken}`,
      },
      body: JSON.stringify({ query: "alpha" }),
    });
    expect(defaultRes.status).toBe(200);
    const defaultJson = (await defaultRes.json()) as { episodes: Array<{ summary: string }> };
    expect(defaultJson.episodes.map((e) => e.summary)).toContain("alpha personal medical episode");

    for (const scopedToken of [workScopedToken, publicOnlyToken]) {
      const scopedRes = await fetch(`${api.baseUrl}/v1/memory/search`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${scopedToken}`,
        },
        body: JSON.stringify({ query: "alpha" }),
      });
      expect(scopedRes.status).toBe(200);
      const scopedJson = (await scopedRes.json()) as { episodes: unknown[] };
      expect(scopedJson.episodes).toEqual([]);
    }

    // Also verify live AstraDaemon with allowedNamespaces: ["work"] does not leak global episodes
    const daemonDir = await makeTempDir("astra-daemon-ep-scope-");
    const daemonToken = generateListenerToken();
    const daemon = new AstraDaemon({
      dataDirOverride: daemonDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    closers.push(() => daemon.stop());
    await daemon.start();

    daemon.getEpisodicGraph()?.recordEpisode({
      kind: "contextual_event",
      contextBucket: "personal:calendar",
      activeApp: "Calendar",
      mode: "active",
      summary: "Personal dinner reservation note",
    });

    await daemon.getConfigStore().update({
      listeners: {
        ...daemon.getConfigStore().value.listeners,
        localApi: {
          enabled: true,
          host: "127.0.0.1",
          port: 0,
          bearerToken: daemonToken,
          allowedNamespaces: ["work"],
          allowedVisibilities: ["shared"],
        },
      },
    });
    await daemon.syncListenersFromConfig();

    const daemonBaseUrl = daemon.getListenersStatus().localApi.baseUrl;
    expect(daemonBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const daemonSearchRes = await fetch(`${daemonBaseUrl}/v1/memory/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${daemonToken}`,
      },
      body: JSON.stringify({ query: "Personal dinner" }),
    });
    expect(daemonSearchRes.status).toBe(200);
    const daemonJson = (await daemonSearchRes.json()) as { episodes: unknown[] };
    expect(daemonJson.episodes).toEqual([]);
  });

  it("filters SSE memory.* tags/kinds via isMemoryInAccessScope and enforces mcp.*/a2a.*/health.* scopes", async () => {
    const workToken = generateListenerToken();
    const eventsOnlyToken = generateListenerToken();
    const api = new LocalApiServer({
      tokens: [
        {
          id: "tok-work-sse",
          token: workToken,
          scopes: ["read:events", "read:memory"],
          memoryScope: {
            namespaces: ["work"],
            visibilities: ["public", "shared"],
            kinds: ["fact"],
          },
        },
        {
          id: "tok-events-only",
          token: eventsOnlyToken,
          scopes: ["read:events"],
        },
      ],
    });
    closers.push(() => api.stop());
    await api.start();

    const readStreamChunks = async (token: string): Promise<{ controller: AbortController; getText: () => string }> => {
      const controller = new AbortController();
      const res = await fetch(`${api.baseUrl}/v1/events`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      if (!reader) throw new Error("Missing SSE body reader");
      const decoder = new TextDecoder();
      let buf = "";
      void (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) buf += decoder.decode(value, { stream: true });
          }
        } catch {
          // Abort closes stream
        }
      })();
      // Wait briefly for initial ": connected\n\n"
      await new Promise((r) => setTimeout(r, 30));
      return { controller, getText: () => buf };
    };

    const workStream = await readStreamChunks(workToken);
    const eventsOnlyStream = await readStreamChunks(eventsOnlyToken);
    try {
      api.emitEvent("memory.saved", {
        namespace: "work",
        tags: ["private"],
        text: "WORK_TAG_PRIVATE_SECRET",
      });
      api.emitEvent("memory.saved", {
        namespace: "work",
        tags: ["visibility:private"],
        text: "WORK_VIS_PRIVATE_SECRET",
      });
      api.emitEvent("memory.saved", {
        namespace: "work",
        tags: ["sensitive"],
        text: "WORK_TAG_SENSITIVE_SECRET",
      });
      api.emitEvent("memory.saved", {
        namespace: "work",
        tags: ["sensitivity:sensitive"],
        text: "WORK_SENS_TAG_SECRET",
      });
      api.emitEvent("memory.saved", {
        namespace: "work",
        kind: "preference",
        visibility: "shared",
        text: "WORK_WRONG_KIND_SECRET",
      });
      api.emitEvent("memory.saved", {
        namespace: "work",
        kind: "fact",
        visibility: "shared",
        text: "WORK_ALLOWED_PUBLIC_FACT",
      });

      api.emitEvent("mcp.called", { tool: "MCP_SECRET_EVENT" });
      api.emitEvent("MCP.called", { tool: "MCP_UPPER_SECRET_EVENT" });
      api.emitEvent("a2a.message", { peer: "A2A_SECRET_EVENT" });
      api.emitEvent("health.changed", { ok: false, secretFlag: "HEALTH_SECRET_EVENT" });
      api.emitEvent("system.notice", { msg: "GENERAL_ALLOWED_EVENT" });

      await new Promise((r) => setTimeout(r, 60));

      const workText = workStream.getText();
      expect(workText).not.toContain("WORK_TAG_PRIVATE_SECRET");
      expect(workText).not.toContain("WORK_VIS_PRIVATE_SECRET");
      expect(workText).not.toContain("WORK_TAG_SENSITIVE_SECRET");
      expect(workText).not.toContain("WORK_SENS_TAG_SECRET");
      expect(workText).not.toContain("WORK_WRONG_KIND_SECRET");
      expect(workText).toContain("WORK_ALLOWED_PUBLIC_FACT");
      // workToken lacks read:mcp / read:a2a / read:health
      expect(workText).not.toContain("MCP_SECRET_EVENT");
      expect(workText).not.toContain("A2A_SECRET_EVENT");
      expect(workText).not.toContain("HEALTH_SECRET_EVENT");

      const eventsOnlyText = eventsOnlyStream.getText();
      expect(eventsOnlyText).not.toContain("WORK_ALLOWED_PUBLIC_FACT");
      expect(eventsOnlyText).not.toContain("MCP_SECRET_EVENT");
      expect(eventsOnlyText).not.toContain("MCP_UPPER_SECRET_EVENT");
      expect(eventsOnlyText).not.toContain("A2A_SECRET_EVENT");
      expect(eventsOnlyText).not.toContain("HEALTH_SECRET_EVENT");
      expect(eventsOnlyText).toContain("GENERAL_ALLOWED_EVENT");
    } finally {
      workStream.controller.abort();
      eventsOnlyStream.controller.abort();
    }
  });

  it("enforces monotonic visibility when visibility:public tag appears on private or shared memories and SSE events", async () => {
    const dir = await makeTempDir("astra-local-api-monotonic-vis-");
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();

    const privateWithPubTag = await memory.save({
      kind: "fact",
      text: "MONOTONIC_PRIV_WITH_PUB_TAG",
      provenanceClass: "owner_direct",
      visibility: "private",
      tags: ["visibility:public"],
    });
    const sharedWithPubTag = await memory.save({
      kind: "fact",
      text: "MONOTONIC_SHARED_WITH_PUB_TAG",
      provenanceClass: "owner_direct",
      visibility: "shared",
      tags: ["visibility:public"],
    });
    const untaggedPubTag = await memory.save({
      kind: "fact",
      text: "MONOTONIC_UNTAGGED_PUB_TAG",
      provenanceClass: "owner_direct",
      tags: ["visibility:public"],
    });

    const publicOnlyToken = generateListenerToken();
    const legacyToken = generateListenerToken();
    const api = new LocalApiServer({
      memory,
      tokens: [
        {
          id: "tok-public-only",
          token: publicOnlyToken,
          scopes: ["read:health", "read:memory", "read:events"],
          memoryScope: { visibilities: ["public"] },
        },
        {
          id: "tok-legacy",
          token: legacyToken,
          scopes: ["read:health", "read:memory", "read:events"],
        },
      ],
    });
    closers.push(async () => {
      await api.stop();
      store.close();
    });
    await api.start();

    // GET /v1/memory with public-only token
    const pubListRes = await fetch(`${api.baseUrl}/v1/memory`, {
      headers: { Authorization: `Bearer ${publicOnlyToken}` },
    });
    expect(pubListRes.status).toBe(200);
    const pubListText = await pubListRes.text();
    expect(pubListText).not.toContain(privateWithPubTag.memory.id);
    expect(pubListText).not.toContain("MONOTONIC_PRIV_WITH_PUB_TAG");
    expect(pubListText).not.toContain(sharedWithPubTag.memory.id);
    expect(pubListText).not.toContain("MONOTONIC_SHARED_WITH_PUB_TAG");
    expect(pubListText).toContain(untaggedPubTag.memory.id);

    // GET /v1/memory/:id -> 404 for downgraded private/shared under public-only token
    expect(
      (
        await fetch(`${api.baseUrl}/v1/memory/${privateWithPubTag.memory.id}`, {
          headers: { Authorization: `Bearer ${publicOnlyToken}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${api.baseUrl}/v1/memory/${sharedWithPubTag.memory.id}`, {
          headers: { Authorization: `Bearer ${publicOnlyToken}` },
        })
      ).status,
    ).toBe(404);

    // GET /v1/memory/:id -> 404 for private-with-public-tag under legacy token (public+shared)
    expect(
      (
        await fetch(`${api.baseUrl}/v1/memory/${privateWithPubTag.memory.id}`, {
          headers: { Authorization: `Bearer ${legacyToken}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${api.baseUrl}/v1/memory/${sharedWithPubTag.memory.id}`, {
          headers: { Authorization: `Bearer ${legacyToken}` },
        })
      ).status,
    ).toBe(200);

    // POST /v1/memory/search under public-only token
    const pubSearchRes = await fetch(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${publicOnlyToken}`,
      },
      body: JSON.stringify({ query: "MONOTONIC_" }),
    });
    expect(pubSearchRes.status).toBe(200);
    const pubSearchText = await pubSearchRes.text();
    expect(pubSearchText).not.toContain("MONOTONIC_PRIV_WITH_PUB_TAG");
    expect(pubSearchText).not.toContain("MONOTONIC_SHARED_WITH_PUB_TAG");
    expect(pubSearchText).toContain("MONOTONIC_UNTAGGED_PUB_TAG");

    // POST /v1/memory/search under legacy token
    const legSearchRes = await fetch(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${legacyToken}`,
      },
      body: JSON.stringify({ query: "MONOTONIC_" }),
    });
    expect(legSearchRes.status).toBe(200);
    const legSearchText = await legSearchRes.text();
    expect(legSearchText).not.toContain("MONOTONIC_PRIV_WITH_PUB_TAG");
    expect(legSearchText).toContain("MONOTONIC_SHARED_WITH_PUB_TAG");

    // SSE /v1/events enforcement
    const controller = new AbortController();
    const sseRes = await fetch(`${api.baseUrl}/v1/events`, {
      headers: { Authorization: `Bearer ${publicOnlyToken}` },
      signal: controller.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body?.getReader();
    if (!reader) throw new Error("Missing SSE body reader");
    const decoder = new TextDecoder();
    let sseBuf = "";
    void (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) sseBuf += decoder.decode(value, { stream: true });
        }
      } catch {
        // Abort closes stream
      }
    })();

    try {
      await new Promise((r) => setTimeout(r, 30));
      api.emitEvent("memory.saved", {
        visibility: "private",
        tags: ["visibility:public"],
        text: "SSE_MONOTONIC_PRIV_WITH_PUB_TAG",
      });
      api.emitEvent("memory.saved", {
        visibility: "shared",
        tags: ["visibility:public"],
        text: "SSE_MONOTONIC_SHARED_WITH_PUB_TAG",
      });
      api.emitEvent("memory.saved", {
        tags: ["visibility:public"],
        text: "SSE_MONOTONIC_UNTAGGED_PUB_TAG",
      });
      await new Promise((r) => setTimeout(r, 60));

      expect(sseBuf).not.toContain("SSE_MONOTONIC_PRIV_WITH_PUB_TAG");
      expect(sseBuf).not.toContain("SSE_MONOTONIC_SHARED_WITH_PUB_TAG");
      expect(sseBuf).toContain("SSE_MONOTONIC_UNTAGGED_PUB_TAG");
    } finally {
      controller.abort();
    }
  });

  it("filters LocalEventBus-bridged events (<source>.<topic>) by domain segment scopes", async () => {
    const eventBus = new LocalEventBus({ enabled: true });
    const eventsOnlyToken = generateListenerToken();
    const workMemEventsToken = generateListenerToken();
    const api = new LocalApiServer({
      eventBus,
      tokens: [
        {
          id: "tok-bus-events-only",
          token: eventsOnlyToken,
          scopes: ["read:events"],
        },
        {
          id: "tok-bus-work-mem",
          token: workMemEventsToken,
          scopes: ["read:events", "read:memory"],
          memoryScope: { namespaces: ["work"], visibilities: ["public", "shared"] },
        },
      ],
    });
    closers.push(() => api.stop());
    await api.start();

    const openSse = async (token: string): Promise<{ controller: AbortController; getText: () => string }> => {
      const controller = new AbortController();
      const res = await fetch(`${api.baseUrl}/v1/events`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      if (!reader) throw new Error("Missing SSE body reader");
      const decoder = new TextDecoder();
      let buf = "";
      void (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) buf += decoder.decode(value, { stream: true });
          }
        } catch {
          // Abort closes stream
        }
      })();
      await new Promise((r) => setTimeout(r, 30));
      return { controller, getText: () => buf };
    };

    const eventsOnlyStream = await openSse(eventsOnlyToken);
    const workMemStream = await openSse(workMemEventsToken);
    try {
      eventBus.emit({
        source: "mqtt",
        topic: "memory.saved",
        payload: { namespace: "personal", tags: ["private"], text: "MQTT_MEMORY_LEAK" },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "memory.saved",
        payload: { namespace: "work", visibility: "shared", text: "ECO_WORK_MEMORY_EVENT" },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "mcp.called",
        payload: { tool: "ECO_MCP_CALLED_LEAK" },
      });
      eventBus.emit({
        source: "webhook",
        topic: "a2a.message",
        payload: { peer: "WEBHOOK_A2A_LEAK" },
      });
      eventBus.emit({
        source: "dbus",
        topic: "health.changed",
        payload: { ok: false, secretFlag: "DBUS_HEALTH_LEAK" },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "task.created",
        payload: { id: "ECO_TASK_LEAK" },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "workflows.updated",
        payload: { id: "ECO_WORKFLOW_LEAK" },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "system.ping",
        payload: { msg: "BUS_SYSTEM_PING_ALLOWED" },
      });
      api.emitEvent("system.ping", { msg: "SYSTEM_PING_ALLOWED" });

      await new Promise((r) => setTimeout(r, 60));

      const eventsOnlyText = eventsOnlyStream.getText();
      expect(eventsOnlyText).not.toContain("MQTT_MEMORY_LEAK");
      expect(eventsOnlyText).not.toContain("ECO_WORK_MEMORY_EVENT");
      expect(eventsOnlyText).not.toContain("ECO_MCP_CALLED_LEAK");
      expect(eventsOnlyText).not.toContain("WEBHOOK_A2A_LEAK");
      expect(eventsOnlyText).not.toContain("DBUS_HEALTH_LEAK");
      expect(eventsOnlyText).not.toContain("ECO_TASK_LEAK");
      expect(eventsOnlyText).not.toContain("ECO_WORKFLOW_LEAK");
      expect(eventsOnlyText).toContain("BUS_SYSTEM_PING_ALLOWED");
      expect(eventsOnlyText).toContain("SYSTEM_PING_ALLOWED");

      const workMemText = workMemStream.getText();
      expect(workMemText).not.toContain("MQTT_MEMORY_LEAK");
      expect(workMemText).toContain("ECO_WORK_MEMORY_EVENT");
      expect(workMemText).not.toContain("ECO_MCP_CALLED_LEAK");
      expect(workMemText).not.toContain("WEBHOOK_A2A_LEAK");
      expect(workMemText).not.toContain("DBUS_HEALTH_LEAK");
      expect(workMemText).toContain("SYSTEM_PING_ALLOWED");
    } finally {
      eventsOnlyStream.controller.abort();
      workMemStream.controller.abort();
    }
  });

  it("filters hyphenated, underscored, and plural LocalEventBus topics plus case-insensitive SSE visibility/sensitivity and data.memories[] batches", async () => {
    const eventBus = new LocalEventBus({ enabled: true });
    const eventsOnlyToken = generateListenerToken();
    const defaultMemToken = generateListenerToken();
    const publicMemToken = generateListenerToken();
    const workMemToken = generateListenerToken();

    const api = new LocalApiServer({
      eventBus,
      tokens: [
        {
          id: "tok-r3-events-only",
          token: eventsOnlyToken,
          scopes: ["read:events"],
        },
        {
          id: "tok-r3-default-mem",
          token: defaultMemToken,
          scopes: ["read:events", "read:memory"],
        },
        {
          id: "tok-r3-public-mem",
          token: publicMemToken,
          scopes: ["read:events", "read:memory"],
          memoryScope: { visibilities: ["public"] },
        },
        {
          id: "tok-r3-work-mem",
          token: workMemToken,
          scopes: ["read:events", "read:memory"],
          memoryScope: { namespaces: ["work"], visibilities: ["public", "shared"] },
        },
      ],
    });
    closers.push(() => api.stop());
    await api.start();

    const openSse = async (token: string): Promise<{ controller: AbortController; getText: () => string }> => {
      const controller = new AbortController();
      const res = await fetch(`${api.baseUrl}/v1/events`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      if (!reader) throw new Error("Missing SSE body reader");
      const decoder = new TextDecoder();
      let buf = "";
      void (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) buf += decoder.decode(value, { stream: true });
          }
        } catch {
          // Abort closes stream
        }
      })();
      await new Promise((r) => setTimeout(r, 30));
      return { controller, getText: () => buf };
    };

    const eventsOnlyStream = await openSse(eventsOnlyToken);
    const defaultMemStream = await openSse(defaultMemToken);
    const publicMemStream = await openSse(publicMemToken);
    const workMemStream = await openSse(workMemToken);

    try {
      // 1. Hyphenated, underscored, plural, and multi-domain LocalEventBus topics
      eventBus.emit({
        source: "ecosystem",
        topic: "memory-saved",
        payload: { namespace: "personal", tags: ["private"], text: "HYPHEN_MEM_LEAK" },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "memory_saved",
        payload: { namespace: "personal", tags: ["private"], text: "UNDERSCORE_MEM_LEAK" },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "memories.saved",
        payload: { namespace: "personal", tags: ["private"], text: "PLURAL_MEMORIES_LEAK" },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "mcp-called",
        payload: { tool: "HYPHEN_MCP_LEAK" },
      });
      eventBus.emit({
        source: "webhook",
        topic: "a2a-message",
        payload: { peer: "HYPHEN_A2A_LEAK" },
      });
      eventBus.emit({
        source: "dbus",
        topic: "health-changed",
        payload: { ok: false, tag: "HYPHEN_HEALTH_LEAK" },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "task-created",
        payload: { id: "HYPHEN_TASK_LEAK" },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "workflow-started",
        payload: { id: "HYPHEN_WORKFLOW_LEAK" },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "mcp-memory-saved",
        payload: { namespace: "work", visibility: "shared", tool: "t1", text: "HYPHEN_MULTI_DOMAIN_LEAK" },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "system.ping",
        payload: { msg: "R3_BUS_PING_ALLOWED" },
      });

      // 2. Case-insensitive SSE visibility/sensitivity + monotonic visibility:shared escalation
      api.emitEvent("memory.saved", {
        visibility: "PRIVATE",
        tags: ["visibility:public"],
        text: "UPPER_PRIV_WITH_PUB_TAG",
      });
      api.emitEvent("memory.saved", {
        sensitivity: "SENSITIVE",
        text: "UPPER_SENSITIVE",
      });
      api.emitEvent("memory.saved", {
        visibility: "public",
        tags: ["visibility:shared"],
        text: "SSE_PUB_SHARED_ESCALATED",
      });
      api.emitEvent("memory.saved", {
        visibility: "PUBLIC",
        text: "SSE_UPPER_PUB_ALLOWED",
      });

      // 3. Batch data.memories[] payloads
      eventBus.emit({
        source: "ecosystem",
        topic: "memory.saved",
        payload: {
          memories: [
            { visibility: "public", text: "BATCH_PUB_OK" },
            { namespace: "personal", visibility: "private", text: "BATCH_PRIV_MEM_LEAK" },
          ],
        },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "memory.saved",
        payload: {
          memories: [
            { visibility: "private", text: "BATCH_DEFAULT_NS_PRIV_LEAK" },
          ],
        },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "memories.saved",
        payload: {
          visibility: "public",
          memories: [
            { visibility: "PUBLIC", text: "BATCH_ALL_PUB_ALLOWED" },
          ],
        },
      });
      eventBus.emit({
        source: "ecosystem",
        topic: "memories-synced",
        payload: {
          namespace: "work",
          visibility: "shared",
          memories: [
            { namespace: "work", visibility: "shared", text: "BATCH_WORK_ALLOWED" },
          ],
        },
      });

      await new Promise((r) => setTimeout(r, 60));

      const eventsOnlyText = eventsOnlyStream.getText();
      for (const secret of [
        "HYPHEN_MEM_LEAK",
        "UNDERSCORE_MEM_LEAK",
        "PLURAL_MEMORIES_LEAK",
        "HYPHEN_MCP_LEAK",
        "HYPHEN_A2A_LEAK",
        "HYPHEN_HEALTH_LEAK",
        "HYPHEN_TASK_LEAK",
        "HYPHEN_WORKFLOW_LEAK",
        "HYPHEN_MULTI_DOMAIN_LEAK",
        "UPPER_PRIV_WITH_PUB_TAG",
        "UPPER_SENSITIVE",
        "SSE_PUB_SHARED_ESCALATED",
        "SSE_UPPER_PUB_ALLOWED",
        "BATCH_PRIV_MEM_LEAK",
        "BATCH_DEFAULT_NS_PRIV_LEAK",
        "BATCH_ALL_PUB_ALLOWED",
        "BATCH_WORK_ALLOWED",
      ]) {
        expect(eventsOnlyText).not.toContain(secret);
      }
      expect(eventsOnlyText).toContain("R3_BUS_PING_ALLOWED");

      const defaultMemText = defaultMemStream.getText();
      expect(defaultMemText).not.toContain("HYPHEN_MULTI_DOMAIN_LEAK");
      expect(defaultMemText).not.toContain("UPPER_PRIV_WITH_PUB_TAG");
      expect(defaultMemText).not.toContain("UPPER_SENSITIVE");
      expect(defaultMemText).not.toContain("BATCH_PRIV_MEM_LEAK");
      expect(defaultMemText).not.toContain("BATCH_DEFAULT_NS_PRIV_LEAK");
      expect(defaultMemText).not.toContain("BATCH_WORK_ALLOWED");
      expect(defaultMemText).toContain("SSE_PUB_SHARED_ESCALATED");
      expect(defaultMemText).toContain("SSE_UPPER_PUB_ALLOWED");
      expect(defaultMemText).toContain("BATCH_ALL_PUB_ALLOWED");
      expect(defaultMemText).toContain("R3_BUS_PING_ALLOWED");

      const publicMemText = publicMemStream.getText();
      expect(publicMemText).not.toContain("UPPER_PRIV_WITH_PUB_TAG");
      expect(publicMemText).not.toContain("UPPER_SENSITIVE");
      expect(publicMemText).not.toContain("SSE_PUB_SHARED_ESCALATED");
      expect(publicMemText).not.toContain("BATCH_PRIV_MEM_LEAK");
      expect(publicMemText).not.toContain("BATCH_DEFAULT_NS_PRIV_LEAK");
      expect(publicMemText).toContain("SSE_UPPER_PUB_ALLOWED");
      expect(publicMemText).toContain("BATCH_ALL_PUB_ALLOWED");
      expect(publicMemText).toContain("R3_BUS_PING_ALLOWED");

      const workMemText = workMemStream.getText();
      expect(workMemText).not.toContain("HYPHEN_MULTI_DOMAIN_LEAK");
      expect(workMemText).not.toContain("BATCH_PRIV_MEM_LEAK");
      expect(workMemText).toContain("BATCH_WORK_ALLOWED");
    } finally {
      eventsOnlyStream.controller.abort();
      defaultMemStream.controller.abort();
      publicMemStream.controller.abort();
      workMemStream.controller.abort();
    }
  });

  it("enforces Slowloris and Slow-POST timeouts promptly while keeping SSE streams open", async () => {
    const token = generateListenerToken();
    const api = new LocalApiServer({
      bearerToken: token,
      headersTimeoutMs: 150,
      requestTimeoutMs: 200,
    });
    closers.push(() => api.stop());
    await api.start();

    const port = Number(new URL(api.baseUrl).port);

    // 1. Slowloris partial HTTP headers must be closed promptly (< 1500ms)
    const slowlorisResult = await new Promise<{ elapsedMs: number; data: string }>((resolveTest, rejectTest) => {
      const startMs = Date.now();
      const chunks: Buffer[] = [];
      const sock = createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(`GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
      });
      const failTimer = setTimeout(() => {
        sock.destroy();
        rejectTest(new Error("Slowloris socket stayed open beyond 1500ms"));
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
      sock.on("error", () => {
        // ECONNRESET after server destroy is acceptable on close
      });
    });
    expect(slowlorisResult.elapsedMs).toBeLessThan(1500);

    // 2. Slow-POST incomplete body must return 408 and close promptly (< 1500ms)
    const slowPostResult = await new Promise<{ elapsedMs: number; data: string }>((resolveTest, rejectTest) => {
      const startMs = Date.now();
      const chunks: Buffer[] = [];
      const sock = createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(
          `POST /v1/memory/search HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"query":`,
        );
      });
      const failTimer = setTimeout(() => {
        sock.destroy();
        rejectTest(new Error("Slow-POST socket stayed open beyond 1500ms"));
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
      sock.on("error", () => {
        // Ignore reset on teardown
      });
    });
    expect(slowPostResult.elapsedMs).toBeLessThan(1500);
    expect(slowPostResult.data).toMatch(/^HTTP\/1\.1 408\b/);

    // 3. Legitimate SSE stream stays open past requestTimeoutMs (200ms)
    const sseController = new AbortController();
    const sseRes = await fetch(`${api.baseUrl}/v1/events`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: sseController.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body?.getReader();
    if (!reader) throw new Error("Missing SSE body reader");
    const decoder = new TextDecoder();
    let sseBuf = "";
    void (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) sseBuf += decoder.decode(value, { stream: true });
        }
      } catch {
        // Abort closes stream
      }
    })();

    await new Promise((r) => setTimeout(r, 350));
    api.emitEvent("system.keepalive", { alive: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(sseBuf).toContain("system.keepalive");
    sseController.abort();
  });

  it("Tier-5 T5-01: blocks arbitrary label:/%2f... excluded banking URLs in memories and episodes", async () => {
    const dir = await makeTempDir("astra-local-api-t5-01-");
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    const episodic = new EpisodicGraph(store);
    const exclusionPolicy = new ExclusionPolicy({ home: dir, workspace: dir });

    await memory.save({
      kind: "fact",
      text: "T5_ALLOWED_FACT",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: "T5_TARGET_BYPASS target:/%2fchase.com/login",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await memory.save({
      kind: "fact",
      text: "T5_LINK_BYPASS link:/%2fchase.com/login",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:t5",
      activeApp: "browser",
      mode: "active",
      summary: "T5_EP_HREF href:/%2fchase.com/login",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:t5-ok",
      activeApp: "browser",
      mode: "active",
      summary: "T5_EP_ALLOWED target:/%2fexample.com/docs",
    });

    const token = generateListenerToken();
    const api = new LocalApiServer({
      memory,
      episodicGraph: episodic,
      exclusionPolicy,
      bearerToken: token,
      policyContext: { workspace: dir, home: dir },
    });
    closers.push(async () => {
      await api.stop();
      store.close();
    });
    await api.start();

    const searchRes = await fetch(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query: "T5_", limit: 20 }),
    });
    expect(searchRes.status).toBe(200);
    const bodyText = await searchRes.text();
    expect(bodyText).toContain("T5_ALLOWED_FACT");
    expect(bodyText).toContain("T5_EP_ALLOWED");
    expect(bodyText).not.toContain("T5_TARGET_BYPASS");
    expect(bodyText).not.toContain("T5_LINK_BYPASS");
    expect(bodyText).not.toContain("T5_EP_HREF");
  });

  it("Tier-5 GAP-5: filters WHATWG-whitespace, labeled, and nested hex-encoded file: URIs and falls back to memory.getExclusionPolicy()", async () => {
    const dir = await makeTempDir("astra-local-api-gap5-");
    const home = join(dir, "home");
    const homeNoSlash = home.replace(/^\/+/, "");
    const homeBs = homeNoSlash.replace(/\//g, "\\");
    const store = new HerStore(join(dir, "her.db"));
    const exclusionPolicy = new ExclusionPolicy({
      home,
      workspace: home,
      paths: ["~/finance/**"],
    });
    const rawMemory = new MemoryStore(join(dir, "memory.json"), store);
    await rawMemory.load();
    const episodic = new EpisodicGraph(store);

    await rawMemory.save({
      kind: "fact",
      text: "GAP5_API_SAFE See\nfile:///tmp/pub/readme.md",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await rawMemory.save({
      kind: "fact",
      text: "GAP5_API_SAFE_BS See\nfile:\\\\\\tmp\\pub\\readme.md and \\\\server\\share\\public.txt",
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await rawMemory.save({
      kind: "fact",
      text: "GAP5_API_TAB_SCHEME",
      tags: [`f\tile://${home}/.ssh/id_rsa`],
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await rawMemory.save({
      kind: "fact",
      text: "GAP5_API_TAB_FINANCE",
      tags: [`file://${home}/fi\tnance/q4.csv`],
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await rawMemory.save({
      kind: "fact",
      text: `GAP5_API_LABEL target:file://${home}/.ssh/id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await rawMemory.save({
      kind: "fact",
      text: `GAP5_API_HEX file%25%33%61///${homeNoSlash}/.ssh/id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await rawMemory.save({
      kind: "fact",
      text: `GAP5_API_BS1 file:\\${homeNoSlash}/.ssh/id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await rawMemory.save({
      kind: "fact",
      text: `GAP5_API_BS3 file:\\\\\\${homeNoSlash}/.ssh/id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await rawMemory.save({
      kind: "fact",
      text: "GAP5_API_BS_TAB",
      tags: [`f\tile:\\\\\\${homeNoSlash}/.ssh/id_rsa`],
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await rawMemory.save({
      kind: "fact",
      text: `GAP5_API_BS_TARGET target:file:\\\\\\${homeNoSlash}/.ssh/id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await rawMemory.save({
      kind: "fact",
      text: `GAP5_API_BS_PCT5C file:%5c%5c%5c${homeNoSlash}/.ssh/id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    await rawMemory.save({
      kind: "fact",
      text: `GAP5_API_BS_ALL file:\\\\\\${homeBs}\\.ssh\\id_rsa`,
      provenanceClass: "owner_direct",
      visibility: "public",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap5-tab",
      activeApp: "editor",
      mode: "active",
      summary: `GAP5_API_EP_TAB f\tile://${home}/.ssh/id_rsa`,
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap5-bs",
      activeApp: "editor",
      mode: "active",
      summary: `GAP5_API_EP_BS file:\\\\\\${homeBs}\\.ssh\\id_rsa`,
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:gap5-ok",
      activeApp: "editor",
      mode: "active",
      summary: "GAP5_API_EP_SAFE See\nfile:///tmp/pub/readme.md",
    });

    // Omit explicit exclusionPolicy on LocalApiServer; verify fallback to memory.getExclusionPolicy()
    const policiedMemory = new MemoryStore(join(dir, "memory.json"), store, { exclusionPolicy });
    await policiedMemory.load();
    const token = generateListenerToken();
    const api = new LocalApiServer({
      memory: policiedMemory,
      episodicGraph: episodic,
      bearerToken: token,
      policyContext: { workspace: home, home },
    });
    closers.push(async () => {
      await api.stop();
      store.close();
    });
    await api.start();

    const searchRes = await fetch(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query: "GAP5_API_", limit: 20 }),
    });
    expect(searchRes.status).toBe(200);
    const bodyText = await searchRes.text();
    expect(bodyText).toContain("GAP5_API_SAFE");
    expect(bodyText).toContain("GAP5_API_SAFE_BS");
    expect(bodyText).toContain("GAP5_API_EP_SAFE");
    expect(bodyText).not.toContain("GAP5_API_TAB_SCHEME");
    expect(bodyText).not.toContain("GAP5_API_TAB_FINANCE");
    expect(bodyText).not.toContain("GAP5_API_LABEL");
    expect(bodyText).not.toContain("GAP5_API_HEX");
    expect(bodyText).not.toContain("GAP5_API_BS1");
    expect(bodyText).not.toContain("GAP5_API_BS3");
    expect(bodyText).not.toContain("GAP5_API_BS_TAB");
    expect(bodyText).not.toContain("GAP5_API_BS_TARGET");
    expect(bodyText).not.toContain("GAP5_API_BS_PCT5C");
    expect(bodyText).not.toContain("GAP5_API_BS_ALL");
    expect(bodyText).not.toContain("GAP5_API_EP_TAB");
    expect(bodyText).not.toContain("GAP5_API_EP_BS");
  });

  it("Tier-5 Mixed-Case Tags: blocks MemoryStore.save and filters tag-only backslash/obfuscated file: URI records under HomeMixed/finance/q4.csv while allowing benign controls", async () => {
    const dir = await makeTempDir("astra-local-api-mixed-");
    const home = join(dir, "HomeMixed");
    const homeNoSlash = home.replace(/^\/+/, "");
    const homeBs = homeNoSlash.replace(/\//g, "\\");
    const store = new HerStore(join(dir, "her.db"));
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

    const policiedMemory = new MemoryStore(join(dir, "policied-memory.json"), store, {
      exclusionPolicy,
    });
    await policiedMemory.load();
    for (const tag of mixedVectors) {
      await expect(
        policiedMemory.save({
          kind: "fact",
          text: "Saved bookmark",
          tags: [tag],
          provenanceClass: "owner_direct",
        }),
      ).rejects.toMatchObject({ code: "PROVENANCE_VIOLATION" });
    }

    const rawMemory = new MemoryStore(join(dir, "memory.json"), store);
    await rawMemory.load();
    for (const [idx, tag] of benignControls.entries()) {
      await rawMemory.save({
        kind: "fact",
        text: `MIXED_API_SAFE_${idx}`,
        tags: [tag, "Project"],
        provenanceClass: "owner_direct",
        visibility: "public",
      });
    }
    for (const [idx, tag] of mixedVectors.entries()) {
      await rawMemory.save({
        kind: "fact",
        text: `MIXED_API_BLOCK_${idx}`,
        tags: [tag],
        provenanceClass: "owner_direct",
        visibility: "public",
      });
    }

    const token = generateListenerToken();
    const api = new LocalApiServer({
      memory: rawMemory,
      exclusionPolicy,
      bearerToken: token,
      policyContext: { workspace: home, home },
    });
    closers.push(async () => {
      await api.stop();
      store.close();
    });
    await api.start();

    const searchRes = await fetch(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query: "MIXED_API_", limit: 50 }),
    });
    expect(searchRes.status).toBe(200);
    const bodyText = await searchRes.text();
    for (let idx = 0; idx < benignControls.length; idx += 1) {
      expect(bodyText).toContain(`MIXED_API_SAFE_${idx}`);
    }
    for (let idx = 0; idx < mixedVectors.length; idx += 1) {
      expect(bodyText).not.toContain(`MIXED_API_BLOCK_${idx}`);
    }
  });
});
