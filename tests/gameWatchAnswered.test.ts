import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GameWatch } from "../src/core/gameWatch.ts";

describe("GameWatch.answered", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "game-answered-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("answered() is false before the first look, true after one that answered, false after one that threw", async () => {
    let look: () => Promise<string | null> = () => Promise.resolve(null);
    const games = new GameWatch({ file: join(dir, "games.json"), look: () => look() });
    expect(games.answered()).toBe(false);
    await games.look();
    expect(games.answered()).toBe(true);
    look = () => Promise.reject(new Error("no card"));
    await games.look();
    expect(games.answered()).toBe(false);
    expect(games.current()).toBeNull();
  });

  it("a look still waiting on its detector leaves answered() as it was", async () => {
    let look: () => Promise<string | null> = () => Promise.resolve(null);
    const games = new GameWatch({ file: join(dir, "games.json"), look: () => look() });
    await games.look();
    look = () => new Promise<string | null>(() => undefined);
    void games.look();
    await Promise.resolve();
    expect(games.answered()).toBe(true);
  });
});
