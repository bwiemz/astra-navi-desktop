import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
import type { Memory } from "../src/core/memory.ts";
import type { DreamingReport, DreamingWindowState } from "../src/core/memoryDreamer.ts";
import { keyedDigest } from "../src/core/sealedColumns.ts";
import { packVector } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * A note an idle dreaming pass invalidates (merged away as a duplicate, superseded by a newer
 * note saying the same, a guess replaced by the owner's word) is set aside, not lost: the owner
 * can restore it from `astra memory review` (and the `memory.review.restore` RPC), it comes back
 * exactly as it was, and the next pass does not set it aside again the same way. Set-aside
 * notes are kept for 30 days, then forgotten for real.
 */

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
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

interface Harness {
  daemon: AstraDaemon;
  rpc: (name: string, params?: Record<string, unknown>) => Promise<unknown>;
  dream: () => Promise<DreamingReport>;
  storeVector: (id: string, vector: Float32Array) => void;
}

async function startDaemon(dir: string): Promise<Harness> {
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
  return {
    daemon,
    rpc,
    dream: async () => (await rpc("dreaming.run")) as DreamingReport,
    storeVector: (id, vector) => {
      const store = daemon.getStore();
      if (!store) throw new Error("expected the daemon's store");
      const enc = store.getEncryptedStore();
      store.run(
        "INSERT OR REPLACE INTO memory_vectors (id, kind, hash, vector) VALUES (?, 'passage', ?, ?)",
        id,
        enc ? keyedDigest(enc, "memory-vector", `test-${id}`) : `test-${id}`,
        packVector(vector, enc),
      );
    },
  };
}

async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-set-aside-"));
  tempDirs.push(dir);
  return dir;
}

async function cli(dir: string, args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  const code = await runCli([...args, "--standalone"], {
    stdout: { write: (s) => void (out += s) },
    stderr: { write: (s) => void (out += s) },
    createDaemon: () =>
      new AstraDaemon({ dataDirOverride: dir, startIpcServer: false, skipBackgroundTimers: true }),
  });
  return { code, out };
}

function unit(a: number, b: number): Float32Array {
  const v = new Float32Array(8);
  const norm = Math.hypot(a, b);
  v[0] = a / norm;
  v[1] = b / norm;
  return v;
}

function snapshot(memory: Memory | undefined): Memory {
  if (!memory) throw new Error("expected the note");
  return structuredClone(memory);
}

interface ListedSetAside {
  id: string;
  text: string;
  how: string;
  causeId: string;
  keptUntil: string;
}

