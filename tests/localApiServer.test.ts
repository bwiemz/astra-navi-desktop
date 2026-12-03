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
});
