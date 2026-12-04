import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, mockWebContents } = vi.hoisted(() => {
  const invokeHandlers = new Map<string, IpcHandler>();
  const mockWebContents = { id: 93, send: vi.fn(), setWindowOpenHandler: vi.fn(), on: vi.fn() };
  return { invokeHandlers, mockWebContents };
});

vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = mockWebContents;
    isDestroyed(): boolean {
      return false;
    }
    removeMenu(): void {}
    once(): void {}
    on(): void {}
    show(): void {}
    focus(): void {}
    loadURL(): Promise<void> {
      return Promise.resolve();
    }
  }
  return {
    app: {
      isPackaged: false,
      getVersion: () => "1.0.0-test",
      getAppPath: () => process.cwd(),
      getPath: () => tmpdir(),
    },
    BrowserWindow: MockBrowserWindow,
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => {
        invokeHandlers.set(channel, handler);
      },
      on: vi.fn(),
    },
    shell: { showItemInFolder: vi.fn() },
  };
});

import { runCli } from "../src/cli/index.ts";
import type { DreamingReport, DreamingWindowState } from "../src/core/memoryDreamer.ts";
import { keyedDigest } from "../src/core/sealedColumns.ts";
import { packVector } from "../src/core/store.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";
import type { MemoryManagerSnapshot } from "../src/shared/settings.ts";

const tempDirs: string[] = [];
let prevDataDir: string | undefined;

beforeEach(() => {
  invokeHandlers.clear();
  prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
});

afterEach(async () => {
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

const OPEN_WINDOW: DreamingWindowState = {
  enabled: true,
  localOnly: true,
  inferenceLocalityLeavesMachine: false,
  userAway: true,
  gameActive: false,
  onAcPower: true,
  gpuTempC: 40,
  vramYielded: false,
  vramFreeBytes: 12_000_000_000,
  vramTotalBytes: 16_000_000_000,
  gpuBusyPercent: 5,
  idleMinutes: 30,
  conversationActive: false,
};

function nearVector(tilt: number): Float32Array {
  const v = new Float32Array(8);
  const norm = Math.hypot(1, tilt);
  v[0] = 1 / norm;
  v[1] = tilt / norm;
  return v;
}

interface Harness {
  daemon: AstraDaemon;
  dir: string;
  rpc: (name: string, params?: Record<string, unknown>) => Promise<unknown>;
  dream: () => Promise<DreamingReport>;
  /** Saves "allergic" and "not allergic" so close in meaning that dreaming flags them. */
  contradiction: () => Promise<{ allergicId: string; notAllergicId: string }>;
}

async function harness(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "astra-review-resolve-"));
  tempDirs.push(dir);
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    dreamingProbe: () => Promise.resolve({ ...OPEN_WINDOW }),
    fetchImpl: () => Promise.reject(new Error("no network in this test")),
  });
  await daemon.start();
  const rpc = async (name: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const handler = daemon.getRegisteredRpcHandler(name);
    if (!handler) throw new Error(`${name} is not registered`);
    return handler(params, { emitEvent: () => undefined });
  };
  await rpc("dreaming.setEnabled", { enabled: true });
  const storeVector = (id: string, vector: Float32Array): void => {
    const store = daemon.getStore();
    if (!store) throw new Error("expected the daemon's store");
    // Sealed and keyed as Recall writes them: her.db refuses plain vectors once it is encrypted.
    const enc = store.getEncryptedStore();
    store.run(
      "INSERT OR REPLACE INTO memory_vectors (id, kind, hash, vector) VALUES (?, 'passage', ?, ?)",
      id,
      enc ? keyedDigest(enc, "memory-vector", `test-${id}`) : `test-${id}`,
      packVector(vector, enc),
    );
  };
  return {
    daemon,
    dir,
    rpc,
    dream: async () => (await rpc("dreaming.run")) as DreamingReport,
    contradiction: async () => {
      const memory = daemon.getMemoryStore();
      if (!memory) throw new Error("expected the memory store");
      const allergic = await memory.save({
        kind: "profile",
        text: "I am allergic to penicillin",
        source: "explicit",
        validFrom: "2026-10-01T09:00:00.000Z",
      });
      const notAllergic = await memory.save({
        kind: "profile",
        text: "I am not allergic to penicillin",
        source: "explicit",
        validFrom: "2026-11-01T09:00:00.000Z",
      });
      storeVector(allergic.memory.id, nearVector(0));
      storeVector(notAllergic.memory.id, nearVector(0.25));
      return { allergicId: allergic.memory.id, notAllergicId: notAllergic.memory.id };
    },
  };
}

