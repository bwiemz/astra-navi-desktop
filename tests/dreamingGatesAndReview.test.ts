import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { deduplicateMemories, runNightlyHygiene } from "../src/core/hygiene.ts";
import type { Memory } from "../src/core/memory.ts";
import type { DreamingReport, DreamingWindowState } from "../src/core/memoryDreamer.ts";
import { negationCount, oppositePolarity } from "../src/core/polarity.ts";
import { keyedDigest } from "../src/core/sealedColumns.ts";
import { packVector } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

/** Lists every file under `dir`, relative, without following links. */
async function filesUnder(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(join(dir, rel), { withFileTypes: true })) {
      const next = rel ? join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) await walk(next);
      else if (entry.isFile()) out.push(next);
    }
  };
  await walk("");
  return out.sort();
}

/** Every machine gate open except the ones a test closes. */
const OPEN_WINDOW: Partial<DreamingWindowState> = {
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

async function startDaemon(probe: () => Partial<DreamingWindowState>): Promise<{
  daemon: AstraDaemon;
  dir: string;
  run: (params: Record<string, unknown>) => Promise<DreamingReport>;
}> {
  const dir = await makeTempDir("astra-dream-gates-");
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    dreamingProbe: () => Promise.resolve(probe()),
    fetchImpl: () => Promise.reject(new Error("dreaming must not use the network")),
  });
  await daemon.start();
  const setEnabled = daemon.getRegisteredRpcHandler("dreaming.setEnabled");
  const rpcRun = daemon.getRegisteredRpcHandler("dreaming.run");
  if (!setEnabled || !rpcRun) throw new Error("dreaming RPCs are not registered");
  await setEnabled({ enabled: true }, { emitEvent: () => undefined });
  return {
    daemon,
    dir,
    run: async (params) => (await rpcRun(params, { emitEvent: () => undefined })) as DreamingReport,
  };
}

