import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { HerStore } from "../src/core/store.ts";

/**
 * An episode's `meta` holds several things at once (its mode, where it came from, until when it
 * held). Changing one of them reads the sealed object, changes that field and writes it back.
 * Two programs doing that to one episode at once must not lose either change: the read and the
 * write are one transaction, under the write lock.
 *
 * Two connections to one file in this process stand for the two programs: SQLite's locks belong
 * to a connection, not a process. The moment between one connection's read and its write is
 * made certain with a hook, so the other's change lands exactly there.
 */

const dirs: string[] = [];
const stores: HerStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function twoPrograms(): Promise<{
  file: string;
  enc: EncryptedStore;
  a: HerStore;
  b: HerStore;
}> {
  const dir = await mkdtemp(join(tmpdir(), "astra-episode-meta-"));
  dirs.push(dir);
  const file = join(dir, "her.db");
  const enc = new EncryptedStore({ dataDir: dir, passphrase: "episode-meta-not-a-secret" });
  const a = new HerStore(file, { encryptedStore: enc });
  const b = new HerStore(file, { encryptedStore: enc });
  stores.push(a, b);
  // The other program's write gives up at once instead of waiting on this thread.
  b.run("PRAGMA busy_timeout = 50");
  return { file, enc, a, b };
}

/** What a change reads before it writes: an episode's meta, or its context. */
const READS_META = (sql: string): boolean => sql === "SELECT id, meta FROM episodes WHERE id = ?";
const READS_CONTEXT = (sql: string): boolean =>
  sql.includes("FROM episode_contexts WHERE episode_id = ?");

/** Runs `meanwhile` right after `store` has run a query `read` picks, once. */
function between(
  store: HerStore,
  read: (sql: string) => boolean,
  meanwhile: () => void,
): { ran: () => boolean } {
  const one = store.one.bind(store);
  let ran = false;
  store.one = <Row>(sql: string, ...values: Parameters<HerStore["one"]>[1][]): Row | undefined => {
    const row = one<Row>(sql, ...values);
    if (!ran && read(sql)) {
      ran = true;
      meanwhile();
    }
    return row;
  };
  return { ran: () => ran };
}

describe("an episode's meta changed by two programs at once", () => {
  it("keeps both: one invalidates it while the other changes its mode", async () => {
    const { file, enc, a, b } = await twoPrograms();
    const here = new EpisodicGraph(a);
    const there = new EpisodicGraph(b);
    const id = here.recordEpisode({
      kind: "contextual_event",
      contextBucket: "coding|editor|morning",
      activeApp: "Editor",
      mode: "coding",
      summary: "Wrote the plan",
    });

    const changeMode = (): void => {
      there.updateEpisode(id, { mode: "focus", ownerConfirmed: true });
    };
    let refused: unknown = null;
    const hook = between(a, READS_META, () => {
      try {
        changeMode();
      } catch (error) {
        // Held off by the lock this program holds; it tries again once that is let go.
        refused = error;
      }
    });

    expect(here.invalidateEpisode(id, 99, "2026-12-01T12:00:00.000Z")).toBe(true);
    expect(hook.ran()).toBe(true);
    if (refused !== null) {
      expect(String(refused)).toMatch(/locked|busy/i);
      changeMode();
    }

    const reader = new HerStore(file, { encryptedStore: enc });
    stores.push(reader);
    const episode = new EpisodicGraph(reader).getEpisode(id);
    expect({
      mode: episode?.mode,
      provenanceClass: episode?.provenanceClass,
      validUntil: episode?.validUntil,
      invalidatedByEpisodeId: episode?.invalidatedByEpisodeId,
    }).toEqual({
      mode: "focus",
      provenanceClass: "owner_direct",
      validUntil: "2026-12-01T12:00:00.000Z",
      invalidatedByEpisodeId: 99,
    });
  });

  it("keeps both: each changes another part of its context", async () => {
    const { file, enc, a, b } = await twoPrograms();
    const here = new EpisodicGraph(a);
    const there = new EpisodicGraph(b);
    const id = here.recordEpisode({
      kind: "contextual_event",
      contextBucket: "coding|editor|morning",
      activeApp: "Editor",
      mode: "coding",
      summary: "Wrote the plan",
      context: { windowTitle: "plan.md", url: "https://example.invalid/old" },
    });

    const changeTitle = (): void => {
      there.updateEpisode(id, { context: { windowTitle: "plan-final.md" }, ownerConfirmed: true });
    };
    let refused: unknown = null;
    const hook = between(a, READS_CONTEXT, () => {
      try {
        changeTitle();
      } catch (error) {
        refused = error;
      }
    });

    here.updateEpisode(id, {
      context: { url: "https://example.invalid/new" },
      ownerConfirmed: true,
    });
    expect(hook.ran()).toBe(true);
    if (refused !== null) {
      expect(String(refused)).toMatch(/locked|busy/i);
      changeTitle();
    }

    const reader = new HerStore(file, { encryptedStore: enc });
    stores.push(reader);
    const episode = new EpisodicGraph(reader).getEpisode(id);
    expect(episode?.context).toMatchObject({
      windowTitle: "plan-final.md",
      url: "https://example.invalid/new",
    });
  });
});