async function cli(dir: string, args: string[]): Promise<string> {
  let out = "";
  const code = await runCli([...args, "--standalone"], {
    stdout: { write: (s) => void (out += s) },
    stderr: { write: (s) => void (out += s) },
    createDaemon: () =>
      new AstraDaemon({ dataDirOverride: dir, startIpcServer: false, skipBackgroundTimers: true }),
  });
  expect(code, out).toBe(0);
  return out;
}

describe("settling a contradiction sticks: dreaming does not ask again", () => {
  it("keep both: the pair is never flagged again, until one of them is edited", async () => {
    const h = await harness();
    try {
      const memory = h.daemon.getMemoryStore();
      if (!memory) throw new Error("expected the memory store");
      const { allergicId, notAllergicId } = await h.contradiction();
      expect((await h.dream()).reviewQueued).toHaveLength(1);

      // The same words again would settle nothing, so they are refused and the question stays.
      await expect(
        h.rpc("memory.review.resolve", {
          id: allergicId,
          choice: "edit",
          text: "  I am allergic to penicillin ",
        }),
      ).rejects.toThrow(/same as the note/);
      expect(memory.get(allergicId)?.reviewNeeded?.conflictsWith).toEqual([notAllergicId]);

      const settled = (await h.rpc("memory.review.resolve", {
        id: allergicId,
        choice: "both",
      })) as { resolved: boolean };
      expect(settled.resolved).toBe(true);
      expect(memory.get(allergicId)?.reviewNeeded).toBeUndefined();
      expect(memory.get(notAllergicId)?.reviewNeeded).toBeUndefined();

      // The next pass leaves them be.
      const again = await h.dream();
      expect(again.ran).toBe(true);
      expect(again.reviewQueued).toEqual([]);
      expect(memory.get(allergicId)?.reviewNeeded).toBeUndefined();
      expect(((await h.rpc("memory.review.list")) as { items: unknown[] }).items).toEqual([]);

      // Once the owner changes one of them, the pair is looked at afresh.
      await memory.update(notAllergicId, "I am not allergic to penicillin at all", {
        ownerConfirmed: true,
      });
      const afterEdit = await h.dream();
      expect(afterEdit.reviewQueued.map((item) => [...item.ids].sort())).toEqual([
        [allergicId, notAllergicId].sort(),
      ]);
    } finally {
      await h.daemon.stop();
    }
  });

  it("keep this one: the other note is set aside and the question does not come back (CLI)", async () => {
    const h = await harness();
    let ids: { allergicId: string; notAllergicId: string };
    try {
      ids = await h.contradiction();
      expect((await h.dream()).reviewQueued).toHaveLength(1);
    } finally {
      await h.daemon.stop();
    }

    expect(await cli(h.dir, ["memory", "review", "resolve", ids.allergicId])).toContain("keep");
    const kept = await cli(h.dir, ["memory", "review", "keep", ids.allergicId]);
    expect(kept).toContain(`Kept ${ids.allergicId}`);
    expect(kept).toContain(ids.notAllergicId);
    expect(await cli(h.dir, ["memory", "review"])).toContain("Nothing is waiting");

    const h2 = new AstraDaemon({
      dataDirOverride: h.dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      dreamingProbe: () => Promise.resolve({ ...OPEN_WINDOW }),
    });
    await h2.start();
    try {
      const memory = h2.getMemoryStore();
      expect(memory?.get(ids.notAllergicId)?.validUntil).toEqual(expect.any(String));
      expect(memory?.get(ids.allergicId)?.validUntil ?? null).toBeNull();
      expect(memory?.all().some((m) => m.id === ids.notAllergicId)).toBe(false);
      const report = (await h2.getRegisteredRpcHandler("dreaming.run")?.(
        {},
        { emitEvent: () => undefined },
      )) as DreamingReport;
      expect(report.reviewQueued).toEqual([]);
    } finally {
      await h2.stop();
    }
  });

  it("edit: the owner's correction replaces the note (CLI), and both choices work from Settings", async () => {
    const h = await harness();
    let ids: { allergicId: string; notAllergicId: string };
    try {
      ids = await h.contradiction();
      await h.dream();
    } finally {
      await h.daemon.stop();
    }
    const edited = await cli(h.dir, [
      "memory",
      "review",
      "edit",
      ids.notAllergicId,
      "I was tested in 2026 and am not allergic to penicillin",
    ]);
    expect(edited).toContain("Corrected");

    const h2 = await (async () => {
      const daemon = new AstraDaemon({
        dataDirOverride: h.dir,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      await daemon.start();
      return daemon;
    })();
    try {
      const memory = h2.getMemoryStore();
      if (!memory) throw new Error("expected the memory store");
      expect(memory.get(ids.notAllergicId)?.text).toBe(
        "I was tested in 2026 and am not allergic to penicillin",
      );
      expect(memory.get(ids.notAllergicId)?.reviewNeeded).toBeUndefined();
      expect(memory.get(ids.allergicId)?.reviewNeeded).toBeUndefined();

      // From Settings: the same two choices, through the page's own channel.
      await memory.flagForReview([ids.allergicId, ids.notAllergicId], "opposite_polarity");
      process.env["ASTRA_NAVI_DATA_DIR"] = h.dir;
      const controller = createSettingsController({
        appOrigin: "app://astra-navi",
        config: h2.getConfigStore(),
        engine: () => null,
        memoryStore: () => memory,
        archive: () => null,
        traces: new TraceKeeper(10),
        noticeWatch: () => null,
        initiative: () => null,
        reach: () => null,
        searchBudget: () => null,
        designedVoices: () => [],
        fullVoiceReady: () => false,
        createVoice: async () => undefined,
        chooseBrain: () => undefined,
        chooseLean: () => undefined,
        chooseLanguage: () => undefined,
        chooseVoice: () => undefined,
        setHandsOff: async () => undefined,
        forgetConversations: async () => undefined,
        showLearned: async () => undefined,
        showActions: async () => undefined,
        showSelfCheck: async () => undefined,
        sendToWindow: () => undefined,
        rebuildTrayMenu: () => undefined,
      });
      controller.openSettings();
      controller.registerSettingsIpc();
      const resolve = invokeHandlers.get("settings:memory-resolve-review");
      if (!resolve) throw new Error("expected the settings review handler");
      const event = { sender: mockWebContents };
      const both = (await resolve(event, { id: ids.allergicId, choice: "both" })) as {
        ok: boolean;
        snapshot: MemoryManagerSnapshot;
      };
      expect(both.ok).toBe(true);
      expect(both.snapshot.entries.some((entry) => entry.needsReview !== undefined)).toBe(false);
      expect(memory.get(ids.allergicId)?.reviewDismissed).toEqual([ids.notAllergicId]);

      await memory.update(ids.allergicId, "I am allergic to penicillin, says my doctor", {
        ownerConfirmed: true,
      });
      await memory.flagForReview([ids.allergicId, ids.notAllergicId], "opposite_polarity");
      const unchanged = (await resolve(event, {
        id: ids.allergicId,
        choice: "edit",
        text: "I am allergic to penicillin, says my doctor",
      })) as { ok: boolean };
      expect(unchanged.ok).toBe(false);
      expect(memory.get(ids.allergicId)?.reviewNeeded?.conflictsWith).toEqual([ids.notAllergicId]);
      const keep = (await resolve(event, { id: ids.allergicId, choice: "keep" })) as {
        ok: boolean;
      };
      expect(keep.ok).toBe(true);
      expect(memory.get(ids.notAllergicId)?.validUntil).toEqual(expect.any(String));
      const refused = (await resolve(event, { id: ids.allergicId, choice: "maybe" })) as {
        ok: boolean;
      };
      expect(refused.ok).toBe(false);

      // A note the owner has since excluded cannot be used to set its partner aside.
      const visible = await memory.save({
        kind: "profile",
        text: "I drink coffee every morning",
        source: "explicit",
      });
      const hidden = await memory.save({
        kind: "profile",
        text: "I never drink coffee",
        source: "explicit",
        tags: ["app:SecretVaultApp"],
      });
      expect(
        await memory.flagForReview([visible.memory.id, hidden.memory.id], "opposite_polarity"),
      ).toHaveLength(2);
      memory.getExclusionPolicy()?.addRule({ apps: ["SecretVaultApp"] });
      const excluded = (await resolve(event, { id: hidden.memory.id, choice: "keep" })) as {
        ok: boolean;
      };
      expect(excluded.ok).toBe(false);
      expect(memory.get(visible.memory.id)?.validUntil ?? null).toBeNull();
    } finally {
      await h2.stop();
    }
  });
});