describe("dreaming.run cannot override the idle gates", () => {
  it("refuses a manual run while the user is present, whatever window the caller sends", async () => {
    const { daemon, run } = await startDaemon(() => ({ ...OPEN_WINDOW, userAway: false }));
    try {
      const plain = await run({});
      expect(plain.ran).toBe(false);
      expect(plain.reason).toContain("not away");

      const forced = await run({ window: { userAway: true } });
      expect(forced.ran).toBe(false);
      expect(forced.reason).toContain("not away");
    } finally {
      await daemon.stop();
    }
  });

  it("refuses to lower the idle threshold or claim more idle time than was probed", async () => {
    const { daemon, run } = await startDaemon(() => ({ ...OPEN_WINDOW, idleMinutes: 3 }));
    try {
      expect((await run({})).ran).toBe(false);
      const lowered = await run({ window: { minIdleMinutes: 0 } });
      expect(lowered.ran).toBe(false);
      expect(lowered.reason).toContain("idle time");
      const claimed = await run({ window: { idleMinutes: 999 } });
      expect(claimed.ran).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it("still runs when the probe itself says every gate is open", async () => {
    const { daemon, run } = await startDaemon(() => ({ ...OPEN_WINDOW }));
    try {
      const report = await run({});
      expect(report.ran).toBe(true);
      expect(report.localOnly).toBe(true);
    } finally {
      await daemon.stop();
    }
  });
});

/** A unit vector pointing mostly along the first axis, tilted by `tilt` into the second. */
function nearVector(tilt: number): Float32Array {
  const v = new Float32Array(8);
  v[0] = 1;
  v[1] = tilt;
  const norm = Math.hypot(1, tilt);
  v[0] = 1 / norm;
  v[1] = tilt / norm;
  return v;
}

/** Stores a passage embedding exactly where Recall keeps real ones, so dreaming reads it. */
function storeVector(daemon: AstraDaemon, id: string, vector: Float32Array): void {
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
}

describe("dreaming never merges a fact with its own denial", () => {
  it("polarity: negations, contractions and opposite words are told apart from restatements", () => {
    expect(oppositePolarity("I am allergic to penicillin", "I am not allergic to penicillin")).toBe(
      true,
    );
    expect(oppositePolarity("Owner likes cilantro", "Owner doesn't like cilantro")).toBe(true);
    expect(oppositePolarity("Owner likes cilantro", "Owner dislikes cilantro")).toBe(true);
    expect(oppositePolarity("Owner doesn't like cilantro", "Owner does not like cilantro")).toBe(
      false,
    );
    expect(oppositePolarity("Owner never drinks coffee", "Owner does not drink coffee")).toBe(
      false,
    );
    expect(oppositePolarity("I like green tea", "I really like green tea")).toBe(false);
    expect(negationCount("我不喜欢香菜")).toBe(1);
  });

  it("keeps both penicillin notes, queues them for review, and still merges true duplicates (real daemon RPC)", async () => {
    const { daemon, dir, run } = await startDaemon(() => ({ ...OPEN_WINDOW }));
    let allergicId: string;
    let notAllergicId: string;
    try {
      const memory = daemon.getMemoryStore();
      if (!memory) throw new Error("expected the memory store");
      // Saved the way the remember tool saves: the owner's own words.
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
      const tea = await memory.save({
        kind: "preference",
        text: "I like green tea",
        source: "explicit",
      });
      const teaAgain = await memory.save({
        kind: "preference",
        text: "I really like green tea",
        source: "explicit",
      });
      allergicId = allergic.memory.id;
      notAllergicId = notAllergic.memory.id;
      // Sentence embeddings put a statement and its denial almost on top of each other.
      storeVector(daemon, allergicId, nearVector(0));
      storeVector(daemon, notAllergicId, nearVector(0.25)); // cosine ~0.97
      storeVector(daemon, tea.memory.id, new Float32Array([0, 0, 1, 0, 0, 0, 0, 0]));
      storeVector(daemon, teaAgain.memory.id, new Float32Array([0, 0, 1, 0.2, 0, 0, 0, 0]));

      const report = await run({});
      expect(report.ran).toBe(true);
      expect(report.invalidatedIds).not.toContain(allergicId);
      expect(report.invalidatedIds).not.toContain(notAllergicId);
      expect(memory.get(allergicId)?.validUntil ?? null).toBeNull();
      expect(memory.get(notAllergicId)?.validUntil ?? null).toBeNull();
      expect(report.reviewQueued.map((item) => [...item.ids].sort())).toContainEqual(
        [allergicId, notAllergicId].sort(),
      );
      expect(memory.get(allergicId)?.reviewNeeded?.conflictsWith).toEqual([notAllergicId]);
      expect(memory.get(notAllergicId)?.reviewNeeded?.conflictsWith).toEqual([allergicId]);

      // Dedupe still works for a real restatement.
      expect(report.mergedGroups).toHaveLength(1);
      expect([tea.memory.id, teaAgain.memory.id]).toContain(
        report.mergedGroups[0]?.invalidatedDuplicateIds[0],
      );

      const listReview = daemon.getRegisteredRpcHandler("memory.review.list");
      const listed = (await listReview?.({}, { emitEvent: () => undefined })) as {
        items: { id: string; needsReview?: unknown; conflictsWith: { id: string }[] }[];
      };
      expect(listed.items.map((item) => item.id).sort()).toEqual(
        [allergicId, notAllergicId].sort(),
      );
      expect(listed.items.every((item) => item.needsReview !== undefined)).toBe(true);
    } finally {
      await daemon.stop();
    }

    // The owner sees the same queue from the CLI, and settles it there.
    const cli = async (args: string[]): Promise<string> => {
      let stdout = "";
      const code = await runCli(args, {
        stdout: { write: (s) => void (stdout += s) },
        stderr: { write: () => undefined },
        createDaemon: () =>
          new AstraDaemon({
            dataDirOverride: dir,
            startIpcServer: false,
            skipBackgroundTimers: true,
          }),
      });
      expect(code).toBe(0);
      return stdout;
    };
    const listedByCli = JSON.parse(await cli(["memory", "review", "--standalone", "--json"])) as {
      items: { id: string }[];
    };
    expect(listedByCli.items.map((item) => item.id).sort()).toEqual(
      [allergicId, notAllergicId].sort(),
    );
    expect(await cli(["memory", "review", "both", allergicId, "--standalone"])).toContain(
      "won't be asked about them again",
    );
    expect(await cli(["memory", "review", "--standalone"])).toContain("Nothing is waiting");
  });

  it("does not settle two different owner values for one slot by itself", async () => {
    const { daemon, run } = await startDaemon(() => ({ ...OPEN_WINDOW }));
    try {
      const memory = daemon.getMemoryStore();
      if (!memory) throw new Error("expected the memory store");
      const older = await memory.save({
        kind: "fact",
        text: "Owner's blood type is A+",
        source: "explicit",
        subject: "owner",
        field: "blood_type",
        value: "A+",
        validFrom: "2026-09-01T00:00:00.000Z",
      });
      const newer = await memory.save({
        kind: "fact",
        text: "Owner's blood type is O-",
        source: "explicit",
        subject: "owner",
        field: "blood_type",
        value: "O-",
        validFrom: "2026-10-01T00:00:00.000Z",
      });
      const report = await run({});
      expect(report.ran).toBe(true);
      expect(report.supersededIds).not.toContain(older.memory.id);
      expect(memory.get(older.memory.id)?.validUntil ?? null).toBeNull();
      expect(report.reviewQueued.map((item) => [...item.ids].sort())).toContainEqual(
        [older.memory.id, newer.memory.id].sort(),
      );
    } finally {
      await daemon.stop();
    }
  });

  it("a review mark keeps no words of a forgotten or excluded note anywhere", async () => {
    const { daemon, dir, run } = await startDaemon(() => ({ ...OPEN_WINDOW }));
    const CANARY = "Quillfeather";
    try {
      const memory = daemon.getMemoryStore();
      if (!memory) throw new Error("expected the memory store");
      const rpc = async (name: string, params: Record<string, unknown> = {}): Promise<unknown> => {
        const handler = daemon.getRegisteredRpcHandler(name);
        if (!handler) throw new Error(`${name} is not registered`);
        return handler(params, { emitEvent: () => undefined });
      };
      const kept = await memory.save({
        kind: "profile",
        text: "I am allergic to penicillin",
        source: "explicit",
        validFrom: "2026-11-20T09:00:00.000Z",
      });
      const forgotten = await memory.save({
        kind: "profile",
        text: `I am not allergic to penicillin, says Dr ${CANARY}`,
        source: "explicit",
        validFrom: "2026-11-10T09:00:00.000Z",
      });
      const excludedLater = await memory.save({
        kind: "profile",
        text: "I am not allergic to penicillin anymore",
        source: "explicit",
        tags: ["app:SecretVaultApp"],
        validFrom: "2026-11-01T09:00:00.000Z",
      });
      const keptId = kept.memory.id;
      // Both denials sit next to the statement; they are not close enough to each other to merge.
      storeVector(daemon, keptId, nearVector(0));
      storeVector(daemon, forgotten.memory.id, nearVector(0.25));
      storeVector(daemon, excludedLater.memory.id, nearVector(-0.25));

      const report = await run({});
      expect(report.ran).toBe(true);
      expect(memory.get(keptId)?.reviewNeeded?.conflictsWith.sort()).toEqual(
        [forgotten.memory.id, excludedLater.memory.id].sort(),
      );
      // The saved mark is ids and a code: no note's words.
      expect(JSON.stringify(memory.get(keptId))).not.toContain(CANARY);
      for (const item of report.reviewQueued) expect(item.reason).not.toContain("penicillin");

      await rpc("memory.forget", { id: forgotten.memory.id });
      // The mark still names the other denial, and nothing of the forgotten one.
      expect(memory.get(keptId)?.reviewNeeded?.conflictsWith).toEqual([excludedLater.memory.id]);
      expect(JSON.stringify(memory.get(keptId))).not.toContain(CANARY);
      const listed = (await rpc("memory.review.list")) as {
        items: { id: string; question: string; conflictsWith: { id: string }[] }[];
      };
      expect(JSON.stringify(listed)).not.toContain(CANARY);
      expect(listed.items.find((item) => item.id === keptId)?.conflictsWith).toEqual([
        expect.objectContaining({ id: excludedLater.memory.id }),
      ]);
      expect(JSON.stringify(await rpc("memory.inspect", { id: keptId }))).not.toContain(CANARY);

      // Excluding the other denial afterwards hides it from every review view, and with no
      // visible counterpart left the kept note is not waiting for anything.
      memory.getExclusionPolicy()?.addRule({ apps: ["SecretVaultApp"] });
      const afterExclusion = (await rpc("memory.review.list")) as { items: unknown[] };
      expect(afterExclusion.items).toEqual([]);
      const inspected = (await rpc("memory.inspect", { id: keptId })) as {
        needsReview?: unknown;
      };
      expect(inspected.needsReview).toBeUndefined();
      expect(JSON.stringify(inspected)).not.toContain("anymore");
    } finally {
      await daemon.stop();
    }

    // Nothing on disk holds the forgotten note's words: not the memory file, not her.db.
    for (const file of await filesUnder(dir)) {
      const bytes = await readFile(join(dir, file));
      expect(bytes.includes(Buffer.from(CANARY)), file).toBe(false);
    }
  });

  it("an excluded note never produces a review item", async () => {
    const { daemon, run } = await startDaemon(() => ({ ...OPEN_WINDOW }));
    try {
      const memory = daemon.getMemoryStore();
      if (!memory) throw new Error("expected the memory store");
      const visible = await memory.save({
        kind: "profile",
        text: "I am allergic to penicillin",
        source: "explicit",
      });
      const excluded = await memory.save({
        kind: "profile",
        text: "I am not allergic to penicillin",
        source: "explicit",
        tags: ["app:SecretVaultApp"],
      });
      storeVector(daemon, visible.memory.id, nearVector(0));
      storeVector(daemon, excluded.memory.id, nearVector(0.25));
      // Saving into an excluded app is refused outright, so the owner excludes it afterwards.
      memory.getExclusionPolicy()?.addRule({ apps: ["SecretVaultApp"] });

      const report = await run({});
      expect(report.ran).toBe(true);
      expect(report.reviewQueued).toEqual([]);
      expect(memory.get(visible.memory.id)?.reviewNeeded).toBeUndefined();
      expect(memory.get(excluded.memory.id)?.reviewNeeded).toBeUndefined();
      // Marking by hand is refused too: an excluded note can neither get nor cause a mark.
      expect(
        await memory.flagForReview([visible.memory.id, excluded.memory.id], "opposite_polarity"),
      ).toEqual([]);
      const listed = (await daemon.getRegisteredRpcHandler("memory.review.list")?.(
        {},
        { emitEvent: () => undefined },
      )) as { items: unknown[] };
      expect(listed.items).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  it("the last dreaming report, kept for dreaming.status, holds no words of either note", async () => {
    const { daemon, run } = await startDaemon(() => ({ ...OPEN_WINDOW }));
    const OWNER_WORD = "Dr Quillfeather";
    const GUESS = "Dr Brambleworth";
    try {
      const memory = daemon.getMemoryStore();
      if (!memory) throw new Error("expected the memory store");
      const owner = await memory.save({
        kind: "profile",
        text: `My doctor is ${OWNER_WORD}.`,
        provenanceClass: "owner_direct",
        subject: "owner",
        field: "doctor",
        value: OWNER_WORD,
        validFrom: "2026-11-01T10:00:00.000Z",
      });
      const guess = await memory.save({
        kind: "profile",
        text: `Owner seems to see ${GUESS} now.`,
        provenanceClass: "agent_inferred",
        source: "learned",
        subject: "owner",
        field: "doctor",
        value: GUESS,
        validFrom: "2026-11-20T10:00:00.000Z",
      });

      const report = await run({});
      expect(report.ran).toBe(true);
      // The newer guess did not replace the owner's word: both are left for the owner.
      expect(report.conflictsForOwner).toEqual([
        expect.objectContaining({ ownerDirectId: owner.memory.id, inferredId: guess.memory.id }),
      ]);
      expect(memory.get(owner.memory.id)?.validUntil ?? null).toBeNull();

      await daemon.getRegisteredRpcHandler("memory.forget")?.(
        { id: owner.memory.id },
        { emitEvent: () => undefined },
      );
      // The report stays readable after the pass; it never held either note's words.
      const status = JSON.stringify(daemon.getDreamingStatus());
      expect(status).toContain(owner.memory.id);
      expect(status).not.toContain("Quillfeather");
      expect(status).not.toContain("Brambleworth");
    } finally {
      await daemon.stop();
    }
  });

  it("nightly hygiene keeps opposite notes and reports them as a contradiction", async () => {
    const at = "2026-11-01T00:00:00.000Z";
    const note = (id: string, text: string): Memory => ({
      id,
      kind: "profile",
      text,
      points: [],
      tags: [],
      createdAt: at,
      updatedAt: at,
      hits: 0,
    });
    const memories = [
      note("p1", "I am allergic to penicillin"),
      note("p2", "I am not allergic to penicillin"),
    ];
    const vectors = new Map([
      ["p1", nearVector(0)],
      ["p2", nearVector(0.25)],
    ]);
    expect(deduplicateMemories(memories, vectors).dropIds).toEqual([]);
    const report = await runNightlyHygiene({
      window: { enabled: true, onAcPower: true, gameActive: false, idleMinutes: 30, hour: 3 },
      memories,
      vectors,
    });
    expect(report.deduped.dropIds).toEqual([]);
    expect(report.contradictions.some((c) => c.kind === "polarity")).toBe(true);
  });
});
