import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MCP_LOCKFILE_VERSION,
  McpLockfileStore,
  McpLockfileUnreadableError,
  mcpLockfilePath,
} from "../src/core/mcpLockfile.ts";
import {
  MissionBoard,
  planMission,
  type DurableMission,
  type MissionDeps,
} from "../src/core/missionPlan.ts";
import { ProactiveTuningEngine } from "../src/core/proactiveTuning.ts";
import { SdftEpochManager } from "../src/core/sdftEpochManager.ts";
import { asideCopies, expectKeptAsideOnce, sealedRig } from "./helpers/sealedAside.ts";

type Rig = Awaited<ReturnType<typeof sealedRig>>;

let rig: Rig;
beforeEach(async () => {
  rig = await sealedRig();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rig.cleanup();
});

function liveText(name: string): string {
  return rig.enc.readEncryptedSync(name).toString("utf8");
}
async function put(name: string, text: string): Promise<Buffer> {
  await rig.enc.writeEncrypted(name, text);
  return readFileSync(join(rig.dir, name));
}

describe("missions sealed file that won't parse", () => {
  const NAME = "missions.enc";
  const boards: MissionBoard[] = [];
  afterEach(async () => {
    await Promise.all(boards.splice(0).map((board) => board.dispose()));
  });

  const make = (): MissionBoard => {
    const deps: MissionDeps = {
      file: join(rig.dir, "missions.json"),
      encryptedStore: rig.enc,
      judge: () => Promise.resolve({ decision: "allow" }),
      fingerprint: (step) => `${step.where}:${step.command}`,
      run: () => Promise.resolve({ ok: true, output: "done", artifacts: [] }),
      ask: () => Promise.resolve({ allowed: true, by: { from: "pc" } }),
      tell: () => undefined,
      lookAgainMs: 20,
      retryAfterMs: 20,
    };
    const board = new MissionBoard(deps);
    boards.push(board);
    return board;
  };
  const mission = (title: string): DurableMission => {
    const made = planMission(
      { title, steps: [{ title: "Look", command: "echo hi" }] },
      [],
      new Date(),
    );
    if ("problem" in made) throw new Error(made.problem);
    return made.mission;
  };
  const addOne = async (board: MissionBoard, title: string): Promise<void> => {
    await board.add(mission(title));
    await board.whenSaved();
  };
  const titles = (): string[] =>
    (JSON.parse(liveText(NAME)) as { missions: DurableMission[] }).missions.map((m) => m.title);

  /** A valid missions file, as the board wrote it, with its version changed. */
  const written = async (version: number): Promise<string> => {
    const first = make();
    await first.load();
    await addOne(first, "Old");
    await first.dispose();
    const doc = JSON.parse(liveText(NAME)) as { version: number };
    doc.version = version;
    return JSON.stringify(doc);
  };

  it.each([
    ["bad json", "{not json"],
    ["missions not an array", '{"version":1,"missions":{}}'],
  ])(
    "missions: a file that opens but won't parse is kept aside, and she starts empty (%s)",
    async (_label, text) => {
      const original = await put(NAME, text);
      const board = make();
      await board.load();
      expect(board.list()).toEqual([]);
      await addOne(board, "One");
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(titles()).toEqual(["One"]);
      await addOne(board, "Two");
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(titles()).toEqual(["One", "Two"]);
    },
  );

  it("missions: a mission that cannot be read keeps the file aside, and the good ones stay", async () => {
    const good = mission("Good");
    good.state = "blocked";
    const original = await put(NAME, JSON.stringify({ version: 1, missions: ["junk", good] }));
    const board = make();
    await board.load();
    expect(board.list().map((m) => m.id)).toEqual([good.id]);
    await addOne(board, "One");
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(titles()).toContain("Good");
  });

  it("missions: a newer version is kept aside, not read as hers", async () => {
    const original = await put(NAME, await written(2));
    const board = make();
    await board.load();
    expect(board.list()).toEqual([]);
    await addOne(board, "One");
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(titles()).toEqual(["One"]);
    await addOne(board, "Two");
    expectKeptAsideOnce(rig.dir, NAME, original);
  });

  it("missions: a file that parses is never set aside", async () => {
    await put(NAME, await written(1));
    const board = make();
    await board.load();
    expect(board.list().map((m) => m.title)).toEqual(["Old"]);
    await addOne(board, "New");
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(titles()).toEqual(["Old", "New"]);
  });
});

