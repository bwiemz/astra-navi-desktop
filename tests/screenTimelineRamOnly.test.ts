import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { ScreenTimelineConnector } from "../src/core/memoryConnectors/index.ts";
import { HerStore } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-st-ram-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function collectAllFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectAllFiles(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

async function assertZeroCanariesOnDisk(dataDir: string, canaries: readonly string[]): Promise<void> {
  const files = await collectAllFiles(dataDir);
  for (const file of files) {
    const bytes = await readFile(file);
    for (const canary of canaries) {
      expect(
        bytes.includes(Buffer.from(canary, "utf8")),
        `Unexpected canary "${canary}" persisted on disk in ${file}`,
      ).toBe(false);
    }
  }
}

describe("ScreenTimelineConnector Strictly RAM-Only (F18c)", () => {
  it("never persists activity or frames to SQLite, MemoryStore, or any file on disk, bounds RAM buffer, and clears on stop()", async () => {
    const root = await makeTempDir();
    const dataDir = join(root, "data");
    const store = new HerStore(join(dataDir, "her.db"));
    const memory = new MemoryStore(join(dataDir, "memory.json"), store);
    await memory.load();
    const policy = new ExclusionPolicy({ home: root, dataDir });

    const timeline = new ScreenTimelineConnector({
      dataDir,
      memoryStore: memory,
      store,
      exclusionPolicy: policy,
    });

    // Disabled by default
    await expect(timeline.start()).rejects.toThrow(/disabled/i);
    await expect(timeline.captureFrame()).rejects.toThrow(/disabled/i);
    await expect(
      timeline.recordActivity({
        app: "org.kde.kate",
        title: "ignored",
        timestamp: "2026-12-03T10:00:00Z",
      }),
    ).rejects.toThrow(/disabled/i);

    timeline.setOptInEnabled(true);
    await timeline.start();
    expect(timeline.isActive).toBe(true);

    const frameRes = await timeline.captureFrame();
    expect(frameRes).toEqual({ persisted: false, recorded: false });

    const appCanary = "ST_RAM_APP_CANARY_8812";
    const titleCanary = "ST_RAM_TITLE_CANARY_9931";
    const urlCanary = "https://ram-only.local/ST_RAM_URL_CANARY_4420";
    const pathCanary = "/work/ST_RAM_PATH_CANARY_5517/notes.md";
    const canaries = [appCanary, titleCanary, "ST_RAM_URL_CANARY_4420", "ST_RAM_PATH_CANARY_5517"];

    const res = await timeline.recordActivity({
      app: appCanary,
      title: titleCanary,
      url: urlCanary,
      path: pathCanary,
      timestamp: "2026-12-03T10:01:00Z",
    });
    expect(res).toEqual({ persisted: false, recorded: true });

    // Available in RAM while active
    expect(timeline.entries()).toHaveLength(1);
    expect(timeline.entries()[0]?.title).toBe(titleCanary);

    // Zero writes to MemoryStore or SQLite screen_timeline
    expect(memory.allHistory()).toEqual([]);
    expect(memory.search(titleCanary, 10)).toEqual([]);
    const hasTable = Boolean(
      store.one<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'screen_timeline'",
      ),
    );
    // Since layout 6 every her.db has the table an older version wrote to (so that rows it
    // left are sealed when they are brought forward); nothing may ever be put in it.
    const persistedRows = hasTable
      ? (store.one<{ n: number }>("SELECT COUNT(*) AS n FROM screen_timeline")?.n ?? -1)
      : 0;
    expect(persistedRows).toBe(0);

    // Zero canary bytes anywhere in dataDir (including WAL/SHM/her.db/memory.json)
    store.settle();
    await assertZeroCanariesOnDisk(dataDir, canaries);

    // Bounded RAM FIFO cap (<= 1000 entries)
    for (let i = 0; i < 1050; i += 1) {
      await timeline.recordActivity({
        app: "org.kde.kate",
        title: `WindowEntry_${i}`,
        timestamp: `2026-12-03T10:02:${String(i % 60).padStart(2, "0")}Z`,
      });
    }
    const capped = timeline.entries();
    expect(capped).toHaveLength(1000);
    expect(capped.some((e) => e.title === titleCanary)).toBe(false);
    expect(capped.at(-1)?.title).toBe("WindowEntry_1049");

    // stop() clears RAM entries immediately
    await timeline.stop();
    expect(timeline.isActive).toBe(false);
    expect(timeline.entries()).toEqual([]);

    store.close();
    await assertZeroCanariesOnDisk(dataDir, canaries);
  });

  it("keeps AstraDaemon screenTimeline RPC activity strictly in RAM and zero bytes on disk even with EncryptedStore active", async () => {
    const dataDir = await makeTempDir("astra-daemon-st-ram-");
    const socketPath = join(dataDir, "st.sock");
    const tokenFile = join(dataDir, "st.token");
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      socketPath,
      tokenFile,
      skipBackgroundTimers: true,
      encryptionPassphrase: "daemon-ram-test-pass",
    });
    await daemon.start();
    const client = new DaemonIpcClient({ socketPath, tokenFile });
    await client.connect();

    const daemonAppCanary = "DAEMON_ST_APP_7731";
    const daemonTitleCanary = "DAEMON_ST_TITLE_6642";
    const daemonUrlCanary = "https://daemon.local/DAEMON_ST_URL_5529";
    const canaries = [daemonAppCanary, daemonTitleCanary, "DAEMON_ST_URL_5529"];

    try {
      // Enable screen_timeline explicitly with scope confirmation
      const enabled = (await client.call("connectors.enable", {
        kind: "screen_timeline",
        scopePromptConfirmed: true,
      })) as { kind: string; enabled: boolean; scopeConfirmed: boolean };
      expect(enabled.enabled).toBe(true);
      expect(enabled.scopeConfirmed).toBe(true);

      const recRes = (await client.call("connectors.screenTimeline.record", {
        app: daemonAppCanary,
        title: daemonTitleCanary,
        url: daemonUrlCanary,
        timestamp: "2026-12-03T11:00:00Z",
      })) as { persisted: boolean; recorded?: boolean };
      expect(recRes.persisted).toBe(false);
      expect(recRes.recorded).toBe(true);

      const listed = (await client.call("connectors.screenTimeline.entries")) as {
        entries: Array<{ app: string; title: string }>;
      };
      expect(listed.entries).toHaveLength(1);
      expect(listed.entries[0]?.title).toBe(daemonTitleCanary);

      // Scan every file in dataDir while daemon is running
      await assertZeroCanariesOnDisk(dataDir, canaries);

      // Disable clears RAM entries
      await client.call("connectors.disable", { kind: "screen_timeline" });
      await expect(client.call("connectors.screenTimeline.entries")).rejects.toThrow(/disabled/i);
    } finally {
      await client.close().catch(() => undefined);
      await daemon.stop();
    }

    await assertZeroCanariesOnDisk(dataDir, canaries);
  });
});
