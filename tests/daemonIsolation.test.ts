import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  actionsFile,
  agendaFile,
  archiveFile,
  configFile,
  dataDir,
  deckLogFile,
  distilledSftFile,
  fleetDir,
  historyFile,
  journalFile,
  memoryFile,
  missionsFile,
  modelsDir,
  ordersFile,
  playLogFile,
  remindersFile,
  routinesFile,
  searchCountFile,
  stationDir,
  storeFile,
  tracesFile,
  trainingPairsFile,
} from "../src/core/paths.ts";
import {
  DaemonIpcClient,
  DaemonIpcServer,
  formatWindowsDaemonPipePath,
  normalizeIpcSocketPath,
  resolveDaemonSocketPath,
  resolveDaemonTokenFile,
  verifyWindowsPipeServerOwner,
} from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];
let prevDataDir: string | undefined;
let prevLegacyDataDir: string | undefined;
let prevXdgRuntimeDir: string | undefined;
let prevDaemonSocket: string | undefined;
let prevXdgDataHome: string | undefined;

async function makeTempDir(prefix = "astra-daemon-iso-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
  prevLegacyDataDir = process.env["AI_CHAN_DATA_DIR"];
  prevXdgRuntimeDir = process.env["XDG_RUNTIME_DIR"];
  prevDaemonSocket = process.env["ASTRA_NAVI_DAEMON_SOCKET"];
  prevXdgDataHome = process.env["XDG_DATA_HOME"];
});

