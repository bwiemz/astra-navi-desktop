/**
 * Her brain got ready while he is still about to speak: a sign of a coming message loads the
 * model that will answer it, and nothing else does.
 */
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { LocalEngine } from "../src/core/engine.ts";
import { BRAIN_MODELS } from "../src/core/models.ts";
import { PinnedDigestMismatchError } from "../src/core/pinnedDigest.ts";
import { excerpt } from "../src/core/standingOrders.ts";
import {
  createBrainWarmUp,
  hasRoomForModel,
  type BrainWarmUp,
  type BrainWarmUpDeps,
  type FreeMemory,
} from "../src/daemon/handlers/brainWarmUp.ts";

/** The looks at a file that are not answered yet. */
const looking = vi.hoisted(() => new Set<Promise<unknown>>());
vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const real = await importOriginal();
  const stat = ((...args: Parameters<typeof real.stat>) => {
    const look = real.stat(...args);
    looking.add(look);
    const answered = (): boolean => looking.delete(look);
    look.then(answered, answered);
    return look;
  }) as typeof real.stat;
  return { ...real, stat };
});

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
  localModelFile: ReturnType<typeof vi.fn<LocalEngine["localModelFile"]>>;
  notices: string[];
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
    free: { cardBytes: 14 * GB, cardTotalBytes: 16 * GB, ramBytes: 4 * GB },
    clock: 0,
    server: null,
    ...more,
  };
  const warm = vi.fn(async () => {
    world.inMemory = true;
    return true;
  });
  const prewarm = vi.fn(async () => {
    if (world.server) world.server.running = true;
    return { warmed: true, elapsedMs: 1 } as unknown;
  });
  const readFree = vi.fn(async () => world.free);
  const localModelFile = vi.fn<LocalEngine["localModelFile"]>(async () => world.file);
  const notices: string[] = [];
  const brain = createBrainWarmUp({
    getEngine: () => ({
      answersWithOwnModel: () => world.ownModel,
      isLocalModelLoadingOrLoaded: () => world.inMemory,
      localModelFile,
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
    showNotice: (text) => void notices.push(text),
    readFreeMemory: readFree,
    now: () => world.clock,
  });
  const signal = async (): Promise<void> => {
    brain.soon();
    // All it waits for besides these stand-ins is the size of the file.
    do {
      await Promise.allSettled(looking);
      await new Promise((resolve) => setImmediate(resolve));
    } while (looking.size > 0);
  };
  return { world, warm, prewarm, readFree, localModelFile, notices, brain, signal };
}

const room = (cardBytes: number | null, ramBytes: number): FreeMemory => ({
  cardBytes,
  cardTotalBytes: cardBytes,
  ramBytes,
});

describe("room for a model", () => {
  it("counts the card and the memory together, and leaves the PC some", () => {
    expect(hasRoomForModel(6 * GB, room(8 * GB, 0))).toBe(true);
    expect(hasRoomForModel(6 * GB, room(7 * GB, 0))).toBe(false);
    expect(hasRoomForModel(6 * GB, room(4 * GB, 6 * GB))).toBe(true);
    expect(hasRoomForModel(6 * GB, room(null, 8 * GB))).toBe(false);
    expect(hasRoomForModel(6 * GB, room(null, 10 * GB))).toBe(true);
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
      free: { cardBytes: 0, cardTotalBytes: 0, ramBytes: 0 },
    });
    await signal();
    expect(prewarm).toHaveBeenCalledTimes(1);
    expect(readFree).not.toHaveBeenCalled();
  });

  it("keeps a model that is in memory already from being put away, without weighing it again", async () => {
    const { warm, readFree, signal } = setup({
      inMemory: true,
      free: { cardBytes: 0, cardTotalBytes: 0, ramBytes: 0 },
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
    ["memory is short", { free: { cardBytes: 3 * GB, cardTotalBytes: 16 * GB, ramBytes: 5 * GB } }],
    ["the server cannot run", { server: { running: false, available: false } }],
    [
      "memory is short for the server",
      {
        server: { running: false, available: true },
        free: { cardBytes: 1 * GB, cardTotalBytes: 16 * GB, ramBytes: 4 * GB },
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

  it.each([
    [
      "the model in this process",
      { cardBytes: 14 * GB, cardTotalBytes: 16 * GB, ramBytes: 4 * GB },
    ],
    ["no card that can be asked", { cardBytes: null, cardTotalBytes: null, ramBytes: 16 * GB }],
  ])("weighs the file for the card as it is now: %s", async (_what, free) => {
    const { localModelFile, signal } = setup({ free });
    await signal();
    expect(localModelFile).toHaveBeenCalledWith(
      free.cardBytes === null ? null : { total: 16 * GB, free: 14 * GB },
    );
  });

  it("tells him when his model turned out not to be the right file and was removed", async () => {
    const said = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const wrongFile = new PinnedDigestMismatchError(
      BRAIN_MODELS.small.label,
      { sha256: "a".repeat(64) },
      "b".repeat(64),
      true,
    );
    const here = setup();
    here.warm.mockRejectedValueOnce(wrongFile);
    await here.signal();
    expect(here.notices).toEqual([
      `${BRAIN_MODELS.small.label} on this PC is not the file its publisher lists, so it was removed. Download it again to use it.`,
    ]);
    // Said whole: a notice is cut after so many characters.
    expect(excerpt(here.notices[0] ?? "")).toBe(here.notices[0]);
    expect(here.brain.hasBeenUsed()).toBe(false);

    const onServer = setup({ server: { running: false, available: true } });
    onServer.prewarm.mockRejectedValueOnce(wrongFile);
    await onServer.signal();
    expect(onServer.notices).toHaveLength(1);

    const other = setup();
    other.warm.mockRejectedValueOnce(new Error("no memory left"));
    await other.signal();
    expect(other.notices).toEqual([]);
    said.mockRestore();
  });
});

describe("whether her brain has been wanted since the start", () => {
  it("is so from his first message, which needs no sign", () => {
    const { brain, warm } = setup();
    expect(brain.hasBeenUsed()).toBe(false);
    brain.noteTurn();
    expect(brain.hasBeenUsed()).toBe(true);
    expect(warm).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<World>]>([
    ["the model in this process", {}],
    ["the managed server", { server: { running: false, available: true } }],
    ["a model awake already", { inMemory: true }],
  ])("is so from a sign that got it ready: %s", async (_what, more) => {
    const { brain, signal } = setup(more);
    await signal();
    expect(brain.hasBeenUsed()).toBe(true);
  });

  // What she tells by herself would otherwise load what the sign was just refused.
  it.each<[string, Partial<World>]>([
    ["a game runs", { game: true }],
    ["hands off", { blocked: true }],
    ["memory is short", { free: { cardBytes: 3 * GB, cardTotalBytes: 16 * GB, ramBytes: 5 * GB } }],
    [
      "memory is short for the server",
      {
        server: { running: false, available: true },
        free: { cardBytes: 3 * GB, cardTotalBytes: 16 * GB, ramBytes: 5 * GB },
      },
    ],
  ])("is not so from a sign that was refused: %s", async (_why, more) => {
    const { brain, signal } = setup(more);
    await signal();
    expect(brain.hasBeenUsed()).toBe(false);
  });

  it("takes the sign from another process of his", async () => {
    const { brain, warm } = setup();
    expect(brain.buildRpcHandlers()["chat.soon"]?.({}, {} as never)).toEqual({ ok: true });
    await vi.waitFor(() => expect(warm).toHaveBeenCalledTimes(1));
  });
});