describe("dreaming sets notes aside, and the owner can take them back", () => {
  it("a merged-away duplicate is restored exactly as it was from the CLI, and is not merged again", async () => {
    const dir = await newDir();
    let teaId: string;
    let againId: string;
    let before: { tea: Memory; again: Memory };
    let mergedAway: string;
    let kept: string;
    {
      const h = await startDaemon(dir);
      try {
        const memory = h.daemon.getMemoryStore();
        if (!memory) throw new Error("expected the memory store");
        // Whichever is merged away hands the survivor a tag longer than any review id: what a
        // merge hands over must still load from the notes file on the next start.
        const longTag = (which: string): string =>
          `url:https://tea.example/${which}/${"leaf".repeat(60)}`;
        const tea = await memory.save({
          kind: "preference",
          text: "I like green tea",
          source: "explicit",
          tags: [longTag("first")],
        });
        const again = await memory.save({
          kind: "preference",
          text: "I really like green tea",
          source: "explicit",
          tags: ["drinks", longTag("second")],
        });
        teaId = tea.memory.id;
        againId = again.memory.id;
        h.storeVector(teaId, unit(1, 0));
        h.storeVector(againId, unit(1, 0.2));
        before = { tea: snapshot(memory.get(teaId)), again: snapshot(memory.get(againId)) };

        const report = await h.dream();
        expect(report.ran).toBe(true);
        expect(report.mergedGroups).toHaveLength(1);
        mergedAway = report.mergedGroups[0]?.invalidatedDuplicateIds[0] ?? "";
        kept = report.mergedGroups[0]?.canonicalId ?? "";
        expect([teaId, againId].sort()).toEqual([mergedAway, kept].sort());
        expect(memory.get(mergedAway)?.validUntil).toEqual(expect.any(String));
      } finally {
        await h.daemon.stop();
      }
    }

    // The owner finds it under `astra memory review`, with when it goes for good.
    const listed = await cli(dir, ["memory", "review", "--json"]);
    expect(listed.code, listed.out).toBe(0);
    const setAside = (JSON.parse(listed.out) as { setAside: ListedSetAside[] }).setAside;
    expect(setAside.map((s) => [s.id, s.how, s.causeId])).toEqual([[mergedAway, "merged", kept]]);
    const days = (Date.parse(setAside[0]?.keptUntil ?? "") - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);
    const shown = await cli(dir, ["memory", "review"]);
    expect(shown.out).toContain("Nothing is waiting for your review.");
    expect(shown.out).toContain(mergedAway);
    expect(shown.out).toContain("astra memory review restore");

    const restored = await cli(dir, ["memory", "review", "restore", mergedAway]);
    expect(restored.code, restored.out).toBe(0);
    expect(restored.out).toContain(`Restored ${mergedAway}`);
    // Restoring twice finds nothing to restore.
    expect((await cli(dir, ["memory", "review", "restore", mergedAway])).out).toContain(
      "is not set aside",
    );

    const h2 = await startDaemon(dir);
    try {
      const memory = h2.daemon.getMemoryStore();
      if (!memory) throw new Error("expected the memory store");
      const byId = { [teaId]: before.tea, [againId]: before.again };
      // Both notes exactly as they were before the pass, besides the owner's "both stand".
      expect(memory.get(mergedAway)).toEqual({ ...byId[mergedAway], reviewDismissed: [kept] });
      expect(memory.get(kept)).toEqual({ ...byId[kept], reviewDismissed: [mergedAway] });

      // Recall embeds the restored note again (its vector went when it was set aside): the pair
      // is as close in meaning as before, and the next pass still leaves both standing.
      h2.storeVector(teaId, unit(1, 0));
      h2.storeVector(againId, unit(1, 0.2));
      const next = await h2.dream();
      expect(next.ran).toBe(true);
      expect(next.invalidatedIds).not.toContain(mergedAway);
      expect(next.invalidatedIds).not.toContain(kept);
      expect(memory.get(mergedAway)?.validUntil ?? null).toBeNull();
      expect(memory.get(kept)?.validUntil ?? null).toBeNull();
    } finally {
      await h2.daemon.stop();
    }
  }, 60_000);

  it("a superseded note and a replaced guess come back over the daemon RPC and stay", async () => {
    const dir = await newDir();
    const h = await startDaemon(dir);
    try {
      const memory = h.daemon.getMemoryStore();
      if (!memory) throw new Error("expected the memory store");
      const older = await memory.save({
        kind: "fact",
        text: "Owner's editor is Kate",
        source: "explicit",
        subject: "owner",
        field: "editor",
        value: "Kate",
        validFrom: "2026-09-01T00:00:00.000Z",
      });
      // Another kind, so the duplicate check (same kind only) leaves the pair to the slot check.
      const newer = await memory.save({
        kind: "profile",
        text: "The owner edits code in Kate",
        source: "explicit",
        subject: "owner",
        field: "editor",
        value: "Kate",
        validFrom: "2026-10-01T00:00:00.000Z",
      });
      const guess = await memory.save({
        kind: "fact",
        text: "Owner probably lives in Porto",
        source: "learned",
        provenanceClass: "agent_inferred",
        subject: "owner",
        field: "city",
        value: "Porto",
        validFrom: "2026-09-01T00:00:00.000Z",
      });
      const said = await memory.save({
        kind: "fact",
        text: "I live in Lisbon",
        source: "explicit",
        subject: "owner",
        field: "city",
        value: "Lisbon",
        validFrom: "2026-10-01T00:00:00.000Z",
      });
      const beforeOlder = snapshot(memory.get(older.memory.id));
      const beforeGuess = snapshot(memory.get(guess.memory.id));

      const report = await h.dream();
      expect(report.supersededIds.sort()).toEqual([older.memory.id, guess.memory.id].sort());

      const listed = (await h.rpc("memory.review.list")) as { setAside: ListedSetAside[] };
      const hows = Object.fromEntries(listed.setAside.map((s) => [s.id, [s.how, s.causeId]]));
      expect(hows).toEqual({
        [older.memory.id]: ["superseded", newer.memory.id],
        [guess.memory.id]: ["replaced_by_owner", said.memory.id],
      });

      for (const id of [older.memory.id, guess.memory.id]) {
        const res = (await h.rpc("memory.review.restore", { id })) as { restored: boolean };
        expect(res.restored).toBe(true);
      }
      expect(memory.get(older.memory.id)).toEqual({
        ...beforeOlder,
        reviewDismissed: [newer.memory.id],
      });
      expect(memory.get(guess.memory.id)).toEqual({
        ...beforeGuess,
        reviewDismissed: [said.memory.id],
      });
      expect(((await h.rpc("memory.review.list")) as { setAside: unknown[] }).setAside).toEqual([]);

      const next = await h.dream();
      expect(next.invalidatedIds).toEqual([]);
      expect(memory.get(older.memory.id)?.validUntil ?? null).toBeNull();
      expect(memory.get(guess.memory.id)?.validUntil ?? null).toBeNull();
      await expect(h.rpc("memory.review.restore", { id: "" })).rejects.toThrow(/requires/);
    } finally {
      await h.daemon.stop();
    }
  }, 60_000);

  it("keeps a set-aside note 30 days, then forgets it for real; forgetting one sooner forgets it too", async () => {
    const dir = await newDir();
    const h = await startDaemon(dir);
    try {
      const memory = h.daemon.getMemoryStore();
      const store = h.daemon.getStore();
      if (!memory || !store) throw new Error("expected the stores");
      const pairs: string[][] = [];
      for (const drink of ["green tea", "oat milk"]) {
        const a = await memory.save({
          kind: "preference",
          text: `I like ${drink}`,
          source: "explicit",
        });
        const b = await memory.save({
          kind: "preference",
          text: `I really like ${drink}`,
          source: "explicit",
        });
        const axis = drink === "green tea" ? 0 : 1;
        h.storeVector(a.memory.id, axis === 0 ? unit(1, 0) : unit(0, 1));
        h.storeVector(b.memory.id, axis === 0 ? unit(1, 0.2) : unit(0.2, 1));
        pairs.push([a.memory.id, b.memory.id]);
      }
      const report = await h.dream();
      const setAsideIds = report.mergedGroups.flatMap((g) => g.invalidatedDuplicateIds);
      expect(setAsideIds).toHaveLength(2);
      const [early, late] = setAsideIds as [string, string];

      // The owner forgets one now: it is gone, set-aside record and all, and cannot be restored.
      expect(((await h.rpc("memory.forget", { id: early })) as { removed: boolean }).removed).toBe(
        true,
      );
      expect(memory.allHistory().some((m) => m.id === early)).toBe(false);
      expect(
        ((await h.rpc("memory.review.restore", { id: early })) as { restored: boolean }).restored,
      ).toBe(false);

      // Still kept (and restorable) on day 29.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 29 * 86_400_000);
      let listed = (await h.rpc("memory.review.list")) as { setAside: ListedSetAside[] };
      expect(listed.setAside.map((s) => s.id)).toEqual([late]);
      expect(memory.get(late)).toBeDefined();

      // Gone for real on day 31: not listed, not in her notes or her.db, not restorable.
      vi.setSystemTime(Date.now() + 2 * 86_400_000);
      listed = (await h.rpc("memory.review.list")) as { setAside: ListedSetAside[] };
      expect(listed.setAside).toEqual([]);
      expect(memory.allHistory().some((m) => m.id === late)).toBe(false);
      for (const table of ["memory_facts", "memory_vectors", "memory_words"]) {
        expect(store.all(`SELECT id FROM ${table} WHERE id = ?`, String(late))).toEqual([]);
      }
      expect(
        ((await h.rpc("memory.review.restore", { id: late })) as { restored: boolean }).restored,
      ).toBe(false);
      // The notes that took their place are untouched.
      const survivors = pairs.flat().filter((id) => id !== early && id !== late);
      expect(survivors).toHaveLength(2);
      for (const id of survivors) expect(memory.get(id)?.validUntil ?? null).toBeNull();
    } finally {
      vi.useRealTimers();
      await h.daemon.stop();
    }
  }, 60_000);

  it("the other side of a review the owner settled with keep can be restored too, and is not asked about again", async () => {
    const dir = await newDir();
    const h = await startDaemon(dir);
    try {
      const memory = h.daemon.getMemoryStore();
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
      h.storeVector(allergic.memory.id, unit(1, 0));
      h.storeVector(notAllergic.memory.id, unit(1, 0.25));
      expect((await h.dream()).reviewQueued).toHaveLength(1);
      await h.rpc("memory.review.resolve", { id: allergic.memory.id, choice: "keep" });
      expect(memory.get(notAllergic.memory.id)?.validUntil).toEqual(expect.any(String));

      const listed = (await h.rpc("memory.review.list")) as { setAside: ListedSetAside[] };
      expect(listed.setAside.map((s) => [s.id, s.how, s.causeId])).toEqual([
        [notAllergic.memory.id, "owner_kept_other", allergic.memory.id],
      ]);
      expect(
        (
          (await h.rpc("memory.review.restore", { id: notAllergic.memory.id })) as {
            restored: boolean;
          }
        ).restored,
      ).toBe(true);
      expect(memory.get(notAllergic.memory.id)?.validUntil ?? null).toBeNull();
      // Recall embeds the restored note again: still close to its denial in meaning.
      h.storeVector(notAllergic.memory.id, unit(1, 0.25));
      const next = await h.dream();
      expect(next.reviewQueued).toEqual([]);
      expect(next.invalidatedIds).toEqual([]);
    } finally {
      await h.daemon.stop();
    }
  }, 60_000);
});
