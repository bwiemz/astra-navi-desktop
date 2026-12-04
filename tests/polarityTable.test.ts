import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DreamingReport, DreamingWindowState } from "../src/core/memoryDreamer.ts";
import { mayDisagree, oppositePolarity } from "../src/core/polarity.ts";
import { packVector } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

/** Pairs a similarity threshold would merge although one says the reverse of the other. */
const DISAGREE: readonly (readonly [string, string])[] = [
  ["I am a smoker", "I am a non-smoker"],
  ["I am allergic to penicillin", "I am non-allergic to penicillin"],
  ["The tests were conclusive", "The tests were inconclusive"],
  ["Owner is happy with the new desk", "Owner is unhappy with the new desk"],
  ["I tolerate lactose", "I am lactose intolerant"],
  ["I am lactose tolerant", "I am lactose intolerant"],
  ["I smoke", "I used to smoke"],
  ["I am free of allergies", "I have allergies"],
  ["My diet is gluten-free", "My diet has gluten"],
  ["Mangio carne", "Non mangio carne"],
  ["Eu como carne", "Eu não como carne"],
  ["Café con azúcar", "Café sin azúcar"],
  ["Ich trinke Kaffee", "Ich trinke nie Kaffee"],
  ["Kaffee mit Milch", "Kaffee ohne Milch"],
  ["Café avec sucre", "Café sans sucre"],
  // Negative concord: two negating words, one denial. Parity alone calls these agreeing.
  ["Como carne", "No como nunca carne"],
  ["Mangio carne", "Non mangio mai carne"],
  // Same parity, different count: never merged without the owner.
  ["I like it", "I can't not like it"],
  ["I can eat nuts", "I mustn't eat nuts"],
  ["You need to sign it", "You needn't sign it"],
  ["I drink coffee", "I rarely drink coffee"],
  ["I sleep well", "I hardly sleep"],
];

/** Restatements that must still merge. */
const AGREE: readonly (readonly [string, string])[] = [
  ["I like green tea", "I really like green tea"],
  ["Owner doesn't like cilantro", "Owner does not like cilantro"],
  ["Owner never drinks coffee", "Owner does not drink coffee"],
  ["I am a non-smoker", "I am a nonsmoker"],
  ["I use Unity for games", "I use Unity to make games"],
  ["Meeting is under an hour", "Meeting takes under an hour"],
  ["Non mangio carne", "Io non mangio carne"],
];

describe("polarity: no fact is merged with its own denial", () => {
  it.each(DISAGREE)("%s / %s may disagree", (a, b) => {
    expect(mayDisagree(a, b)).toBe(true);
    expect(mayDisagree(b, a)).toBe(true);
  });

  it.each(AGREE)("%s / %s say the same thing", (a, b) => {
    expect(mayDisagree(a, b)).toBe(false);
    expect(oppositePolarity(a, b)).toBe(false);
  });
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

describe("dreaming asks instead of merging these (real daemon)", () => {
  it("keeps 'smoker' against 'non-smoker', and 'used to' against the present, for the owner", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-polarity-dream-"));
    tempDirs.push(dir);
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      dreamingProbe: () => Promise.resolve({ ...OPEN_WINDOW }),
      fetchImpl: () => Promise.reject(new Error("no network in this test")),
    });
    await daemon.start();
    try {
      const rpc = async (name: string, params: Record<string, unknown> = {}): Promise<unknown> =>
        daemon.getRegisteredRpcHandler(name)?.(params, { emitEvent: () => undefined });
      await rpc("dreaming.setEnabled", { enabled: true });
      const memory = daemon.getMemoryStore();
      if (!memory) throw new Error("expected the memory store");
      const near = (tilt: number): Float32Array => {
        const v = new Float32Array(8);
        const norm = Math.hypot(1, tilt);
        v[0] = 1 / norm;
        v[1] = tilt / norm;
        return v;
      };
      const vector = (id: string, v: Float32Array): void => {
        daemon
          .getStore()
          ?.run(
            "INSERT OR REPLACE INTO memory_vectors (id, kind, hash, vector) VALUES (?, 'passage', ?, ?)",
            id,
            `t-${id}`,
            packVector(v),
          );
      };
      const save = async (text: string, extra: Record<string, unknown> = {}): Promise<string> =>
        (await memory.save({ kind: "profile", text, source: "explicit", ...extra })).memory.id;

      // Close in meaning, opposite in fact.
      const smoker = await save("I am a smoker", { validFrom: "2026-10-01T09:00:00.000Z" });
      const nonSmoker = await save("I am a non-smoker", { validFrom: "2026-11-01T09:00:00.000Z" });
      vector(smoker, near(0));
      vector(nonSmoker, near(0.2));
      // The same slot and value, but the older one says it is over (Phase 3 supersession).
      const usedTo = await save("I used to drive a Volvo", {
        subject: "owner",
        field: "car",
        value: "Volvo",
        validFrom: "2026-09-01T09:00:00.000Z",
      });
      const drives = await save("I drive a Volvo", {
        subject: "owner",
        field: "car",
        value: "Volvo",
        validFrom: "2026-11-15T09:00:00.000Z",
      });

      const report = (await rpc("dreaming.run")) as DreamingReport;
      expect(report.ran).toBe(true);
      for (const id of [smoker, nonSmoker, usedTo, drives]) {
        expect(memory.get(id)?.validUntil ?? null, id).toBeNull();
      }
      const queued = report.reviewQueued.map((item) => [...item.ids].sort());
      expect(queued).toContainEqual([smoker, nonSmoker].sort());
      expect(queued).toContainEqual([drives, usedTo].sort());
    } finally {
      await daemon.stop();
    }
  });
});
