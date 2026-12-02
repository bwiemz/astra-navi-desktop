import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { inspectMemoryItem } from "../src/core/learned.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  EmailConnector,
  MemoryConnectorManager,
} from "../src/core/memoryConnectors/index.ts";
import { Recall } from "../src/core/recall.ts";
import { HerStore, LAYOUT_VERSION } from "../src/core/store.ts";
import { VaultRagIndex } from "../src/core/vaultRag.ts";

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-ep-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const offlineEmbedder: Embedder = {
  async embed() {
    throw new Error("offline");
  },
};

afterEach(async () => {
  ipcHandlers.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("F2.2 Unified Recall & F2.4 Contextual Episodes + Provenance Inspection + Wave2 IPC", () => {
  it("supports contextual episode recording, NL & structured querying, owner editing, and clean deletion", async () => {
    const dir = await makeTempDir();
    const store = new HerStore(join(dir, "her.db"));
    expect(LAYOUT_VERSION).toBe(5);
    expect(store.one<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(5);

    const episodic = new EpisodicGraph(store);
    // 2026-12-01 is a Tuesday
    const epId = episodic.recordEpisode({
      at: "2026-12-01T14:15:00.000Z",
      kind: "contextual_event",
      contextBucket: "afternoon:meeting:okular",
      activeApp: "org.kde.okular",
      mode: "meeting",
      summary: "Reviewed Q4 architecture PDF during call with Dave",
      context: {
        windowTitle: "q4-architecture.pdf — Okular",
        fileUri: join(dir, "docs", "q4-architecture.pdf"),
        calendarEvent: "Architecture Sync with Dave",
        participants: ["Dave", "Alice"],
        transcriptExcerpt: "Dave: Let's finalize the memory export schema.",
      },
    });

    const loaded = episodic.getEpisode(epId);
    expect(loaded?.context?.participants).toEqual(["Dave", "Alice"]);
    expect(loaded?.context?.fileUri).toContain("q4-architecture.pdf");

    // Structured query
    const byParticipantAndFile = episodic.queryEpisodes({
      participant: "Dave",
      filePattern: "*.pdf",
    });
    expect(byParticipantAndFile.map((e) => e.id)).toEqual([epId]);

    // Natural-language query ("PDF open Tuesday during call with Dave")
    const nlHits = episodic.queryEpisodes({
      query: "PDF open Tuesday during call with Dave",
    });
    expect(nlHits.map((e) => e.id)).toEqual([epId]);

    // Taint guard on edit
    expect(() =>
      episodic.updateEpisode(epId, { summary: "Tainted", readOutsideText: true }),
    ).toThrow(/tainted/i);

    // Authorized edit promotes provenance to owner_direct
    const updated = episodic.updateEpisode(epId, {
      summary: "Reviewed finalized Q4 architecture PDF with Dave",
      ownerConfirmed: true,
    });
    expect(updated?.provenanceClass).toBe("owner_direct");
    expect(updated?.summary).toContain("finalized Q4 architecture");

    // Clean deletion removes episode, episode_contexts, and episode_words
    expect(episodic.deleteEpisode(epId)).toBe(true);
    expect(episodic.getEpisode(epId)).toBeUndefined();
    expect(store.one("SELECT * FROM episode_contexts WHERE episode_id = ?", epId)).toBeUndefined();
    expect(store.one("SELECT * FROM episode_words WHERE episode_id = ?", epId)).toBeUndefined();
    store.close();
  });

  it("unifies MemoryStore, VaultRagIndex, and MemoryConnectorManager in Recall.unifiedSearch()", async () => {
    const dir = await makeTempDir("astra-unified-");
    const vaultDir = join(dir, "vault");
    const mailDir = join(dir, "mail");
    await mkdir(vaultDir, { recursive: true });
    await mkdir(mailDir, { recursive: true });

    await writeFile(join(vaultDir, "notes.md"), "Proxmox ZFS pool uses NVMe mirror.", "utf8");
    const eml = join(mailDir, "nvme.eml");
    await writeFile(
      eml,
      "From: ops@example.local\r\nSubject: NVMe SMART Report\r\n\r\nNVMe mirror wear level is 2%.",
      "utf8",
    );

    const policy = new ExclusionPolicy({ home: dir });
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store, { exclusionPolicy: policy });
    await memory.load();
    const saved = await memory.save({
      kind: "fact",
      text: "NVMe workstation pool is zpool-fast",
      provenanceClass: "owner_direct",
      reason: "Confirmed by owner",
    });
    const inspected = inspectMemoryItem(saved.memory);
    expect(inspected.provenanceClass).toBe("owner_direct");
    expect(inspected.validFrom).toBeTruthy();
    expect(inspected.validUntil).toBeNull();

    const rag = new VaultRagIndex({ approvedRoots: [vaultDir], exclusionPolicy: policy });
    await rag.reindex();
    const manager = new MemoryConnectorManager({
      dataDir: dir,
      memoryStore: memory,
      store,
      exclusionPolicy: policy,
      connectors: [new EmailConnector({ sources: [eml] })],
    });
    await manager.ingestAll();

    const recall = new Recall(memory, offlineEmbedder, store, {
      exclusionPolicy: policy,
      vaultRag: rag,
      connectorManager: manager,
    });
    const unified = await recall.unifiedSearch("NVMe mirror");
    expect(unified.abstained).toBe(false);
    expect(unified.memories.length).toBeGreaterThan(0);
    expect(unified.vaultHits.length).toBeGreaterThan(0);
    expect(unified.connectorHits.length).toBeGreaterThan(0);
    store.close();
  });

  it("exposes authorized wave2 memory, episode, and exclusion IPC handlers", async () => {
    const dir = await makeTempDir("astra-w2-mem-");
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();
    const store = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), store);
    await memory.load();
    const saved = await memory.save({ kind: "fact", text: "IPC test fact" });
    const episodic = new EpisodicGraph(store);
    episodic.recordEpisode({
      at: "2026-12-01T11:00:00Z",
      kind: "contextual_event",
      contextBucket: "morning:call:zoom",
      activeApp: "zoom",
      mode: "call",
      summary: "Call with Dave about budget.pdf",
      context: { participants: ["Dave"], fileUri: "/tmp/budget.pdf" },
    });
    const exclusionPolicy = new ExclusionPolicy({ home: dir, dataDir: dir });

    const { createWave2Ipc } = await import("../src/main/wave2Ipc.ts");
    const authSender = { id: 101 };
    const authEv = { sender: authSender };
    const badEv = { sender: { id: 999 } };

    const ctrl = createWave2Ipc({
      config: cfg,
      workspaceDir: dir,
      dataDir: dir,
      memoryStore: memory,
      store,
      episodicGraph: episodic,
      exclusionPolicy,
      isAuthorizedSender: (ev) => ev.sender === authSender,
    });
    ctrl.registerIpc();

    const inspectH = ipcHandlers.get("wave2:memory-inspect");
    const editH = ipcHandlers.get("wave2:memory-edit");
    const epH = ipcHandlers.get("wave2:episodes-query");
    const exclAddH = ipcHandlers.get("wave2:exclusions-add");
    const exclListH = ipcHandlers.get("wave2:exclusions-list");
    expect(inspectH && editH && epH && exclAddH && exclListH).toBeTruthy();

    expect(((await inspectH?.(badEv, saved.memory.id)) as { ok: boolean }).ok).toBe(false);
    const insRes = (await inspectH?.(authEv, saved.memory.id)) as {
      ok: boolean;
      detail: { provenanceClass: string };
    };
    expect(insRes.ok).toBe(true);
    expect(insRes.detail.provenanceClass).toBe("owner_direct");

    const editRes = (await editH?.(authEv, {
      id: saved.memory.id,
      text: "Updated IPC test fact",
      pinned: true,
    })) as { ok: boolean; detail: { text: string; pinned: boolean } };
    expect(editRes.ok).toBe(true);
    expect(editRes.detail.text).toBe("Updated IPC test fact");
    expect(editRes.detail.pinned).toBe(true);

    const epRes = (await epH?.(authEv, { participant: "Dave", filePattern: "*.pdf" })) as {
      ok: boolean;
      detail: unknown[];
    };
    expect(epRes.ok).toBe(true);
    expect(epRes.detail).toHaveLength(1);

    const addExclRes = (await exclAddH?.(authEv, { apps: ["Slack"] })) as { ok: boolean };
    expect(addExclRes.ok).toBe(true);
    const listExclRes = (await exclListH?.(authEv)) as { ok: boolean; detail: { id: string }[] };
    expect(listExclRes.ok).toBe(true);
    expect(listExclRes.detail.length).toBeGreaterThanOrEqual(4);

    // Additional IPC coverage: exclusions-remove (custom succeeds, locked fails) & memory-forget
    const rmExclH = ipcHandlers.get("wave2:exclusions-remove");
    const forgetH = ipcHandlers.get("wave2:memory-forget");
    expect(rmExclH && forgetH).toBeTruthy();

    const customRule = listExclRes.detail.find((r) => !r.id.startsWith("locked-"));
    expect(customRule).toBeDefined();
    expect(((await rmExclH?.(authEv, customRule?.id)) as { ok: boolean }).ok).toBe(true);
    expect(((await rmExclH?.(authEv, "locked-default-secret-dirs")) as { ok: boolean }).ok).toBe(
      false,
    );
    expect(((await rmExclH?.(badEv, "x")) as { ok: boolean }).ok).toBe(false);

    expect(((await forgetH?.(badEv, saved.memory.id)) as { ok: boolean }).ok).toBe(false);
    expect(((await forgetH?.(authEv, saved.memory.id)) as { ok: boolean }).ok).toBe(true);
    expect(((await inspectH?.(authEv, saved.memory.id)) as { ok: boolean }).ok).toBe(false);
    store.close();
  });

  it("seals episode_contexts.participants_json at rest in her.db when EncryptedStore is active", async () => {
    const dir = await makeTempDir("astra-ep-seal-");
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "ep-participants-pass-1" });
    const dbPath = join(dir, "her.db");
    const store = new HerStore(dbPath, { encryptedStore: enc });
    const episodic = new EpisodicGraph(store);

    const epId = episodic.recordEpisode({
      at: "2026-12-01T10:30:00.000Z",
      kind: "contextual_event",
      contextBucket: "morning:call:zoom",
      activeApp: "zoom",
      mode: "meeting",
      summary: "Confidential board sync",
      context: {
        windowTitle: "Board Deck",
        participants: ["Dr.EvelynVance", "MarcusThorne"],
      },
    });
    expect(episodic.getEpisode(epId)?.context?.participants).toEqual([
      "Dr.EvelynVance",
      "MarcusThorne",
    ]);
    store.settle();
    store.close();

    const rawDb = await readFile(dbPath);
    expect(rawDb.includes(Buffer.from("Dr.EvelynVance", "utf8"))).toBe(false);
    expect(rawDb.includes(Buffer.from("MarcusThorne", "utf8"))).toBe(false);
  });
});
