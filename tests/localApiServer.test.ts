import { request as httpRequest } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
});
