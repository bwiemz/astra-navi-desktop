import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Embedder } from "../src/core/embedder.ts";
import {
  inferProvenanceClass,
  isCleanAutoSurfaceMemory,
  isProtectedNote,
  MemoryStore,
  SET_ASIDE_KEEP_DAYS,
  type SaveInput,
} from "../src/core/memory.ts";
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

    it("does not let the default Japanese address alone make two notes related (I5)", async () => {
      const old = (await memory.save(told("艦長は寿司"))).memory;
      expect(await memory.correct(old.id, told("艦長は東京"))).toEqual({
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

    it("keep on the held note makes it his, so the learned-fact cap cannot take it (Minor 3)", async () => {
      const old = (await memory.save(told("Captain lives in Boston"))).memory;
      const r = await memory.correct(
        old.id,
        gathered("Captain lives in Denver", {
          tags: ["learned"],
          reason: "I gathered this from what you said.",
        }),
      );
      if (r.outcome !== "held") throw new Error(`got ${r.outcome}`);
      await memory.resolveReview(r.memory.id, { choice: "keep" });
      const kept = memory.get(r.memory.id);
      if (!kept) throw new Error("kept note is gone");
      expect(inferProvenanceClass(kept)).toBe("owner_direct");
      expect(isProtectedNote(kept)).toBe(true);
      expect(kept.source).toBe("explicit");
      expect(kept.tags).not.toContain("learned");
      expect(kept.reason).not.toBe("I gathered this from what you said.");
      expect(memory.snapshot()).toMatch(/you told me[^\n]*Denver/);
    });

    it("keep on the told note leaves it as it was (Minor 3)", async () => {
      const { oldId } = await heldCase(told("Captain lives in Boston"));
      const before = memory.get(oldId);
      await memory.resolveReview(oldId, { choice: "keep" });
      expect(memory.get(oldId)?.source).toBe(before?.source);
      expect(memory.get(oldId)?.provenanceClass).toBe("owner_direct");
    });

    it("keep on a question that is not about a guess changes no tier (Minor 3)", async () => {
      const a = (await memory.save(gathered("Captain likes tea", { tags: ["learned"] }))).memory;
      const b = (await memory.save(gathered("Captain dislikes tea", { tags: ["learned"] }))).memory;
      await memory.flagForReview([a.id, b.id], "opposite_polarity");
      await memory.resolveReview(a.id, { choice: "keep" });
      expect(memory.get(a.id)?.provenanceClass).toBe("agent_inferred");
      expect(memory.get(a.id)?.tags).toContain("learned");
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

    it("an omitted namespace on either side matches any namespace (Task 6 regression)", async () => {
      const work = (
        await memory.save(
          told("Captain lives in Boston", { subject: "Captain", field: "city", namespace: "work" }),
        )
      ).memory;
      expect(memory.protectedSlotHolder("Captain", "city")?.id).toBe(work.id);
      expect(memory.protectedSlotHolder("Captain", "city", "work")?.id).toBe(work.id);
      expect(memory.protectedSlotHolder("Captain", "city", "home")).toBeUndefined();
      const plain = (
        await memory.save(told("Captain owns a cat", { subject: "Captain", field: "pet" }))
      ).memory;
      expect(memory.protectedSlotHolder("Captain", "pet", "work")?.id).toBe(plain.id);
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

describe("held notes and the existing store paths", () => {
  let dir: string;
  let db: HerStore;
  let memory: MemoryStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-held-"));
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
  const guess = (text: string, extra: Partial<SaveInput> = {}): SaveInput => ({
    kind: "fact",
    text,
    provenanceClass: "agent_inferred",
    source: "learned",
    ...extra,
  });

  async function setup(): Promise<{ oldId: string; heldId: string }> {
    const old = (await memory.save(told("Captain lives in Boston"))).memory;
    const r = await memory.correct(old.id, guess("Captain lives in Denver"));
    if (r.outcome !== "held") throw new Error(`got ${r.outcome}`);
    return { oldId: old.id, heldId: r.memory.id };
  }

  it("his same words through correct() confirm the held guess (C1)", async () => {
    const { oldId, heldId } = await setup();
    const r = await memory.correct(oldId, told("Captain lives in Denver"));
    if (r.outcome !== "replaced") throw new Error(`got ${r.outcome}`);
    expect(r.memory.id).toBe(heldId);
    expect(r.memory.heldForReview).not.toBe(true);
    expect(r.memory.provenanceClass).toBe("owner_direct");
    expect(r.memory.source).toBe("explicit");
    expect(r.memory.tags).not.toContain("learned");
    expect(r.memory.reason).toBeUndefined();
    expect(memory.get(oldId)?.validUntil).toBeTruthy();
    expect(memory.snapshot()).toContain("Denver");
    expect(memory.needingReview()).toHaveLength(0);
  });

  it("his same words through plain save() confirm the held guess (C1)", async () => {
    const { oldId, heldId } = await setup();
    const saved = await memory.save(told("Captain lives in Denver"));
    expect(saved.memory.id).toBe(heldId);
    expect(saved.memory.heldForReview).not.toBe(true);
    expect(saved.memory.provenanceClass).toBe("owner_direct");
    expect(memory.get(oldId)?.reviewNeeded).toBeUndefined();
    expect(memory.snapshot()).toContain("Denver");
  });

  it("an edit settles a held note (I2)", async () => {
    const { heldId } = await setup();
    await memory.resolveReview(heldId, { choice: "edit", text: "Captain lives in Austin" });
    expect(memory.get(heldId)?.heldForReview).not.toBe(true);
    expect(memory.snapshot()).toContain("Austin");
  });

  it("a held guess set aside comes back visible when restored (I3)", async () => {
    const { oldId, heldId } = await setup();
    await memory.resolveReview(oldId, { choice: "keep" });
    expect((await memory.restoreSetAside(heldId)).restored).toBe(true);
    expect(memory.get(heldId)?.heldForReview).not.toBe(true);
    expect(memory.snapshot()).toContain("Denver");
  });

  it("refuses to correct a held note (I4)", async () => {
    const { heldId } = await setup();
    expect(await memory.correct(heldId, guess("Captain lives in Denver now"))).toEqual({
      outcome: "refused",
      reason: "unknown",
    });
  });

  it("search() does not return a held note (I5)", async () => {
    const { oldId, heldId } = await setup();
    const ids = memory.search("Captain lives Denver Boston").map((m) => m.id);
    expect(ids).toContain(oldId);
    expect(ids).not.toContain(heldId);
  });

  it("same text is judged like save() does, before anything is saved (I6)", async () => {
    const old = (await memory.save(told("Captain lives in Boston"))).memory;
    const before = { ...memory.get(old.id) };
    expect(await memory.correct(old.id, guess("captain lives in Boston."))).toEqual({
      outcome: "refused",
      reason: "same",
    });
    expect(await memory.correct(old.id, told("captain lives in boston!", { tags: ["x"] }))).toEqual(
      { outcome: "refused", reason: "same" },
    );
    expect(memory.get(old.id)).toEqual(before);
    expect(memory.needingReview()).toHaveLength(0);
  });

  it("refuses a different namespace (I6)", async () => {
    const old = (await memory.save(told("Captain lives in Boston"))).memory;
    expect(
      await memory.correct(old.id, told("Captain lives in Denver", { namespace: "other" })),
    ).toEqual({ outcome: "refused", reason: "unrelated" });
  });

  it("holds an autonomous explicit input instead of replacing (R5b)", async () => {
    const old = (await memory.save(told("Captain lives in Boston"))).memory;
    const r = await memory.correct(old.id, {
      kind: "fact",
      text: "Captain lives in Denver",
      source: "explicit",
      autonomous: true,
    });
    expect(r.outcome).toBe("held");
    expect(memory.get(old.id)?.validUntil ?? null).toBeNull();
  });

  it("his words matching a visible gathered note make it his (R9)", async () => {
    const g = (
      await memory.save(
        guess("Captain likes green tea", { tags: ["learned"], reason: "Seen in chat" }),
      )
    ).memory;
    const saved = await memory.save(told("Captain likes green tea"));
    expect(saved.memory.id).toBe(g.id);
    expect(memory.all().filter((m) => m.text === g.text)).toHaveLength(1);
    expect(inferProvenanceClass(saved.memory)).toBe("owner_direct");
    expect(saved.memory.source).toBe("explicit");
    expect(saved.memory.tags).not.toContain("learned");
    expect(saved.memory.reason).toBeUndefined();
  });

  it("correct() onto a visible gathered note's words returns that note, now his (R9)", async () => {
    const other = (await memory.save(told("Captain likes coffee"))).memory;
    const g = (await memory.save(guess("Captain likes green tea", { tags: ["learned"] }))).memory;
    const r = await memory.correct(other.id, told("Captain likes green tea"));
    if (r.outcome !== "replaced") throw new Error(`got ${r.outcome}`);
    expect(r.memory.id).toBe(g.id);
    expect(inferProvenanceClass(r.memory)).toBe("owner_direct");
  });

  it("a gathered save matching a gathered note changes nothing (R9)", async () => {
    const g = (await memory.save(guess("Captain likes green tea", { tags: ["learned"] }))).memory;
    const again = await memory.save(guess("Captain likes green tea", { tags: ["learned"] }));
    expect(again.memory.id).toBe(g.id);
    expect(inferProvenanceClass(again.memory)).toBe("agent_inferred");
    expect(again.memory.source).toBe("learned");
    expect(again.memory.tags).toContain("learned");
  });
});

describe("history", () => {
  let dir: string;
  let db: HerStore;
  let memory: MemoryStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-history-"));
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
  const guess = (text: string, extra: Partial<SaveInput> = {}): SaveInput => ({
    kind: "fact",
    text,
    provenanceClass: "agent_inferred",
    source: "learned",
    ...extra,
  });

  it("an edit keeps the id, and keeps the old version as a set-aside copy", async () => {
    const note = (await memory.save(guess("Captain lives in Boston", { tags: ["home"] }))).memory;
    const updated = await memory.update(note.id, "Captain lives in Denver");
    expect(updated?.id).toBe(note.id);
    expect(updated?.text).toBe("Captain lives in Denver");
    const copies = memory.allHistory().filter((m) => m.text === "Captain lives in Boston");
    expect(copies).toHaveLength(1);
    const copy = copies[0];
    expect(copy?.id).not.toBe(note.id);
    expect(copy?.validUntil).toBeTruthy();
    expect(copy?.setAside).toMatchObject({ by: "owner_edit", how: "edited", causeId: note.id });
    // The copy is the note as it was: still her reading, with its tags and creation time.
    expect(copy?.provenanceClass).toBe("agent_inferred");
    expect(copy?.source).toBe("learned");
    expect(copy?.tags).toContain("home");
    expect(copy?.createdAt).toBe(note.createdAt);
    expect(memory.snapshot()).not.toContain("Boston");
  });

  it("an edit that changes no words adds no copy", async () => {
    const note = (await memory.save(told("Captain lives in Boston"))).memory;
    const before = memory.allHistory().length;
    await memory.update(note.id, "Captain lives in Boston", { kind: "fact" });
    expect(memory.allHistory()).toHaveLength(before);
  });

  it("the copy is forgotten after SET_ASIDE_KEEP_DAYS", async () => {
    const note = (await memory.save(told("Captain lives in Boston"))).memory;
    await memory.update(note.id, "Captain lives in Denver");
    const copy = memory.allHistory().find((m) => m.text === "Captain lives in Boston");
    if (!copy) throw new Error("no copy");
    const soon = new Date(Date.now() + (SET_ASIDE_KEEP_DAYS - 1) * 86_400_000);
    expect(await memory.purgeExpiredSetAside(soon)).toEqual([]);
    const later = new Date(Date.now() + (SET_ASIDE_KEEP_DAYS + 1) * 86_400_000);
    expect(await memory.purgeExpiredSetAside(later)).toEqual([copy.id]);
    expect(memory.get(copy.id)).toBeUndefined();
    expect(memory.get(note.id)?.text).toBe("Captain lives in Denver");
  });

  async function chain(): Promise<{ mia: string; mira: string; mina: string }> {
    const mia = (await memory.save(told("Captain's cat is Mia"))).memory;
    const a = await memory.correct(mia.id, told("Captain's cat is Mira"));
    if (a.outcome !== "replaced") throw new Error(`got ${a.outcome}`);
    const b = await memory.correct(a.memory.id, told("Captain's cat is Mina"));
    if (b.outcome !== "replaced") throw new Error(`got ${b.outcome}`);
    return { mia: mia.id, mira: a.memory.id, mina: b.memory.id };
  }

  it("forget takes the whole correction chain with it", async () => {
    const { mia, mira, mina } = await chain();
    expect(await memory.forget(mina)).toBe(true);
    for (const id of [mia, mira, mina]) expect(memory.get(id)).toBeUndefined();
  });

  it("forgetIds takes the whole correction chain with it", async () => {
    const { mia, mira, mina } = await chain();
    await memory.forgetIds([mina]);
    for (const id of [mia, mira, mina]) expect(memory.get(id)).toBeUndefined();
  });

  it("forgetting a note leaves unrelated set-aside notes alone", async () => {
    const { mia } = await chain();
    const other = (await memory.save(told("Captain likes tea"))).memory;
    await memory.forget(other.id);
    expect(memory.get(mia)).toBeDefined();
  });

  it("forgetting a dreaming survivor forgets the duplicates merged into it", async () => {
    const survivor = (await memory.save(told("Captain likes green tea"))).memory;
    const dup = (await memory.save(told("Captain enjoys green tea a lot"))).memory;
    await memory.invalidateFact(dup.id, {
      setAside: { by: "dreaming", how: "merged", causeId: survivor.id },
    });
    await memory.forget(survivor.id);
    expect(memory.get(dup.id)).toBeUndefined();
  });

  it("a held guess whose told note is forgotten comes back, still her reading", async () => {
    const old = (await memory.save(told("Captain lives in Boston"))).memory;
    const r = await memory.correct(old.id, guess("Captain lives in Denver"));
    if (r.outcome !== "held") throw new Error(`got ${r.outcome}`);
    expect(memory.snapshot()).not.toContain("Denver");
    await memory.forget(old.id);
    const back = memory.get(r.memory.id);
    expect(back?.heldForReview).not.toBe(true);
    expect(back?.reviewNeeded).toBeUndefined();
    expect(inferProvenanceClass(back as NonNullable<typeof back>)).toBe("agent_inferred");
    expect(memory.snapshot()).toContain("Denver");
  });

  it("a held guess whose told note is forgotten through forgetIds comes back", async () => {
    const old = (await memory.save(told("Captain lives in Boston"))).memory;
    const r = await memory.correct(old.id, guess("Captain lives in Denver"));
    if (r.outcome !== "held") throw new Error(`got ${r.outcome}`);
    await memory.forgetIds([old.id]);
    expect(memory.get(r.memory.id)?.heldForReview).not.toBe(true);
  });

  async function heldGuess(): Promise<{ toldId: string; guessId: string }> {
    const old = (await memory.save(told("Captain lives in Boston"))).memory;
    const r = await memory.correct(old.id, guess("Captain lives in Denver"));
    if (r.outcome !== "held") throw new Error(`got ${r.outcome}`);
    return { toldId: old.id, guessId: r.memory.id };
  }

  /** The guess is still held, and he is asked about it against `toldId` and nothing else. */
  function expectHeldAgainst(guessId: string, toldId: string, closedIds: string[] = []): void {
    const guess = memory.get(guessId);
    expect(guess?.heldForReview).toBe(true);
    expect(guess?.reviewNeeded?.code).toBe("inferred_vs_owner");
    expect(guess?.reviewNeeded?.conflictsWith).toEqual([toldId]);
    expect(memory.get(toldId)?.reviewNeeded?.conflictsWith).toContain(guessId);
    for (const id of closedIds) {
      expect(memory.get(id)?.reviewNeeded?.conflictsWith ?? []).not.toContain(guessId);
    }
    expect(memory.snapshot()).not.toContain("Denver");
    const listed = memory.needingReview().find((r) => r.memory.id === guessId);
    expect(listed?.conflictsWith.map((m) => m.id)).toEqual([toldId]);
  }

  it("editing the told note keeps the guess held, flagged against the edited note (R22)", async () => {
    const { toldId, guessId } = await heldGuess();
    await memory.update(toldId, "Captain lives in Austin");
    expectHeldAgainst(guessId, toldId);
    expect(memory.snapshot()).toContain("Austin");
  });

  it("correcting the told note moves the held guess onto the correction (R22)", async () => {
    const { toldId, guessId } = await heldGuess();
    const r = await memory.correct(toldId, told("Captain lives in Austin"));
    if (r.outcome !== "replaced") throw new Error(`got ${r.outcome}`);
    expectHeldAgainst(guessId, r.memory.id, [toldId]);
    expect(memory.snapshot()).toContain("Austin");
  });

  it("a chain of his corrections carries the held guess to the newest one (R22)", async () => {
    const { toldId, guessId } = await heldGuess();
    const b = await memory.correct(toldId, told("Captain lives in Austin"));
    if (b.outcome !== "replaced") throw new Error(`got ${b.outcome}`);
    expectHeldAgainst(guessId, b.memory.id, [toldId]);
    const c = await memory.correct(b.memory.id, told("Captain lives in Chicago"));
    if (c.outcome !== "replaced") throw new Error(`got ${c.outcome}`);
    expectHeldAgainst(guessId, c.memory.id, [toldId, b.memory.id]);
    // Forgetting the newest takes the whole chain: nothing of his is left to wait on.
    await memory.forget(c.memory.id);
    for (const id of [toldId, b.memory.id, c.memory.id]) expect(memory.get(id)).toBeUndefined();
    expect(memory.get(guessId)?.heldForReview).not.toBe(true);
    expect(memory.snapshot()).toContain("Denver");
  });

  it("a dreaming merge of the told note moves the held guess onto the survivor (R22)", async () => {
    const { toldId, guessId } = await heldGuess();
    const survivor = (await memory.save(told("Captain resides in Boston"))).memory;
    // What the dreamer's merge does to the note it folds into another.
    await memory.invalidateFact(toldId, {
      setAside: { by: "dreaming", how: "merged", causeId: survivor.id },
    });
    expectHeldAgainst(guessId, survivor.id, [toldId]);
  });

  it("a told note closed with nothing in its place lets the held guess back (R22)", async () => {
    const { toldId, guessId } = await heldGuess();
    await memory.invalidateFact(toldId);
    const back = memory.get(guessId);
    expect(back?.heldForReview).not.toBe(true);
    expect(back?.reviewNeeded).toBeUndefined();
    expect(inferProvenanceClass(back as NonNullable<typeof back>)).toBe("agent_inferred");
    expect(memory.snapshot()).toContain("Denver");
  });

  it("a told note whose replacement is gone lets the held guess back (R22)", async () => {
    const { toldId, guessId } = await heldGuess();
    const other = (await memory.save(told("Captain resides in Boston"))).memory;
    await memory.invalidateFact(other.id);
    await memory.invalidateFact(toldId, {
      setAside: { by: "dreaming", how: "merged", causeId: other.id },
    });
    expect(memory.get(guessId)?.heldForReview).not.toBe(true);
  });

  describe("taking back the notes made since a time (I3)", () => {
    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

    it("brings back a note a correction set aside, as it was, and drops the correction", async () => {
      const mia = (await memory.save(told("Captain's cat is Mia"))).memory;
      const before = { ...memory.get(mia.id) };
      await tick();
      const since = new Date().toISOString();
      const r = await memory.correct(mia.id, told("Captain's cat is Mira"));
      if (r.outcome !== "replaced") throw new Error(`got ${r.outcome}`);
      expect(memory.get(mia.id)?.setAside?.by).toBe("conversation");
      expect(await memory.forgetCreatedSince(since)).toEqual([r.memory.id]);
      expect(memory.get(r.memory.id)).toBeUndefined();
      const back = memory.get(mia.id);
      expect(back?.validUntil ?? null).toBeNull();
      expect(back?.setAside).toBeUndefined();
      expect(back?.updatedAt).toBe(before.updatedAt);
      expect(back?.reviewDismissed).toBeUndefined();
      expect(memory.snapshot()).toContain("Mia");
    });

    it("leaves a note set aside before the window alone", async () => {
      const mia = (await memory.save(told("Captain's cat is Mia"))).memory;
      const r = await memory.correct(mia.id, told("Captain's cat is Mira"));
      if (r.outcome !== "replaced") throw new Error(`got ${r.outcome}`);
      await tick();
      const since = new Date().toISOString();
      await memory.save(told("Captain likes tea"));
      await memory.forgetCreatedSince(since);
      expect(memory.get(mia.id)?.validUntil).toBeTruthy();
      expect(memory.get(r.memory.id)?.validUntil ?? null).toBeNull();
    });

    it("a guess held against the corrected note waits on the restored note again", async () => {
      const { toldId, guessId } = await heldGuess();
      await tick();
      const since = new Date().toISOString();
      const r = await memory.correct(toldId, told("Captain lives in Austin"));
      if (r.outcome !== "replaced") throw new Error(`got ${r.outcome}`);
      expectHeldAgainst(guessId, r.memory.id, [toldId]);
      await memory.forgetCreatedSince(since);
      expect(memory.get(r.memory.id)).toBeUndefined();
      expect(memory.get(toldId)?.validUntil ?? null).toBeNull();
      expectHeldAgainst(guessId, toldId);
    });

    /** A take-back that brings Mia back, with the correction to Mira as the note it drops. */
    async function correctedSince(): Promise<{ since: string; miaId: string; miraId: string }> {
      const mia = (await memory.save(told("Captain's cat is Mia"))).memory;
      await tick();
      const since = new Date().toISOString();
      const r = await memory.correct(mia.id, told("Captain's cat is Mira"));
      if (r.outcome !== "replaced") throw new Error(`got ${r.outcome}`);
      return { since, miaId: mia.id, miraId: r.memory.id };
    }

    async function reloaded(): Promise<MemoryStore> {
      const fresh = new MemoryStore(join(dir, "memory.json"));
      await fresh.load();
      return fresh;
    }

    it("a save started during a take-back that restores a note survives (R24)", async () => {
      const { since, miaId } = await correctedSince();
      const takingBack = memory.forgetCreatedSince(since);
      const saving = memory.save(told("Captain likes tea"));
      const [, saved] = await Promise.all([takingBack, saving]);
      expect(memory.get(saved.memory.id)?.text).toBe("Captain likes tea");
      expect(memory.get(miaId)?.validUntil ?? null).toBeNull();
      expect((await reloaded()).get(saved.memory.id)?.text).toBe("Captain likes tea");
    });

    it("a forget started during a take-back that restores a note stays forgotten (R24)", async () => {
      const tea = (await memory.save(told("Captain likes tea"))).memory;
      const { since, miaId } = await correctedSince();
      const takingBack = memory.forgetCreatedSince(since);
      const forgetting = memory.forget(tea.id);
      await Promise.all([takingBack, forgetting]);
      expect(memory.get(tea.id)).toBeUndefined();
      expect(memory.get(miaId)?.validUntil ?? null).toBeNull();
      expect((await reloaded()).get(tea.id)).toBeUndefined();
    });

    it("every state a take-back writes has the restored note back only with the drop (R24)", async () => {
      const { since, miaId, miraId } = await correctedSince();
      const store = memory as unknown as { persist(): Promise<void> };
      const realPersist = store.persist.bind(memory);
      const written: { miaStanding: boolean; miraKept: boolean }[] = [];
      vi.spyOn(store, "persist").mockImplementation(() => {
        written.push({
          miaStanding: (memory.get(miaId)?.validUntil ?? null) === null,
          miraKept: memory.get(miraId) !== undefined,
        });
        return realPersist();
      });
      await memory.forgetCreatedSince(since);
      expect(written.length).toBeGreaterThan(0);
      expect(written.filter((w) => w.miaStanding && w.miraKept)).toEqual([]);
      const fresh = await reloaded();
      expect(fresh.get(miaId)?.validUntil ?? null).toBeNull();
      expect(fresh.get(miaId)?.setAside).toBeUndefined();
      expect(fresh.get(miraId)).toBeUndefined();
    });
  });

  it("a sweep of orphaned holds cannot release a guess while it is being held", async () => {
    const old = (await memory.save(told("Captain lives in Boston"))).memory;
    const realFlag = memory.flagForReview.bind(memory);
    let heldDuringSweep: boolean | undefined;
    vi.spyOn(memory, "flagForReview").mockImplementation(async (ids, code) => {
      // The gap: the guess is saved held, its review marks are not on file yet.
      await (memory as unknown as { releaseOrphanedHolds(): Promise<void> }).releaseOrphanedHolds();
      const id = ids[1];
      heldDuringSweep = id === undefined ? undefined : memory.get(id)?.heldForReview;
      return realFlag(ids, code);
    });
    const held = await memory.holdConflictingGuess(guess("Captain lives in Denver"), old.id);
    expect(heldDuringSweep).toBe(true);
    expect(memory.get(held.id)?.heldForReview).toBe(true);
    expect(memory.snapshot()).not.toContain("Denver");
  });
});