afterEach(async () => {
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;

  if (prevLegacyDataDir === undefined) delete process.env["AI_CHAN_DATA_DIR"];
  else process.env["AI_CHAN_DATA_DIR"] = prevLegacyDataDir;

  if (prevXdgRuntimeDir === undefined) delete process.env["XDG_RUNTIME_DIR"];
  else process.env["XDG_RUNTIME_DIR"] = prevXdgRuntimeDir;

  if (prevDaemonSocket === undefined) delete process.env["ASTRA_NAVI_DAEMON_SOCKET"];
  else process.env["ASTRA_NAVI_DAEMON_SOCKET"] = prevDaemonSocket;

  if (prevXdgDataHome === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = prevXdgDataHome;

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("AstraDaemon dataDirOverride & Vitest global isolation (M1.1)", () => {
  it("isolates global Vitest dataDir() away from ~/.local/share/astra-navi and disables remote HF models", () => {
    const activeDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
    expect(typeof activeDataDir).toBe("string");
    expect(activeDataDir && activeDataDir.length > 0).toBe(true);
    expect(existsSync(activeDataDir as string)).toBe(true);
    expect(dataDir()).toBe(activeDataDir);
    expect(dataDir()).not.toBe(join(homedir(), ".local", "share", "astra-navi"));
    expect(hfEnv.allowRemoteModels).toBe(false);
  });

  it("isolates POSIX IPC socket paths to customDataDir instead of XDG_RUNTIME_DIR or ~/.astranavi", async () => {
    if (process.platform === "win32") return;
    delete process.env["ASTRA_NAVI_DAEMON_SOCKET"];
    process.env["XDG_RUNTIME_DIR"] = "/run/user/99999";

    const shortCustom = "/tmp/an-short-ipc";
    expect(resolveDaemonSocketPath(shortCustom)).toBe(join(shortCustom, "daemon.sock"));

    const longCustom = join("/tmp", "a".repeat(120), "data");
    const normalizedLong = resolveDaemonSocketPath(longCustom);
    expect(normalizedLong).toBe(normalizeIpcSocketPath(join(longCustom, "daemon.sock")));
    expect(normalizedLong).toMatch(/^\/tmp\/astranavi-ipc-\d+\/s-[a-f0-9]{16}\.sock$/);
    expect(normalizedLong).not.toContain("/run/user/99999");
    expect(normalizedLong).not.toContain(join(homedir(), ".astranavi"));

    process.env["ASTRA_NAVI_DATA_DIR"] = shortCustom;
    expect(resolveDaemonSocketPath()).toBe(join(shortCustom, "daemon.sock"));
  });

  // Her daemon names its folder even when that is the usual one. A client that was given none (every
  // astra command) looked in XDG_RUNTIME_DIR instead, and found her daemon "not running".
  it("lets a client given no folder look where the daemon on the usual folder listens", async () => {
    const root = await makeTempDir("an-usual-");
    delete process.env["ASTRA_NAVI_DAEMON_SOCKET"];
    delete process.env["ASTRA_NAVI_DATA_DIR"];
    delete process.env["AI_CHAN_DATA_DIR"];
    process.env["XDG_DATA_HOME"] = join(root, "data");
    process.env["XDG_RUNTIME_DIR"] = join(root, "runtime");
    const listensAt = resolveDaemonSocketPath(dataDir());
    expect(new DaemonIpcClient().getSocketPath()).toBe(listensAt);
    expect(new DaemonIpcServer({ handlers: {} }).socketPath).toBe(listensAt);
    const other = join(root, "other");
    expect(new DaemonIpcClient({ dataDir: other }).getSocketPath()).toBe(
      resolveDaemonSocketPath(other),
    );
  });

  it("isolates ALL AstraDaemon stores, subsystems, and IPC files inside dataDirOverride without touching sentinel ASTRA_NAVI_DATA_DIR", async () => {
    const sentinelGlobalDir = await makeTempDir("astra-sentinel-global-");
    const sentinelRuntimeDir = await makeTempDir("astra-sentinel-xdg-");
    const overrideDir = await makeTempDir("astra-override-data-");
    const wsDir = await makeTempDir("astra-override-ws-");

    // Point global env vars to an untouched sentinel directory and XDG_RUNTIME_DIR.
    // Do NOT override ASTRA_NAVI_DATA_DIR, socketPath, or tokenFile for AstraDaemon.
    process.env["ASTRA_NAVI_DATA_DIR"] = sentinelGlobalDir;
    process.env["AI_CHAN_DATA_DIR"] = sentinelGlobalDir;
    process.env["XDG_RUNTIME_DIR"] = sentinelRuntimeDir;
    delete process.env["ASTRA_NAVI_DAEMON_SOCKET"];

    const daemon = new AstraDaemon({
      dataDirOverride: overrideDir,
      workspaceDirOverride: wsDir,
      skipBackgroundTimers: true,
    });

    expect(daemon.getDataDir()).toBe(overrideDir);
    expect(daemon.getWorkspaceDir()).toBe(wsDir);

    await daemon.start();
    const expectedSocket = resolveDaemonSocketPath(overrideDir);
    const expectedTokenFile = resolveDaemonTokenFile(overrideDir);
    const client = new DaemonIpcClient({
      socketPath: expectedSocket,
      tokenFile: expectedTokenFile,
    });

    try {
      const status = await client.call<{
        dataDir: string;
        workspaceDir: string;
        socketPath: string | null;
      }>("status");
      expect(status.dataDir).toBe(overrideDir);
      expect(status.workspaceDir).toBe(wsDir);
      expect(status.socketPath).toBe(expectedSocket);

      await daemon.getConfigStore().update({ keepTraces: true });
      await daemon.getMemoryStore()?.save({
        kind: "fact",
        text: "Isolated memory fact for M1.1 regression test",
        source: "explicit",
      });
      daemon.getActionLog()?.add({
        at: new Date().toISOString(),
        tool: "read_file",
        detail: "Isolated action log check",
        outcome: "done",
        asked: false,
        by: "her",
      });
      await daemon.getActionLog()?.flush();
      await daemon.getArchive()?.add({
        at: new Date().toISOString(),
        said: "hello isolated daemon",
        reply: "hello!",
        outside: false,
      });
      await daemon.getReminders()?.add("Isolated reminder", new Date(Date.now() + 3600_000));
      await daemon.getAgenda()?.add("Isolated event", new Date(), null, false);
      daemon.getSearchBudget()?.take();
      await daemon.getSearchBudget()?.flush();

      await daemon.getStandingOrders()?.add({
        id: "order-iso-1",
        title: "Isolated order",
        check: {
          kind: "command",
          where: "here",
          whereName: "this PC",
          target: "",
          command: "echo order-ok",
        },
        tellWhen: "changes",
        value: "",
        everyMinutes: 60,
        repeat: false,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        baseline: null,
        held: null,
        lastCheckedAt: null,
        paused: false,
      });

      await daemon.getMissionBoard()?.add({
        id: "mission-iso-1",
        title: "Isolated mission",
        goal: "Verify mission store path isolation",
        createdAt: new Date().toISOString(),
        state: "planned",
        steps: [
          {
            title: "Read workspace",
            where: "here",
            whereName: "this PC",
            command: "git status",
            state: "waiting",
            retries: 0,
            tried: 0,
            output: "",
            approved: null,
            finishedAt: null,
          },
        ],
        notBefore: new Date(Date.now() + 3600_000).toISOString(),
        yieldToGames: true,
        note: null,
        finishedAt: null,
      });

      daemon.getTraceFile().append({
        at: new Date().toISOString(),
        kind: "user",
        said: "trace isolation check",
        spoken: false,
        brain: "small",
        offered: [],
        calls: [],
        reply: "isolated reply",
        checks: [],
        withheld: false,
        ms: { whole: 10, firstWord: 5 },
        tokens: { read: 10, written: 5, held: 0 },
      });
      daemon.getTrainingSink().record({
        at: new Date().toISOString(),
        kind: "user",
        said: "training isolation check",
        spoken: false,
        brain: "small",
        offered: [],
        calls: [],
        reply: "training reply",
        checks: [],
        withheld: false,
        ms: { whole: 10, firstWord: 5 },
        tokens: { read: 10, written: 5, held: 0 },
      });

      const dryReply = await client.call<{ ok: boolean; dryRun?: boolean }>("chat.send", {
        taskId: "iso-dry",
        text: "ls",
        dryRun: true,
      });
      expect(dryReply.ok).toBe(true);
      expect(dryReply.dryRun).toBe(true);

      const safetyAudit = await client.call<{ ok: boolean; entries: unknown[] }>("safety.audit", {});
      expect(safetyAudit.ok).toBe(true);
      expect(safetyAudit.entries.length).toBeGreaterThanOrEqual(1);

      const workflows = await client.call<{ workflows: unknown[] }>("workflow.list", {});
      expect(Array.isArray(workflows.workflows)).toBe(true);

      const workspaces = await client.call<{ workspaces: unknown[] }>("workspace.list", {});
      expect(Array.isArray(workspaces.workspaces)).toBe(true);

      const exported = await client.call<{ memories: unknown[] }>("memory.export", {
        format: "jsonld",
      });
      expect(exported.memories.length).toBe(1);
      expect(JSON.stringify(exported)).toContain("Isolated memory fact for M1.1 regression test");

      // Verify path helpers resolve to overrideDir rather than sentinelGlobalDir.
      expect(memoryFile(overrideDir)).toBe(join(overrideDir, "memory.json"));
      expect(configFile(overrideDir)).toBe(join(overrideDir, "config.json"));
      expect(historyFile(overrideDir)).toBe(join(overrideDir, "conversation.json"));
      expect(journalFile(overrideDir)).toBe(join(overrideDir, "journal.json"));
      expect(archiveFile(overrideDir)).toBe(join(overrideDir, "conversations.jsonl"));
      expect(actionsFile(overrideDir)).toBe(join(overrideDir, "actions.jsonl"));
      expect(storeFile(overrideDir)).toBe(join(overrideDir, "her.db"));
      expect(tracesFile(overrideDir)).toBe(join(overrideDir, "traces.jsonl"));
      expect(trainingPairsFile(overrideDir)).toBe(join(overrideDir, "training-pairs.jsonl"));
      expect(distilledSftFile(overrideDir)).toBe(join(overrideDir, "training-sft.jsonl"));
      expect(routinesFile(overrideDir)).toBe(join(overrideDir, "routines.json"));
      expect(stationDir(overrideDir)).toBe(join(overrideDir, "station"));
      expect(fleetDir(overrideDir)).toBe(join(overrideDir, "fleet"));
      expect(searchCountFile(overrideDir)).toBe(join(overrideDir, "search-count.json"));
      expect(remindersFile(overrideDir)).toBe(join(overrideDir, "reminders.json"));
      expect(agendaFile(overrideDir)).toBe(join(overrideDir, "agenda.json"));
      expect(ordersFile(overrideDir)).toBe(join(overrideDir, "standing-orders.json"));
      expect(playLogFile(overrideDir)).toBe(join(overrideDir, "play-log.json"));
      expect(missionsFile(overrideDir)).toBe(join(overrideDir, "missions.json"));
      expect(modelsDir(overrideDir)).toBe(join(overrideDir, "models"));
      expect(deckLogFile(wsDir)).toBe(join(wsDir, "deck-log.md"));

      // Files of the moment have their own folders outside the data folder.
      expect(daemon.getScratchDir().startsWith(overrideDir)).toBe(false);
      expect(daemon.getWorkspacesRuntimeDir().startsWith(overrideDir)).toBe(false);
    } finally {
      await client.close();
      await daemon.stop();
    }

    // The sentinel global ASTRA_NAVI_DATA_DIR must remain completely untouched. The runtime
    // folder may have held this daemon's session token while it ran (in a folder named after
    // overrideDir, where that runtime folder is in memory); nothing of it is left once stopped.
    expect(await readdir(sentinelGlobalDir)).toEqual([]);
    expect(await readdir(sentinelRuntimeDir)).toEqual([]);

    // Expected files must reside inside overrideDir
    const overrideEntries = await readdir(overrideDir);
    // Her settings are sealed whole: config.enc, and no readable config.json.
    expect(overrideEntries).toContain("config.enc");
    expect(overrideEntries).not.toContain("config.json");
    expect(overrideEntries).toContain("her.db");
    expect(overrideEntries).toContain("memory.enc");
    expect(overrideEntries).not.toContain("memory.json");
    expect(overrideEntries).not.toContain(".memory.key");
    // Her lists are sealed like memory: the plaintext names must not appear.
    for (const name of ["reminders", "agenda", "missions"]) {
      expect(overrideEntries).toContain(`${name}.enc`);
      expect(overrideEntries).not.toContain(`${name}.json`);
    }
    // The search count is sealed too.
    expect(overrideEntries).toContain("search-count.enc");
    expect(overrideEntries).not.toContain("search-count.json");
    // Reply records are sealed like memory: the plaintext name must not appear.
    expect(overrideEntries).toContain("traces.enc");
    expect(overrideEntries).not.toContain("traces.jsonl");
    // The cost audit is kept sealed in her.db, with no plain copy beside it.
    expect(overrideEntries).not.toContain("cost-audit.jsonl");
    // The session token is never kept in the data folder, and is gone once she has stopped.
    expect(overrideEntries).not.toContain("daemon.token");
    expect(existsSync(expectedTokenFile)).toBe(false);
    expect(overrideEntries).not.toContain("scratch");
    expect(overrideEntries).not.toContain("workspaces");
  });

  it("F04: enforces POSIX lstat socket/dir mode & symlink checks before sending token, and scopes Windows named pipes by SID + owner check", async () => {
    if (process.platform !== "win32") {
      // 1. Reject symlinked socket directory on both server.start() and client.connect()
      const base = await makeTempDir("astra-ipc-sec-");
      const realDir = join(base, "real-dir");
      const symDir = join(base, "sym-dir");
      await mkdir(realDir, { mode: 0o700 });
      await symlink(realDir, symDir);
      const tokenFile = join(base, "daemon.token");
      await writeFile(tokenFile, "secret-token\n", { mode: 0o600 });

      const symSrv = new DaemonIpcServer({
        socketPath: join(symDir, "daemon.sock"),
        tokenFile,
        handlers: {},
      });
      await expect(symSrv.start()).rejects.toThrow(/symlink/i);

      const symClient = new DaemonIpcClient({
        socketPath: join(symDir, "daemon.sock"),
        tokenFile,
      });
      await expect(symClient.connect()).rejects.toThrow(/symlink/i);

      // 2. Reject world-writable /tmp/astranavi-ipc-* parent dir & non-0600 socket before token send
      const ipcTmpDir = join(base, "astranavi-ipc-999999");
      await mkdir(ipcTmpDir, { mode: 0o755 });
      await chmod(ipcTmpDir, 0o755);
      const badDirSrv = new DaemonIpcServer({
        socketPath: join(ipcTmpDir, "s-test.sock"),
        tokenFile,
        handlers: {},
      });
      await expect(badDirSrv.start()).rejects.toThrow(/0700|permissions/i);

      // Valid server socket whose permissions are weakened to 0644 must be refused by client BEFORE sending token
      const safeDir = join(base, "safe-ipc");
      await mkdir(safeDir, { mode: 0o700 });
      const sockPath = join(safeDir, "daemon.sock");
      let sawTokenOnWire = false;
      const validSrv = new DaemonIpcServer({
        socketPath: sockPath,
        tokenFile,
        handlers: {
          ping: () => {
            sawTokenOnWire = true;
            return { ok: true };
          },
        },
      });
      await validSrv.start();
      try {
        await chmod(sockPath, 0o644);
        const unsafeClient = new DaemonIpcClient({ socketPath: sockPath, tokenFile });
        await expect(unsafeClient.call("ping")).rejects.toThrow(/0600|permissions/i);
        expect(sawTokenOnWire).toBe(false);
      } finally {
        await validSrv.stop();
      }
    }

    // 3. Windows SID-scoped pipe naming & server owner SID verification
    expect(formatWindowsDaemonPipePath("S-1-5-21-1000-2000-3000-1001")).toBe(
      "\\\\.\\pipe\\astranavi-daemon-S-1-5-21-1000-2000-3000-1001",
    );
    delete process.env["ASTRA_NAVI_DAEMON_SOCKET"];
    delete process.env["ASTRA_NAVI_DATA_DIR"];
    delete process.env["AI_CHAN_DATA_DIR"];
    expect(
      resolveDaemonSocketPath(undefined, {
        platform: "win32",
        winUserSid: "S-1-5-21-111-222-333-1001",
      }),
    ).toBe("\\\\.\\pipe\\astranavi-daemon-S-1-5-21-111-222-333-1001");
    expect(
      resolveDaemonSocketPath("C:\\Users\\Alice\\AppData\\Local\\astra-navi", {
        platform: "win32",
        winUserSid: "S-1-5-21-111-222-333-1001",
      }),
    ).toMatch(/^\\\\\.\\pipe\\astranavi-daemon-[0-9a-f]{12}-S-1-5-21-111-222-333-1001$/);

    await expect(
      verifyWindowsPipeServerOwner(
        "\\\\.\\pipe\\astranavi-daemon-S-1-5-21-1001",
        "S-1-5-21-1001",
        { queryOwnerSid: async () => "S-1-5-21-9999" },
      ),
    ).rejects.toThrow(/owner SID/i);

    await expect(
      verifyWindowsPipeServerOwner(
        "\\\\.\\pipe\\astranavi-daemon-S-1-5-21-1001",
        "S-1-5-21-1001",
        { queryOwnerSid: async () => "S-1-5-21-1001" },
      ),
    ).resolves.toBeUndefined();
  });
});
