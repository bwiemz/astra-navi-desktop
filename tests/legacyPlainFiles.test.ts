import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { GameWatch } from "../src/core/gameWatch.ts";
import { StandingOrders } from "../src/core/standingOrders.ts";
import { HerStore } from "../src/core/store.ts";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function sealedStore(): Promise<{ dir: string; store: HerStore }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-legacy-plain-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
  const store = new HerStore(join(dir, "her.db"), { encryptedStore: enc });
  cleanups.push(() => {
    if (store.isOpen) store.close();
  });
  return { dir, store };
}

function games(file: string, store: HerStore): GameWatch {
  return new GameWatch({ file, store, look: () => Promise.resolve(null) });
}

function orders(file: string, store: HerStore): StandingOrders {
  return new StandingOrders(file, {
    store,
    read: () => Promise.resolve({ ok: true, text: "" }),
    onNews: () => undefined,
  });
}

describe("plain files an older version left, once her records are sealed", () => {
  it("drops a play log once it has been brought over", async () => {
    const { dir, store } = await sealedStore();
    const file = join(dir, "play-log.json");
    const startedAt = new Date(Date.now() - 3_600_000).toISOString();
    const endedAt = new Date(Date.now() - 1_800_000).toISOString();
    await writeFile(
      file,
      JSON.stringify({ version: 1, sessions: [{ game: "LegacyGame", startedAt, endedAt }] }),
    );
    const watch = games(file, store);
    await watch.start();
    await watch.stop();
    expect(watch.log().map((session) => session.game)).toEqual(["LegacyGame"]);
    expect(existsSync(file)).toBe(false);
  });

  it("keeps a damaged play log for the user to recover by hand", async () => {
    const { dir, store } = await sealedStore();
    const file = join(dir, "play-log.json");
    await writeFile(file, "{ damaged LegacyGame");
    const watch = games(file, store);
    await watch.start();
    await watch.stop();
    expect(await readFile(file, "utf8")).toBe("{ damaged LegacyGame");
    // Still kept on the next start, once it counts as brought over.
    const again = games(file, store);
    await again.start();
    await again.stop();
    expect(existsSync(file)).toBe(true);
  });

  it("keeps damaged standing orders, and drops well-formed ones of hers once brought over", async () => {
    const { dir, store } = await sealedStore();
    const file = join(dir, "standing-orders.json");
    await writeFile(file, "{ damaged LegacyOrder");
    const first = orders(file, store);
    await first.start();
    first.dispose();
    expect(await readFile(file, "utf8")).toBe("{ damaged LegacyOrder");

    // One that turns up after her data was sealed is not hers: left where it is, unread.
    const later = JSON.stringify({ version: 1, orders: [] });
    await writeFile(file, later);
    const second = orders(file, store);
    await second.start();
    second.dispose();
    expect(await readFile(file, "utf8")).toBe(later);

    // One that was there when her data was first sealed is hers, and goes once brought over.
    const older = await sealedStore();
    const olderFile = join(older.dir, "standing-orders.json");
    await writeFile(olderFile, JSON.stringify({ version: 1, orders: [] }));
    const third = orders(olderFile, older.store);
    await third.start();
    third.dispose();
    expect(existsSync(olderFile)).toBe(false);
  });
});
