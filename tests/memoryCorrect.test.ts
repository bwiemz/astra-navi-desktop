import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Embedder } from "../src/core/embedder.ts";
import { isCleanAutoSurfaceMemory, MemoryStore, type SaveInput } from "../src/core/memory.ts";
import { Recall } from "../src/core/recall.ts";
import { HerStore } from "../src/core/store.ts";

const flatEmbedder = {
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map(() => new Float32Array([1, 0]));
  },
} as unknown as Embedder;

describe("MemoryStore.correct and held notes", () => {
  let dir: string;
  let db: HerStore;
  let memory: MemoryStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-correct-"));
    db = new HerStore(join(dir, "kept", "her.db"));
    memory = new MemoryStore(join(dir, "memory.json"), db);
  });

  afterEach(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const told = (text: string, extra: Partial<SaveInput> = {}): SaveInput => ({
    kind: "fact",
    text,
    provenanceClass: "owner_direct",
    source: "explicit",
    ...extra,
  });
  const gathered = (text: string, extra: Partial<SaveInput> = {}): SaveInput => ({
    kind: "fact",
    text,
    provenanceClass: "agent_inferred",
    source: "learned",
    ...extra,
  });

  it("replaces a gathered note with his word and keeps the old one restorable", async () => {
    const old = (await memory.save(gathered("Captain lives in Boston"))).memory;
    const result = await memory.correct(old.id, told("Captain lives in Denver"));
    if (result.outcome !== "replaced") throw new Error(`got ${result.outcome}`);
    expect(result.replacedId).toBe(old.id);
    const closed = memory.get(old.id);
    expect(closed?.validUntil).toBeTruthy();
    expect(closed?.setAside).toMatchObject({
      by: "conversation",
      how: "replaced_by_owner",
      causeId: result.memory.id,
    });
    expect((await memory.restoreSetAside(old.id)).restored).toBe(true);
    expect(memory.get(old.id)?.validUntil ?? null).toBeNull();
  });

  it("calls gathered replacing gathered superseded", async () => {
    const old = (await memory.save(gathered("Captain lives in Boston"))).memory;
    const result = await memory.correct(old.id, gathered("Captain lives in Denver"));
    expect(result.outcome).toBe("replaced");
    expect(memory.get(old.id)?.setAside?.how).toBe("superseded");
  });

  it("replaces a told note with a new told note", async () => {
    const old = (await memory.save(told("Captain lives in Boston"))).memory;
    const result = await memory.correct(old.id, told("Captain lives in Denver"));
    expect(result.outcome).toBe("replaced");
    expect(memory.get(old.id)?.setAside?.how).toBe("replaced_by_owner");
  });

  it("counts an explicit-source input with no class as told", async () => {
    const old = (await memory.save(gathered("Captain lives in Boston"))).memory;
    const result = await memory.correct(old.id, {
      kind: "fact",
      text: "Captain lives in Denver",
      source: "explicit",
    });
    expect(result.outcome).toBe("replaced");
    expect(memory.get(old.id)?.setAside?.how).toBe("replaced_by_owner");
  });

  async function heldCase(oldInput: SaveInput): Promise<{ oldId: string; heldId: string }> {
    const old = (await memory.save(oldInput)).memory;
    const result = await memory.correct(old.id, gathered("Captain lives in Denver"));
    if (result.outcome !== "held") throw new Error(`got ${result.outcome}`);
    expect(result.keptId).toBe(old.id);
    return { oldId: old.id, heldId: result.memory.id };
  }

  it("holds a guess that contradicts a told note", async () => {
    const { oldId, heldId } = await heldCase(told("Captain lives in Boston"));
    const kept = memory.get(oldId);
    const held = memory.get(heldId);
    expect(kept?.validUntil ?? null).toBeNull();
    expect(kept?.heldForReview).not.toBe(true);
    expect(held?.heldForReview).toBe(true);
    expect(kept?.reviewNeeded?.code).toBe("inferred_vs_owner");
    expect(held?.reviewNeeded?.code).toBe("inferred_vs_owner");
    expect(memory.snapshot()).toContain("Boston");
    expect(memory.snapshot()).not.toContain("Denver");
    expect(held && isCleanAutoSurfaceMemory(held)).toBe(false);
    expect(kept && isCleanAutoSurfaceMemory(kept)).toBe(true);
    const recall = new Recall(memory, flatEmbedder, db);
    const found = await recall.hybridSearch("Captain lives Denver");
    expect(found.results.some((r) => r.memory.id === heldId)).toBe(false);
  });

  it("counts a pinned gathered note as told", async () => {
    const { oldId, heldId } = await heldCase(gathered("Captain lives in Boston", { pinned: true }));
    expect(memory.get(oldId)?.validUntil ?? null).toBeNull();
    expect(memory.get(heldId)?.heldForReview).toBe(true);
  });

  describe("refusals", () => {
    it("refuses an unknown id", async () => {
      expect(await memory.correct("nope", told("Captain lives in Denver"))).toEqual({
        outcome: "refused",
        reason: "unknown",
      });
    });

    it("refuses an owner rule", async () => {
      const rule = await memory.addOwnerRule("Never delete my files", {
        actor: "human_owner",
        ownerConfirmed: true,
      });
      expect(await memory.correct(rule.id, told("Always delete my files"))).toEqual({
        outcome: "refused",
        reason: "owner_rule",
      });
    });

    it("refuses an untrusted or local-only note", async () => {
      const old = (
        await memory.save(
          told("Captain lives in Boston", { classification: "local-only", trust: "trusted" }),
        )
      ).memory;
      expect(await memory.correct(old.id, told("Captain lives in Denver"))).toEqual({
        outcome: "refused",
        reason: "untrusted",
      });
    });

    it("refuses a different kind", async () => {
      const old = (await memory.save(told("Captain lives in Boston"))).memory;
      const result = await memory.correct(old.id, {
        ...told("Captain lives in Denver"),
        kind: "preference",
      });
      expect(result).toEqual({ outcome: "refused", reason: "unrelated" });
    });

    it("refuses unrelated words unless the caller says they are related by meaning", async () => {
      const old = (await memory.save(told("Captain lives in Boston"))).memory;
      const input = told("Captain prefers dark mode");
      expect(await memory.correct(old.id, input)).toEqual({
        outcome: "refused",
        reason: "unrelated",
      });
      const result = await memory.correct(old.id, input, { relatedByMeaning: true });
      expect(result.outcome).toBe("replaced");
    });

    it("does not let the address alone make two notes related", async () => {
      const old = (await memory.save(told("Captain is tall"))).memory;
      expect(await memory.correct(old.id, told("Captain is sad"))).toEqual({
        outcome: "refused",
        reason: "unrelated",
      });
    });

    it("refuses identical text", async () => {
      const old = (await memory.save(told("Captain lives in Boston"))).memory;
      expect(await memory.correct(old.id, told("Captain lives in Boston"))).toEqual({
        outcome: "refused",
        reason: "same",
      });
    });
  });

  describe("settling a held guess", () => {
    it("keep on the held note shows it and sets the told note aside", async () => {
      const { oldId, heldId } = await heldCase(told("Captain lives in Boston"));
      const out = await memory.resolveReview(heldId, { choice: "keep" });
      expect(out.setAside).toEqual([oldId]);
      expect(memory.get(heldId)?.heldForReview).not.toBe(true);
      expect(memory.get(heldId)?.validUntil ?? null).toBeNull();
      expect(memory.get(oldId)?.setAside?.how).toBe("owner_kept_other");
      expect(memory.snapshot()).toContain("Denver");
    });

    it("both makes both visible", async () => {
      const { oldId, heldId } = await heldCase(told("Captain lives in Boston"));
      await memory.resolveReview(heldId, { choice: "both" });
      expect(memory.get(heldId)?.heldForReview).not.toBe(true);
      expect(memory.get(oldId)?.validUntil ?? null).toBeNull();
      const snap = memory.snapshot();
      expect(snap).toContain("Boston");
      expect(snap).toContain("Denver");
    });

    it("keep on the told note sets the held guess aside", async () => {
      const { oldId, heldId } = await heldCase(told("Captain lives in Boston"));
      const out = await memory.resolveReview(oldId, { choice: "keep" });
      expect(out.setAside).toEqual([heldId]);
      expect(memory.get(heldId)?.validUntil).toBeTruthy();
      expect(memory.get(oldId)?.validUntil ?? null).toBeNull();
    });
  });

  describe("protectedSlotHolder", () => {
    it("finds an active told or pinned note by subject and field", async () => {
      const a = (
        await memory.save(told("Captain lives in Boston", { subject: "Captain", field: "city" }))
      ).memory;
      const b = (
        await memory.save(
          gathered("Captain likes tea", { subject: "Captain", field: "drink", pinned: true }),
        )
      ).memory;
      expect(memory.protectedSlotHolder("captain", "city")?.id).toBe(a.id);
      expect(memory.protectedSlotHolder("Captain", "drink")?.id).toBe(b.id);
    });

    it("ignores gathered notes and closed ones", async () => {
      await memory.save(gathered("Captain lives in Boston", { subject: "Captain", field: "city" }));
      expect(memory.protectedSlotHolder("Captain", "city")).toBeUndefined();
      const t = (
        await memory.save(told("Captain owns a cat", { subject: "Captain", field: "pet" }))
      ).memory;
      await memory.invalidateFact(t.id);
      expect(memory.protectedSlotHolder("Captain", "pet")).toBeUndefined();
    });
  });
});
