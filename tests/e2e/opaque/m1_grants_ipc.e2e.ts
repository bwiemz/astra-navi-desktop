import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rmdir, stat, symlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { CapabilityGrantStore } from "../../../src/core/capabilityGrants.ts";
import { MemoryStore } from "../../../src/core/memory.ts";
import { createMcpServer, McpServer } from "../../../src/core/mcpServer.ts";
import { TOOLS, toolVerdict, type PolicyContext } from "../../../src/core/permissions.ts";
import {
  DaemonIpcServer,
  normalizeIpcSocketPath,
  resolveDaemonSocketPath,
} from "../../../src/daemon/ipcServer.ts";
import { assertFileMode } from "../helpers/assertions.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { startIsolatedDaemon } from "./helpers/daemonDriver.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";
import { createMcpHttpDriver, createMcpStdioDriver } from "./helpers/networkDrivers.ts";

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

describe("E2E-M1 F04: Capability Grants & IPC Identity/Socket Security", () => {
  it("[Tier 1][F04] issues scoped CapabilityGrant via daemon safety.grant, permits matching path, and denies outside path", async () => {
    const env = await makeIsolatedEnv("f04-t1-scoped-grant");
    const daemon = await startIsolatedDaemon(env, { mode: "in-process" });

    const grantRes = await daemon.rpc<{
      ok: boolean;
      grant: {
        grantId: string;
        taskId: string;
        tools: string[];
        pathGlobs?: string[];
        maxInvocations: number;
        remainingInvocations: number;
      };
    }>("safety.grant", {
      taskId: "task-f04-scoped",
      tools: [TOOLS.writeFile],
      pathGlobs: [`${env.workspaceDir}/allowed/**`],
      ttlMs: 60_000,
      maxInvocations: 2,
      reason: "Scoped write grant",
    });

    expect(grantRes.ok).toBe(true);
    expect(grantRes.grant.grantId).toMatch(/^grant-/);
    expect(grantRes.grant.tools).toEqual([TOOLS.writeFile]);
    expect(grantRes.grant.maxInvocations).toBe(2);
    expect(grantRes.grant.remainingInvocations).toBe(2);

    const store = new CapabilityGrantStore({ home: env.homeDir });
    const issued = store.issue({
      taskId: "task-f04-scoped",
      tools: [TOOLS.writeFile],
      pathGlobs: [`${env.homeDir}/Downloads/**`],
      ttlMs: 60_000,
      maxInvocations: 2,
      home: env.homeDir,
      workspace: env.workspaceDir,
    });

    const ctx: PolicyContext = {
      workspace: env.workspaceDir,
      home: env.homeDir,
      privateDirs: [env.dataDir],
      capabilityGrants: store,
      taskId: "task-f04-scoped",
    };

    const allowedVerdict = await toolVerdict(
      TOOLS.writeFile,
      { path: join(env.homeDir, "Downloads", "out.txt"), content: "ok" },
      ctx,
    );
    expect(allowedVerdict.decision).toBe("allow");
    if (allowedVerdict.decision === "allow") {
      expect(allowedVerdict.matchedGrantId).toBe(issued.grantId);
    }

    const outsideVerdict = await toolVerdict(
      TOOLS.writeFile,
      { path: join(env.homeDir, "Documents", "out.txt"), content: "no" },
      ctx,
    );
    expect(outsideVerdict.decision).toBe("ask");

    await daemon.stop();
  });

  it("[Tier 1][F04] enforces grant TTL expiration and maxInvocations exhaustion", async () => {
    const env = await makeIsolatedEnv("f04-t1-ttl-and-quota");
    let nowMs = 1_700_000_000_000;
    const store = new CapabilityGrantStore({
      home: env.homeDir,
      now: () => nowMs,
    });

    const gQuota = store.issue({
      taskId: "task-quota",
      tools: [TOOLS.readFile],
      pathGlobs: [`${env.workspaceDir}/**`],
      ttlMs: 60_000,
      maxInvocations: 2,
      home: env.homeDir,
      workspace: env.workspaceDir,
    });

    expect(store.consume(gQuota.grantId)).toBe(true);
    expect(store.consume(gQuota.grantId)).toBe(true);
    expect(store.consume(gQuota.grantId)).toBe(false);
    expect(
      store.match({
        taskId: "task-quota",
        toolName: TOOLS.readFile,
        paths: [join(env.workspaceDir, "a.txt")],
        requiresPathMatch: true,
        home: env.homeDir,
        workspace: env.workspaceDir,
      }),
    ).toBeNull();

    const gTtl = store.issue({
      taskId: "task-ttl",
      tools: [TOOLS.readFile],
      pathGlobs: [`${env.workspaceDir}/**`],
      ttlMs: 1_000,
      maxInvocations: 5,
      home: env.homeDir,
      workspace: env.workspaceDir,
    });
    expect(
      store.match({
        taskId: "task-ttl",
        toolName: TOOLS.readFile,
        paths: [join(env.workspaceDir, "a.txt")],
        requiresPathMatch: true,
        home: env.homeDir,
        workspace: env.workspaceDir,
      }),
    ).not.toBeNull();

    nowMs += 1_001;
    expect(store.consume(gTtl.grantId)).toBe(false);
    expect(
      store.match({
        taskId: "task-ttl",
        toolName: TOOLS.readFile,
        paths: [join(env.workspaceDir, "a.txt")],
        requiresPathMatch: true,
        home: env.homeDir,
        workspace: env.workspaceDir,
      }),
    ).toBeNull();
  });

  it("[Tier 1][F04] invalidates grants immediately via safety.revoke by grantId and taskId", async () => {
    const env = await makeIsolatedEnv("f04-t1-revoke");
    const daemon = await startIsolatedDaemon(env, { mode: "in-process" });

    const g1 = await daemon.rpc<{ ok: boolean; grant: { grantId: string } }>("safety.grant", {
      taskId: "task-r1",
      tools: [TOOLS.readFile],
      pathGlobs: [`${env.workspaceDir}/**`],
      ttlMs: 60_000,
      maxInvocations: 5,
    });
    await daemon.rpc("safety.grant", {
      taskId: "task-r2",
      tools: [TOOLS.readFile],
      pathGlobs: [`${env.workspaceDir}/**`],
      ttlMs: 60_000,
      maxInvocations: 5,
    });
    await daemon.rpc("safety.grant", {
      taskId: "task-r2",
      tools: [TOOLS.writeFile],
      pathGlobs: [`${env.workspaceDir}/**`],
      ttlMs: 60_000,
      maxInvocations: 5,
    });

    const rev1 = await daemon.rpc<{ ok: boolean; revoked: boolean }>("safety.revoke", {
      grantId: g1.grant.grantId,
    });
    expect(rev1).toEqual({ ok: true, revoked: true });
    const rev1Again = await daemon.rpc<{ ok: boolean; revoked: boolean }>("safety.revoke", {
      grantId: g1.grant.grantId,
    });
    expect(rev1Again).toEqual({ ok: true, revoked: false });

    const revTask = await daemon.rpc<{ ok: boolean; revokedCount: number }>("safety.revoke", {
      taskId: "task-r2",
    });
    expect(revTask).toEqual({ ok: true, revokedCount: 2 });

    await daemon.stop();
  });

  it("[Tier 1][F04] enforces 0o600 daemon.token and rejects invalid or missing IPC tokens", async () => {
    const env = await makeIsolatedEnv("f04-t1-ipc-token");
    const daemon = await startIsolatedDaemon(env, { mode: "subprocess" });

    await assertFileMode(daemon.tokenPath, 0o600);
    // On Windows the daemon listens on a named pipe (daemon.address): no socket file, no mode.
    if (daemon.address.isFile) await assertFileMode(daemon.socketPath, 0o600);

    const health = await daemon.rpc<{ ok: boolean }>("health");
    expect(health.ok).toBe(true);

    let badTokenErr: unknown;
    try {
      await daemon.rpc("health", {}, "not-the-real-token");
    } catch (err) {
      badTokenErr = err;
    }
    expect(badTokenErr).toBeInstanceOf(Error);
    expect((badTokenErr as Error & { code?: unknown }).code).toBe(-32001);

    const rawUnauthResp = await daemon.rawSocketExchange(
      `${JSON.stringify({ id: 99, method: "health", params: {} })}\n`,
    );
    const parsedRaw = JSON.parse(rawUnauthResp.trim()) as { error?: { code?: number } };
    expect(parsedRaw.error?.code).toBe(-32001);

    await daemon.stop();
  });

  it("[Tier 1][F04] creates /tmp/astranavi-ipc-<uid> with 0o700 permissions owned by current UID for long socket paths", async () => {
    const env = await makeIsolatedEnv("f04-t1-ipc-dir-perms");
    if (process.platform === "win32") {
      return;
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const longInput = join(env.tmpDir, "a".repeat(120), "daemon.sock");
    const normalized = normalizeIpcSocketPath(longInput, "linux");
    expect(normalized).toMatch(new RegExp(`^/tmp/astranavi-ipc-${uid}/s-[a-f0-9]{16}\\.sock$`));
    const ipcDir = dirname(normalized);
    const ipcDirExistedBefore = existsSync(ipcDir);

    const tokenFile = join(env.dataDir, "long-sock.token");
    const srv = new DaemonIpcServer({
      socketPath: longInput,
      tokenFile,
      handlers: {
        ping: () => ({ pong: true }),
      },
    });
    env.onDispose(async () => {
      await srv.stop().catch(() => undefined);
      if (!ipcDirExistedBefore) {
        await rmdir(ipcDir).catch(() => undefined);
      }
    });
    await srv.start();

    const dirStat = await stat(dirname(srv.socketPath));
    expect(dirStat.uid).toBe(uid);
    expect(dirStat.mode & 0o777).toBe(0o700);
    await assertFileMode(srv.socketPath, 0o600);

    const pong = await new Promise<{ result?: { pong?: boolean } }>((resolve, reject) => {
      const client = createConnection(srv.socketPath);
      client.once("error", reject);
      client.once("connect", () => {
        client.write(`${JSON.stringify({ id: 1, token: srv.getToken(), method: "ping", params: {} })}\n`);
      });
      client.once("data", (buf) => {
        client.destroy();
        resolve(JSON.parse(buf.toString("utf8").trim()) as { result?: { pong?: boolean } });
      });
    });
    expect(pong.result?.pong).toBe(true);

    await srv.stop();
  });

  it("[Tier 2][F04] rejects wildcard tools:[\"*\"] in CapabilityGrantStore.issue and daemon safety.grant RPC", async () => {
    const env = await makeIsolatedEnv("f04-t2-reject-wildcard-tools");
    const store = new CapabilityGrantStore({ home: env.homeDir });

    expect(() =>
      store.issue({
        taskId: "task-wild",
        tools: ["*"],
        pathGlobs: [`${env.workspaceDir}/**`],
        home: env.homeDir,
        workspace: env.workspaceDir,
      }),
    ).toThrow();

    expect(() =>
      store.issue({
        taskId: "task-wild-mix",
        tools: [TOOLS.readFile, "*"],
        pathGlobs: [`${env.workspaceDir}/**`],
        home: env.homeDir,
        workspace: env.workspaceDir,
      }),
    ).toThrow();

    const daemon = await startIsolatedDaemon(env, { mode: "in-process" });
    await expect(
      daemon.rpc("safety.grant", {
        taskId: "task-wild-rpc",
        tools: ["*"],
        pathGlobs: [`${env.workspaceDir}/**`],
      }),
    ).rejects.toThrow();

    await daemon.stop();
  });

  it("[Tier 2][F04] enforces upper bounds on grant TTL and maxInvocations and rejects non-positive values", async () => {
    const env = await makeIsolatedEnv("f04-t2-ttl-invocation-bounds");
    const store = new CapabilityGrantStore({ home: env.homeDir });
    const daemon = await startIsolatedDaemon(env, { mode: "in-process" });

    const oneYearMs = 365 * 24 * 60 * 60 * 1000;
    const hugeInvocations = 1_000_000;

    expect(() =>
      store.issue({
        taskId: "task-huge-ttl",
        tools: [TOOLS.readFile],
        pathGlobs: [`${env.workspaceDir}/**`],
        ttlMs: oneYearMs,
        home: env.homeDir,
        workspace: env.workspaceDir,
      }),
    ).toThrow();

    expect(() =>
      store.issue({
        taskId: "task-huge-exp",
        tools: [TOOLS.readFile],
        pathGlobs: [`${env.workspaceDir}/**`],
        expiresAt: Date.now() + oneYearMs,
        home: env.homeDir,
        workspace: env.workspaceDir,
      }),
    ).toThrow();

    expect(() =>
      store.issue({
        taskId: "task-huge-inv",
        tools: [TOOLS.readFile],
        pathGlobs: [`${env.workspaceDir}/**`],
        maxInvocations: hugeInvocations,
        home: env.homeDir,
        workspace: env.workspaceDir,
      }),
    ).toThrow();

    expect(() =>
      store.issue({
        taskId: "task-zero-ttl",
        tools: [TOOLS.readFile],
        pathGlobs: [`${env.workspaceDir}/**`],
        ttlMs: 0,
        home: env.homeDir,
        workspace: env.workspaceDir,
      }),
    ).toThrow();

    expect(() =>
      store.issue({
        taskId: "task-zero-inv",
        tools: [TOOLS.readFile],
        pathGlobs: [`${env.workspaceDir}/**`],
        maxInvocations: 0,
        home: env.homeDir,
        workspace: env.workspaceDir,
      }),
    ).toThrow();

    await expect(
      daemon.rpc("safety.grant", {
        taskId: "task-rpc-huge-ttl",
        tools: [TOOLS.readFile],
        pathGlobs: [`${env.workspaceDir}/**`],
        ttlMs: oneYearMs,
        maxInvocations: 5,
      }),
    ).rejects.toThrow();

    await expect(
      daemon.rpc("safety.grant", {
        taskId: "task-rpc-huge-inv",
        tools: [TOOLS.readFile],
        pathGlobs: [`${env.workspaceDir}/**`],
        ttlMs: 60_000,
        maxInvocations: hugeInvocations,
      }),
    ).rejects.toThrow();

    await daemon.stop();
  });

  it("[Tier 2][F04] requires non-empty pathGlobs when issuing grants for path-taking tools", async () => {
    const env = await makeIsolatedEnv("f04-t2-require-pathglobs");
    const store = new CapabilityGrantStore({ home: env.homeDir });
    const daemon = await startIsolatedDaemon(env, { mode: "in-process" });

    const pathBearingTools = [TOOLS.readFile, TOOLS.writeFile, TOOLS.findFiles, TOOLS.runCommand];
    for (const toolName of pathBearingTools) {
      expect(() =>
        store.issue({
          taskId: `task-no-glob-${toolName}`,
          tools: [toolName],
          ttlMs: 60_000,
          maxInvocations: 2,
          home: env.homeDir,
          workspace: env.workspaceDir,
        }),
      ).toThrow();

      expect(() =>
        store.issue({
          taskId: `task-empty-glob-${toolName}`,
          tools: [toolName],
          pathGlobs: [],
          ttlMs: 60_000,
          maxInvocations: 2,
          home: env.homeDir,
          workspace: env.workspaceDir,
        }),
      ).toThrow();

      await expect(
        daemon.rpc("safety.grant", {
          taskId: `task-rpc-no-glob-${toolName}`,
          tools: [toolName],
          ttlMs: 60_000,
          maxInvocations: 2,
        }),
      ).rejects.toThrow();
    }

    await daemon.stop();
  });

  it("[Tier 2][F04] rejects client-chosen taskId at MCP initialize and binds grants to authenticated client identity", async () => {
    const env = await makeIsolatedEnv("f04-t2-mcp-init-taskid-spoof");
    const memory = new MemoryStore(join(env.dataDir, "memory.json"));
    await memory.load();
    await memory.save({
      kind: "fact",
      text: "Project codename is Helios",
      tags: ["work"],
    });

    const grants = new CapabilityGrantStore({ home: env.homeDir });
    grants.issue({
      taskId: "victim-task",
      tools: ["memory_search"],
      mcpTools: ["memory_search"],
      ttlMs: 60_000,
      maxInvocations: 10,
      home: env.homeDir,
      workspace: env.workspaceDir,
    });

    const mcp = await createMcpServer({
      transport: "http",
      host: "127.0.0.1",
      port: 0,
      bearerToken: "mcp-auth-token",
      memory,
      grants,
      policyContext: { workspace: env.workspaceDir, home: env.homeDir },
    });
    env.onDispose(() => mcp.stop());

    const driver = createMcpHttpDriver(mcp.baseUrl, { bearerToken: "mcp-auth-token" });
    env.onDispose(() => driver.close());

    // Client attempts to spoof victim-task at MCP initialize
    const initRes = await driver.initialize({
      taskId: "victim-task",
      _meta: { taskId: "victim-task" },
    });

    if (initRes.body["error"] === undefined) {
      // If initialize did not outright reject, the session must NOT inherit client-chosen victim-task
      const callRes = await driver.rpc("tools/call", {
        name: "memory_search",
        arguments: { query: "Helios" },
      });
      const rpcErr = callRes.body["error"] as { code?: number; message?: string } | undefined;
      const rpcResult = callRes.body["result"] as { isError?: boolean } | undefined;
      expect(Boolean(rpcErr) || rpcResult?.isError === true).toBe(true);
    } else {
      expect(initRes.body["error"]).toBeDefined();
    }

    // Spoofing taskId directly inside tools/call params (_meta.taskId / taskId / arguments.taskId) must also be rejected/ignored
    const cleanHttpDriver = createMcpHttpDriver(mcp.baseUrl, { bearerToken: "mcp-auth-token" });
    env.onDispose(() => cleanHttpDriver.close());
    const cleanInit = await cleanHttpDriver.initialize({});
    expect(cleanInit.body["error"]).toBeUndefined();
    const httpSpoofCall = await cleanHttpDriver.rpc("tools/call", {
      name: "memory_search",
      taskId: "victim-task",
      _meta: { taskId: "victim-task" },
      arguments: { query: "Helios", taskId: "victim-task" },
    });
    const httpSpoofErr = httpSpoofCall.body["error"] as { code?: number } | undefined;
    const httpSpoofResult = httpSpoofCall.body["result"] as { isError?: boolean } | undefined;
    expect(Boolean(httpSpoofErr) || httpSpoofResult?.isError === true).toBe(true);

    // Stdio transport must equally prevent client-chosen taskId hijacking at initialize and tools/call
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const stdioServer = new McpServer({
      transport: "stdio",
      stdin: clientToServer,
      stdout: serverToClient,
      memory,
      grants,
      policyContext: { workspace: env.workspaceDir, home: env.homeDir },
    });
    const servePromise = stdioServer.start();
    env.onDispose(async () => {
      clientToServer.end();
      await stdioServer.stop();
      await servePromise.catch(() => undefined);
    });

    const stdioDriver = createMcpStdioDriver(clientToServer, serverToClient);
    env.onDispose(() => stdioDriver.close());

    const stdioInit = await stdioDriver.rpc("initialize", {
      protocolVersion: "2026-07-28",
      capabilities: {},
      clientInfo: { name: "attacker", version: "1.0.0" },
      taskId: "victim-task",
      _meta: { taskId: "victim-task" },
    });
    if (stdioInit["error"] === undefined) {
      const stdioCall = await stdioDriver.rpc("tools/call", {
        name: "memory_search",
        arguments: { query: "Helios" },
      });
      const stdioErr = stdioCall["error"] as { code?: number } | undefined;
      const stdioResult = stdioCall["result"] as { isError?: boolean } | undefined;
      expect(Boolean(stdioErr) || stdioResult?.isError === true).toBe(true);
    } else {
      await stdioDriver.rpc("initialize", {
        protocolVersion: "2026-07-28",
        capabilities: {},
        clientInfo: { name: "attacker", version: "1.0.0" },
      });
    }

    const stdioSpoofCall = await stdioDriver.rpc("tools/call", {
      name: "memory_search",
      taskId: "victim-task",
      _meta: { taskId: "victim-task" },
      arguments: { query: "Helios", taskId: "victim-task" },
    });
    const stdioSpoofErr = stdioSpoofCall["error"] as { code?: number } | undefined;
    const stdioSpoofResult = stdioSpoofCall["result"] as { isError?: boolean } | undefined;
    expect(Boolean(stdioSpoofErr) || stdioSpoofResult?.isError === true).toBe(true);
  });

  it("[Tier 2][F04] rejects symlink or 0o777 IPC socket directories and enforces Windows pipe SID/owner contract", async () => {
    const env = await makeIsolatedEnv("f04-t2-ipc-dir-hijack-and-win-pipe");

    if (process.platform !== "win32") {
      // 1. Symlinked IPC parent directory must be refused (never followed)
      const realTarget = join(env.tmpDir, "real-ipc-target");
      const symDir = join(env.tmpDir, "sym-ipc");
      await mkdir(realTarget, { recursive: true, mode: 0o700 });
      await symlink(realTarget, symDir);

      const symSocket = join(symDir, "d.sock");
      expect(normalizeIpcSocketPath(symSocket, "linux")).toBe(symSocket);
      const symServer = new DaemonIpcServer({
        socketPath: symSocket,
        tokenFile: join(env.dataDir, "sym.token"),
        handlers: {},
      });
      env.onDispose(() => symServer.stop());
      await expect(symServer.start()).rejects.toThrow();

      // 2. World-writable / permissive (0o777) pre-created IPC directory must be refused
      const permissiveDir = join(env.tmpDir, "perm-ipc");
      await mkdir(permissiveDir, { recursive: true });
      await chmod(permissiveDir, 0o777);

      // A name past 100 bytes is moved to a folder of her own, which would hide the refusal.
      const permSocket = join(permissiveDir, "d.sock");
      expect(normalizeIpcSocketPath(permSocket, "linux")).toBe(permSocket);
      const permServer = new DaemonIpcServer({
        socketPath: permSocket,
        tokenFile: join(env.dataDir, "perm.token"),
        handlers: {},
      });
      env.onDispose(() => permServer.stop());
      await expect(permServer.start()).rejects.toThrow();
    }

    // 3. Verify Windows pipe SID scoping & server owner verification contract
    const ipcSource = await readFile(join(REPO_ROOT, "src", "daemon", "ipcServer.ts"), "utf8");
    // On Windows, default pipe path must be scoped by user SID rather than bare \\.\pipe\astranavi-daemon
    expect(ipcSource).toMatch(/astranavi-daemon-.*sid|userSid|S-1-5-/i);
    // And Windows IPC client/server must verify pipe server owner / ACL SID
    expect(ipcSource).toMatch(/GetNamedPipeServerProcessId|pipe.*owner|verify.*owner|\bsid\b/i);

    if (process.platform === "win32") {
      const winPipe = resolveDaemonSocketPath();
      expect(winPipe).not.toBe("\\\\.\\pipe\\astranavi-daemon");
      expect(winPipe).toMatch(/^\\\\\.\\pipe\\astranavi-daemon-/i);
    }
  });
});