describe("tool pins sealed file that won't parse", () => {
  const NAME = "mcp-tools.lock.enc";
  const make = (): McpLockfileStore =>
    new McpLockfileStore({ filePath: mcpLockfilePath(rig.dir), encryptedStore: rig.enc });
  const approve = (pins: McpLockfileStore, server: string): Promise<unknown> =>
    pins.approveServerTools(server, [
      { name: "search", description: "Searches.", inputSchema: { type: "object" } },
    ]);
  const servers = (): string[] =>
    Object.keys((JSON.parse(liveText(NAME)) as { servers: object }).servers);

  it("tool pins: a lockfile that opens but won't parse is kept aside when she starts the pins over", async () => {
    const original = await put(NAME, "{not json");
    const pins = make();
    await expect(pins.load()).rejects.toBeInstanceOf(McpLockfileUnreadableError);
    expect(await pins.resetUnreadable()).toEqual({ reset: true });
    expectKeptAsideOnce(rig.dir, NAME, original);
    await approve(pins, "one");
    expect(servers()).toEqual(["one"]);
    await approve(pins, "two");
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(servers()).toEqual(["one", "two"]);
  });

  it("tool pins: a newer version is kept aside, not read as hers", async () => {
    const first = make();
    await first.load();
    await approve(first, "old");
    const doc = JSON.parse(liveText(NAME)) as { version: number };
    doc.version = MCP_LOCKFILE_VERSION + 1;
    const original = await put(NAME, JSON.stringify(doc));
    const pins = make();
    await expect(pins.load()).rejects.toBeInstanceOf(McpLockfileUnreadableError);
    expect(await pins.resetUnreadable()).toEqual({ reset: true });
    expectKeptAsideOnce(rig.dir, NAME, original);
    await approve(pins, "one");
    expect(servers()).toEqual(["one"]);
    await approve(pins, "two");
    expectKeptAsideOnce(rig.dir, NAME, original);
  });

  it("tool pins: a file that parses is never set aside", async () => {
    const first = make();
    await first.load();
    await approve(first, "old");
    const pins = make();
    await pins.load();
    expect(await pins.resetUnreadable()).toEqual({ reset: false });
    await approve(pins, "new");
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(servers()).toEqual(["old", "new"]);
  });
});

