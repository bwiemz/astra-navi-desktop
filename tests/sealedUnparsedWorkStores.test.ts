import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DURABLE_EXECUTION_SCHEMA_VERSION,
  DurableExecutionStore,
  type DurableJobRecord,
} from "../src/core/durableCheckpoints.ts";
import { MissionInboxStore } from "../src/core/missionInbox.ts";
import { OfflineCoordinator } from "../src/core/offlineCoordinator.ts";
import { ProjectWatchLedger } from "../src/core/projectWatchLedger.ts";
import { CompiledSkillStore, type CompiledSkill } from "../src/core/skillCompiler.ts";
import { asideCopies, expectKeptAsideOnce, sealedRig } from "./helpers/sealedAside.ts";

type Rig = Awaited<ReturnType<typeof sealedRig>>;

let rig: Rig;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  rig = await sealedRig();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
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

describe("offline outbox sealed file that won't parse", () => {
  const NAME = "offline-outbox.enc";
  const make = (): OfflineCoordinator =>
    new OfflineCoordinator({
      outboxFile: join(rig.dir, "offline-outbox.json"),
      encryptedStore: rig.enc,
    });
  const enqueue = (outbox: OfflineCoordinator, url: string): Promise<unknown> =>
    outbox.enqueueDeferredJob({ kind: "web_request", payload: { url } });
  const urls = async (outbox: OfflineCoordinator): Promise<unknown[]> =>
    (await outbox.listOutbox()).map((job) => job.payload["url"]);

  it.each(["{not json", '{"jobs":[]}'])(
    "offline outbox: a file that opens but won't parse is kept aside, and she starts empty (%s)",
    async (text) => {
      const original = await put(NAME, text);
      const outbox = make();
      expect(await urls(outbox)).toEqual([]);
      await enqueue(outbox, "https://example.invalid/one");
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(JSON.parse(liveText(NAME))).toHaveLength(1);
      await enqueue(outbox, "https://example.invalid/two");
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(JSON.parse(liveText(NAME))).toHaveLength(2);
    },
  );
  it("offline outbox: a file that parses is never set aside", async () => {
    const first = make();
    await enqueue(first, "https://example.invalid/kept");
    const again = make();
    expect(await urls(again)).toEqual(["https://example.invalid/kept"]);
    await enqueue(again, "https://example.invalid/more");
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(JSON.parse(liveText(NAME))).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("compiled skills sealed file that won't parse", () => {
  const NAME = "compiled-skills.enc";
  const at = "2026-12-10T12:00:00.000Z";
  const skill = (slug: string): CompiledSkill => ({
    id: slug,
    name: slug,
    slug,
    description: "Orders the usual",
    params: [],
    steps: [{ tool: "open_app", argsTemplate: { name: "Shop" }, capability: "apps" }],
    requiredCapabilities: ["apps"],
    status: "proposed",
    verifiedRuns: 0,
    createdAt: at,
    updatedAt: at,
    ratifiedAt: null,
    driftReason: null,
    sayings: [],
  });
  const make = (): CompiledSkillStore =>
    new CompiledSkillStore(join(rig.dir, "compiled-skills.json"), { encryptedStore: rig.enc });
  const slugs = (store: CompiledSkillStore): string[] => store.list().map((s) => s.slug);

  async function exercise(text: string): Promise<void> {
    const original = await put(NAME, text);
    const store = make();
    await store.load();
    expect(slugs(store)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[skillCompiler]"));
    await store.propose(skill("first-skill"));
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(JSON.parse(liveText(NAME)).skills).toHaveLength(1);
    await store.propose(skill("second-skill"));
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(JSON.parse(liveText(NAME)).skills).toHaveLength(2);
  }

  it.each(["{not json", '{"version":1,"skills":[{"slug":"Not A Slug"}]}'])(
    "compiled skills: a file that opens but won't parse is kept aside, and she starts empty (%s)",
    async (text) => {
      await exercise(text);
    },
  );
  it("compiled skills: a newer version is kept aside, not read as hers", async () => {
    await exercise(JSON.stringify({ version: 2, skills: [skill("future-skill")] }));
  });
  it("compiled skills: a file that parses is never set aside", async () => {
    const first = make();
    await first.load();
    await first.propose(skill("kept-skill"));
    const again = make();
    await again.load();
    expect(slugs(again)).toEqual(["kept-skill"]);
    await again.propose(skill("more-skill"));
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(JSON.parse(liveText(NAME)).skills).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("mission inbox sealed file that won't parse", () => {
  const NAME = "mission-inbox.enc";
  const make = (): MissionInboxStore =>
    new MissionInboxStore({ file: join(rig.dir, "mission-inbox.json"), encryptedStore: rig.enc });
  const task = (store: MissionInboxStore, taskId: string): Promise<unknown> =>
    store.upsertTask({ taskId, title: taskId, status: "running" });
  const ids = (store: MissionInboxStore): string[] =>
    store
      .snapshot()
      .items.map((item) => item.taskId)
      .sort();

  async function exercise(text: string): Promise<void> {
    const original = await put(NAME, text);
    const store = make();
    await store.load();
    expect(ids(store)).toEqual([]);
    await task(store, "task-one");
    await store.flush();
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(JSON.parse(liveText(NAME)).items).toHaveLength(1);
    await task(store, "task-two");
    await store.flush();
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(JSON.parse(liveText(NAME)).items).toHaveLength(2);
  }

  it.each(["{not json", '{"version":1,"items":"nope"}'])(
    "mission inbox: a file that opens but won't parse is kept aside, and she starts empty (%s)",
    async (text) => {
      await exercise(text);
    },
  );
  it("mission inbox: a newer version is kept aside, not read as hers", async () => {
    const seed = make();
    await task(seed, "task-future");
    await seed.flush();
    const valid = JSON.parse(liveText(NAME)) as Record<string, unknown>;
    // A cleared folder, so the seed's own save is not the copy under test.
    await rig.cleanup();
    rig = await sealedRig();
    await exercise(JSON.stringify({ ...valid, version: 2 }));
  });
  it("mission inbox: a file that parses is never set aside", async () => {
    const first = make();
    await task(first, "task-kept");
    await first.flush();
    const again = make();
    await again.load();
    expect(ids(again)).toEqual(["task-kept"]);
    await task(again, "task-more");
    await again.flush();
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(JSON.parse(liveText(NAME)).items).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("project watch ledger sealed file that won't parse", () => {
  const NAME = "project-watch-ledger.enc";
  const make = (): ProjectWatchLedger =>
    new ProjectWatchLedger(join(rig.dir, "project-watch-ledger.json"), {
      encryptedStore: rig.enc,
    });
  async function project(name: string): Promise<string> {
    const path = join(rig.dir, "work", name);
    await mkdir(path, { recursive: true });
    return path;
  }
  async function pick(ledger: ProjectWatchLedger, name: string): Promise<void> {
    const result = await ledger.selectProject({ canonicalPath: await project(name) });
    expect(result.ok).toBe(true);
  }

  async function exercise(text: string): Promise<void> {
    const original = await put(NAME, text);
    const ledger = make();
    expect((await ledger.load()).projects).toEqual([]);
    await pick(ledger, "alpha");
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(JSON.parse(liveText(NAME)).projects).toHaveLength(1);
    await pick(ledger, "beta");
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(JSON.parse(liveText(NAME)).projects).toHaveLength(2);
  }

  it.each(["{not json", "[1,2]"])(
    "project watch ledger: a file that opens but won't parse is kept aside, and she starts empty (%s)",
    async (text) => {
      await exercise(text);
    },
  );
  it("project watch ledger: a newer version is kept aside, not read as hers", async () => {
    await exercise(JSON.stringify({ version: 2, projects: [] }));
  });
  it("project watch ledger: a file that parses is never set aside", async () => {
    const first = make();
    await first.load();
    await pick(first, "alpha");
    const again = make();
    expect((await again.load()).projects).toHaveLength(1);
    await pick(again, "beta");
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(JSON.parse(liveText(NAME)).projects).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("durable execution sealed file that won't parse", () => {
  const NAME = "durable-execution.enc";
  const at = "2026-12-10T12:00:00.000Z";
  const job = (jobId: string): DurableJobRecord => ({
    jobId,
    missionId: "mission-q",
    kind: "analysis",
    payload: { task: "Pure idempotent work" },
    status: "queued",
    attempt: 0,
    idempotencyKey: `idem-${jobId}`,
    createdAt: at,
    updatedAt: at,
    verifiedOutcomes: [],
  });
  const make = (): DurableExecutionStore =>
    new DurableExecutionStore({
      statePath: join(rig.dir, "durable-execution.json"),
      encryptedStore: rig.enc,
    });
  const jobCount = (): number => Object.keys(JSON.parse(liveText(NAME)).jobs).length;

  it.each(["[1,2]", "null", "3"])(
    "durable execution: a file that opens but isn't a snapshot is kept aside, and she starts empty (%s)",
    async (text) => {
      const original = await put(NAME, text);
      const store = make();
      expect((await store.load()).jobs).toEqual({});
      await store.upsertJob(job("job-one"));
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(jobCount()).toBe(1);
      await store.upsertJob(job("job-two"));
      expectKeptAsideOnce(rig.dir, NAME, original);
      expect(jobCount()).toBe(2);
    },
  );
  it("durable execution: a newer version is kept aside, not read as hers", async () => {
    const seed = make();
    await seed.load();
    await seed.upsertJob(job("job-future"));
    const valid = JSON.parse(liveText(NAME)) as { schemaVersion: number };
    await rig.cleanup();
    rig = await sealedRig();
    const original = await put(
      NAME,
      JSON.stringify({ ...valid, schemaVersion: DURABLE_EXECUTION_SCHEMA_VERSION + 1 }),
    );
    const store = make();
    expect((await store.load()).jobs).toEqual({});
    await store.upsertJob(job("job-one"));
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(jobCount()).toBe(1);
    await store.upsertJob(job("job-two"));
    expectKeptAsideOnce(rig.dir, NAME, original);
    expect(jobCount()).toBe(2);
  });
  it("durable execution: bad JSON still refuses to load and copies nothing", async () => {
    await put(NAME, "{not json");
    const store = make();
    await expect(store.load()).rejects.toThrow(/corrupted/);
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
  });
  it("durable execution: a file that parses is never set aside", async () => {
    const first = make();
    await first.load();
    await first.upsertJob(job("job-kept"));
    const again = make();
    expect(Object.keys((await again.load()).jobs)).toEqual(["job-kept"]);
    await again.upsertJob(job("job-more"));
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(jobCount()).toBe(2);
    expect(warn).not.toHaveBeenCalled();
  });
});
