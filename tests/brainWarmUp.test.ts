/**
 * Her brain got ready while he is still about to speak: a sign of a coming message loads the
 * model that will answer it, and nothing else does.
 */
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createBrainWarmUp,
  hasRoomForModel,
  type BrainWarmUp,
  type BrainWarmUpDeps,
  type FreeMemory,
} from "../src/daemon/handlers/brainWarmUp.ts";

const GB = 1024 ** 3;
const MODEL_BYTES = 6 * GB;

let dir = "";
let brainFile = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-warm-"));
  brainFile = join(dir, "brain.gguf");
  // The right size, and no room taken on the disk.
  const file = await open(brainFile, "w");
  await file.truncate(MODEL_BYTES);
  await file.close();
});
afterAll(() => rm(dir, { recursive: true, force: true }));

interface World {
  ownModel: boolean;
  inMemory: boolean;
  file: string | null;
  turn: boolean;
  blocked: boolean;
  game: boolean;
  free: FreeMemory;
  clock: number;
  server: { running: boolean; available: boolean } | null;
}

function setup(more: Partial<World> = {}): {
  world: World;
  warm: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  prewarm: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
  readFree: ReturnType<typeof vi.fn<() => Promise<FreeMemory>>>;
  brain: BrainWarmUp;
  signal: () => Promise<void>;
} {
  const world: World = {
    ownModel: true,
    inMemory: false,
    file: brainFile,
    turn: false,
    blocked: false,
    game: false,
    free: { cardBytes: 14 * GB, ramBytes: 4 * GB },
    clock: 0,
    server: null,
    ...more,
  };
  const warm = vi.fn(async () => true);
  const prewarm = vi.fn(async () => ({ warmed: true, elapsedMs: 1 }) as unknown);
  const readFree = vi.fn(async () => world.free);
  const brain = createBrainWarmUp({
    getEngine: () => ({
      answersWithOwnModel: () => world.ownModel,
      isLocalModelLoadingOrLoaded: () => world.inMemory,
      localModelFile: () => world.file,
      warm,
    }),
    getServer: () =>
      world.server === null
        ? null
        : ({
            status: () => ({ ...world.server, modelPath: brainFile }),
            prewarmSlot0Prefix: prewarm,
          } as unknown as ReturnType<BrainWarmUpDeps["getServer"]>),
    isTurnActive: () => world.turn,
    isBlocked: () => world.blocked,
    isGameRunning: () => world.game,
    readFreeMemory: readFree,
    now: () => world.clock,
  });
  const signal = async (): Promise<void> => {
    brain.soon();
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { world, warm, prewarm, readFree, brain, signal };
}

describe("room for a model", () => {
  it("counts the card and the memory together, and leaves the PC some", () => {
    expect(hasRoomForModel(6 * GB, { cardBytes: 8 * GB, ramBytes: 0 })).toBe(true);
    expect(hasRoomForModel(6 * GB, { cardBytes: 7 * GB, ramBytes: 0 })).toBe(false);
    expect(hasRoomForModel(6 * GB, { cardBytes: 4 * GB, ramBytes: 6 * GB })).toBe(true);
    expect(hasRoomForModel(6 * GB, { cardBytes: null, ramBytes: 8 * GB })).toBe(false);
    expect(hasRoomForModel(6 * GB, { cardBytes: null, ramBytes: 10 * GB })).toBe(true);
  });
});

describe("a message that seems to be coming", () => {
  it("loads the model in this process", async () => {
    const { warm, signal } = setup();
    await signal();
    expect(warm).toHaveBeenCalledTimes(1);
  });

  it("starts the managed server instead, when that is what answers", async () => {
    const { warm, prewarm, signal } = setup({ server: { running: false, available: true } });
    await signal();
    expect(prewarm).toHaveBeenCalledTimes(1);
    expect(warm).not.toHaveBeenCalled();
  });

  it("asks a server that runs already without weighing the memory again", async () => {
    const { prewarm, readFree, signal } = setup({
      server: { running: true, available: true },
      free: { cardBytes: 0, ramBytes: 0 },
    });
    await signal();
    expect(prewarm).toHaveBeenCalledTimes(1);
    expect(readFree).not.toHaveBeenCalled();
  });

  it("keeps a model that is in memory already from being put away, without weighing it again", async () => {
    const { warm, readFree, signal } = setup({
      inMemory: true,
      free: { cardBytes: 0, ramBytes: 0 },
    });
    await signal();
    expect(warm).toHaveBeenCalledTimes(1);
    expect(readFree).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<World>]>([
    ["his hands-off switch is on, or her data is locked", { blocked: true }],
    ["a game runs", { game: true }],
    ["a reply is being written", { turn: true }],
    ["another model answers him", { ownModel: false }],
    ["no model is on the disk", { file: null }],
    ["memory is short", { free: { cardBytes: 3 * GB, ramBytes: 5 * GB } }],
    ["the server cannot run", { server: { running: false, available: false } }],
    [
      "memory is short for the server",
      {
        server: { running: false, available: true },
        free: { cardBytes: 1 * GB, ramBytes: 4 * GB },
      },
    ],
  ])("loads nothing when %s", async (_why, more) => {
    const { warm, prewarm, signal } = setup(more);
    await signal();
    expect(warm).not.toHaveBeenCalled();
    expect(prewarm).not.toHaveBeenCalled();
  });

  it("loads nothing when a game began while the memory was being read", async () => {
    const { world, warm, readFree, signal } = setup();
    readFree.mockImplementation(async () => {
      world.game = true;
      return world.free;
    });
    await signal();
    expect(warm).not.toHaveBeenCalled();
  });

  it("looks once for one message, and again for a later one", async () => {
    const { world, warm, signal } = setup();
    await signal();
    world.clock = 5_000;
    await signal();
    expect(warm).toHaveBeenCalledTimes(1);
    world.clock = 60_000;
    await signal();
    expect(warm).toHaveBeenCalledTimes(2);
  });

  it("keeps a failure to itself, and tries at the next sign", async () => {
    const said = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { world, warm, signal } = setup();
    warm.mockRejectedValueOnce(new Error("no memory left"));
    await signal();
    world.clock = 60_000;
    await signal();
    expect(warm).toHaveBeenCalledTimes(2);
    expect(said).toHaveBeenCalledTimes(1);
    said.mockRestore();
  });
});

describe("whether he has turned to her since the start", () => {
  it("is so from the first sign or message, and not before", async () => {
    const bySign = setup({ game: true });
    expect(bySign.brain.hasBeenUsed()).toBe(false);
    await bySign.signal();
    expect(bySign.brain.hasBeenUsed()).toBe(true);
    const byTurn = setup();
    byTurn.brain.noteTurn();
    expect(byTurn.brain.hasBeenUsed()).toBe(true);
    expect(byTurn.warm).not.toHaveBeenCalled();
  });

  it("takes the sign from another process of his", async () => {
    const { brain, warm } = setup();
    expect(brain.buildRpcHandlers()["chat.soon"]?.({}, {} as never)).toEqual({ ok: true });
    await vi.waitFor(() => expect(warm).toHaveBeenCalledTimes(1));
  });
});