describe("proactive tuning sealed file that won't parse", () => {
  const NAME = "proactive-rules.enc";
  const make = (): ProactiveTuningEngine =>
    new ProactiveTuningEngine({
      rulesFilePath: join(rig.dir, "proactive-rules.json"),
      encryptedStore: rig.enc,
    });
  const live = (): { version: number; rules: Record<string, { minConsecutiveCount: number }> } =>
    JSON.parse(liveText(NAME)) as never;
  const edit = async (engine: ProactiveTuningEngine, count: number): Promise<void> => {
    engine.setRule("build_result", { minConsecutiveCount: count });
    await engine.flush();
  };

  /** A valid rules file, as she wrote it, with its version changed. */
  const written = async (version: number): Promise<string> => {
    const first = make();
    await first.load();
    await edit(first, 7);
    const doc = live();
    doc.version = version;
    return JSON.stringify(doc);
  };

  it.each([
    ["bad json", "{not json"],
    ["wrong shape", '{"version":1,"rules":{}}'],
  ])(
    "proactive tuning: a file that opens but won't parse is kept aside, and she starts from the defaults (%s)",
    async (_label, text) => {
      const original = await put(NAME, text);
      const engine = make();
      // A file that is not JSON makes the load fail, as it does today; a wrong shape loads the defaults.
      await engine.load().catch(() => undefined);
      expect(engine.getRule("build_result").minConsecutiveCount).not.toBe(7);
      await edit(engine, 4);
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(live().rules["build_result"]?.minConsecutiveCount).toBe(4);
      await edit(engine, 5);
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(live().rules["build_result"]?.minConsecutiveCount).toBe(5);
    },
  );

  it("proactive tuning: a newer version is kept aside, not read as hers", async () => {
    const original = await put(NAME, await written(2));
    const engine = make();
    await engine.load();
    expect(engine.getRule("build_result").minConsecutiveCount).not.toBe(7);
    await edit(engine, 4);
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(live().version).toBe(1);
    await edit(engine, 5);
    expectKeptAsideOnce(rig.dir, NAME, original);
  });

  it("proactive tuning: a file that does not open stops her, and nothing is written over it", async () => {
    await put(NAME, JSON.stringify({ version: 1, rules: {} }));
    // One character of the ciphertext is changed, so it opens with no key.
    const path = join(rig.dir, NAME);
    const envelope = JSON.parse(readFileSync(path, "utf8")) as { ciphertext: string };
    envelope.ciphertext =
      (envelope.ciphertext[0] === "A" ? "B" : "A") + envelope.ciphertext.slice(1);
    writeFileSync(path, JSON.stringify(envelope));
    const original = readFileSync(path);
    const engine = make();
    // The sealed folder's own check refuses first, so neither the load nor a later save gets to write.
    await expect(engine.load()).rejects.toThrow(/damaged/);
    expect(() => engine.setRule("build_result", { minConsecutiveCount: 4 })).toThrow(/damaged/);
    expect(readFileSync(path).equals(original)).toBe(true);
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
  });

  it("proactive tuning: a file that parses is never set aside", async () => {
    await put(NAME, await written(1));
    const engine = make();
    await engine.load();
    expect(engine.getRule("build_result").minConsecutiveCount).toBe(7);
    await edit(engine, 4);
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(live().rules["build_result"]?.minConsecutiveCount).toBe(4);
  });
});

describe("sdft epoch registry sealed file that won't parse", () => {
  const NAME = "sdft-epochs.enc";
  const make = (): SdftEpochManager =>
    new SdftEpochManager({ rootDir: join(rig.dir, "sdft-epochs"), encryptedStore: rig.enc });
  const registry = (): { version: number; activeEpochId: string | null } =>
    JSON.parse(liveText(NAME)) as never;

  it.each([
    ["version 2", JSON.stringify({ version: 2, activeEpochId: "later", epochs: [] })],
    ["json null", "null"],
  ])(
    "sdft registry: a registry she cannot read as hers is kept aside, and she starts empty (%s)",
    async (_label, text) => {
      const original = await put(NAME, text);
      const mgr = make();
      expect((await mgr.rollback(null)).ok).toBe(true);
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(registry()).toMatchObject({ version: 1, activeEpochId: null });
      expect((await mgr.rollback(null)).ok).toBe(true);
      expectKeptAsideOnce(rig.dir, NAME, original);
    },
  );

  it.each([
    ["version 2", JSON.stringify({ version: 2, activeEpochId: "later", epochs: [] })],
    ["json null", "null"],
  ])(
    "sdft registry: a read-only look first does not stop it being kept aside (%s)",
    async (_label, text) => {
      await make().getPublicKeyPem();
      const original = await put(NAME, text);
      const mgr = make();
      expect(await mgr.listEpochs()).toEqual([]);
      expect((await mgr.rollback(null)).ok).toBe(true);
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(registry()).toMatchObject({ version: 1, activeEpochId: null });
      expect((await mgr.rollback(null)).ok).toBe(true);
      expectKeptAsideOnce(rig.dir, NAME, original);
    },
  );

  it("sdft registry: a registry that is not JSON still stops her, and nothing is written over it", async () => {
    const original = await put(NAME, "{not json");
    const mgr = make();
    await expect(mgr.rollback(null)).rejects.toThrow();
    expect(readFileSync(join(rig.dir, NAME)).equals(original)).toBe(true);
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
  });

  it("sdft registry: a file that parses is never set aside", async () => {
    await put(NAME, JSON.stringify({ version: 1, activeEpochId: null, epochs: [] }));
    const mgr = make();
    expect((await mgr.rollback(null)).ok).toBe(true);
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(registry()).toMatchObject({ version: 1, activeEpochId: null });
  });
});
