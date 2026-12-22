/**
 * Self-repair is opt-in at the daemon (R5), like turn budgets: a daemon built without
 * `selfRepair` registers no host, runs no poll and writes no journal. Only the real app and the
 * CLI's serving daemon pass it; the CLI's one-shot daemon, which ends with its one reply, does not.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepairJournal } from "../src/core/selfRepair/journal.ts";
import { RepairSupervisor } from "../src/core/selfRepair/supervisor.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const ROOT = process.cwd();
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
  vi.restoreAllMocks();
});

async function startDaemon(
  options: ConstructorParameters<typeof AstraDaemon>[0] = {},
): Promise<{ daemon: AstraDaemon; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-self-repair-wiring-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...options,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  return { daemon, dir };
}

const repairFiles = (dir: string): string[] => readdirSync(dir).filter((n) => /^repairs/.test(n));

describe("self-repair is opt-in at the daemon", () => {
  it("a daemon built without selfRepair registers no host, runs no poll and writes no journal", async () => {
    const polling = vi.spyOn(RepairSupervisor.prototype, "startPolling");
    const { daemon, dir } = await startDaemon();
    expect(Object.keys((await daemon.health()).subsystems)).not.toContain("self-repair");
    expect(daemon.getRegisteredRpcHandler("repair.list")).toBeUndefined();
    await daemon.stop();
    expect(polling).not.toHaveBeenCalled();
    expect(repairFiles(dir)).toEqual([]);
  });

  it("selfRepair: { enabled: false } is the same as leaving it out", async () => {
    const { daemon, dir } = await startDaemon({ selfRepair: { enabled: false } });
    expect(daemon.getRegisteredRpcHandler("repair.list")).toBeUndefined();
    await daemon.stop();
    expect(repairFiles(dir)).toEqual([]);
  });

  it("with selfRepair: {}, the host starts sealed, answers repair.list, and stop() saves host-stop", async () => {
    const order: string[] = [];
    const seal = RepairJournal.prototype.useEncryptedStore;
    vi.spyOn(RepairJournal.prototype, "useEncryptedStore").mockImplementation(function (
      this: RepairJournal,
      enc,
    ) {
      order.push("seal");
      return seal.call(this, enc);
    });
    const append = RepairJournal.prototype.append;
    vi.spyOn(RepairJournal.prototype, "append").mockImplementation(function (
      this: RepairJournal,
      record,
    ) {
      order.push(record.t);
      return append.call(this, record);
    });
    const whenSaved = RepairJournal.prototype.whenSaved;
    vi.spyOn(RepairJournal.prototype, "whenSaved").mockImplementation(async function (
      this: RepairJournal,
    ) {
      await whenSaved.call(this);
      order.push("saved");
    });
    const polling = vi.spyOn(RepairSupervisor.prototype, "startPolling");

    const { daemon, dir } = await startDaemon({ selfRepair: {} });
    const health = await daemon.health();
    expect(health.subsystems["self-repair"]).toMatchObject({ ok: true });
    expect(polling).toHaveBeenCalledWith(60_000);
    const list = daemon.getRegisteredRpcHandler("repair.list");
    expect(list).toBeDefined();
    expect(await list?.({}, {} as never)).toEqual({
      jobs: [],
      enabled: true,
      safeMode: false,
      maxAttempts: expect.any(Number),
    });
    expect(order.slice(0, 2)).toEqual(["seal", "host-start"]);

    await daemon.stop();
    order.push("stopped");
    expect(order.indexOf("host-stop")).toBeGreaterThan(order.indexOf("host-start"));
    expect(order.lastIndexOf("saved")).toBeGreaterThan(order.indexOf("host-stop"));
    expect(order.at(-1)).toBe("stopped");
    // Sealed from the first record: no plain journal ever reached the disk.
    expect(existsSync(join(dir, "repairs.jsonl"))).toBe(false);
    expect(existsSync(join(dir, "repairs.enc"))).toBe(true);
  });
});

describe("the daemon's deliver routes on a report's part", () => {
  it("a report about her brain or voice is shown with a caution, never told through her", async () => {
    const { daemon } = await startDaemon();
    const initiative = daemon.getInitiative();
    const brain = daemon.getBrain();
    if (!initiative || !brain) throw new Error("no Initiative or Brain");
    const engine = daemon.getEngine() as unknown as { isDownloaded: () => Promise<boolean> };
    // A downloaded brain: today's deliver would announce through it.
    engine.isDownloaded = () => Promise.resolve(true);
    const announce = vi.spyOn(brain, "announce").mockImplementation(() => undefined);
    const shown: string[] = [];
    daemon.getUiBridge().onShowNotice = (text) => shown.push(text);
    const cautions: string[] = [];
    const told = new Promise<void>((resolve) => {
      daemon.getUiBridge().onBrainEvent = (event) => {
        if (event.type !== "caution") return;
        cautions.push(event.message);
        resolve();
      };
    });
    initiative.raise({
      kind: "alert",
      key: "repair:voice:desktop",
      target: "voice:desktop",
      text: "I couldn't get my voice in the desktop app working again.",
      plain: "I couldn't get my voice in the desktop app working again.",
      requested: false,
    });
    await told;
    expect(announce).not.toHaveBeenCalled();
    expect(shown).toEqual(["I couldn't get my voice in the desktop app working again."]);
    expect(cautions).toEqual(["I couldn't get my voice in the desktop app working again."]);
  });
});

/** The text of the one `new AstraDaemon({...})` call that opens as `opening` says. */
function callAt(file: string, opening: RegExp): string {
  const src = readFileSync(join(ROOT, file), "utf8");
  const start = src.search(opening);
  if (start < 0) throw new Error(`${file} has no ${String(opening)}`);
  let depth = 0;
  for (let i = src.indexOf("(", start); i < src.length; i += 1) {
    if (src[i] === "(") depth += 1;
    if (src[i] === ")") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`${file}: unbalanced call at ${String(opening)}`);
}

describe("which production sites pass selfRepair", () => {
  it("the app's embedded daemon, with its notification and repair-change hooks", () => {
    expect(callAt("src/main/index.ts", /new AstraDaemon\(\{\s*appRoot/)).toMatch(
      /selfRepair:\s*\{ notify: notifyOnly, onChanged: repairChanged \}/,
    );
  });

  it("the CLI's serving daemon, whose reports go to the phone while no desktop is attached", () => {
    expect(callAt("src/cli/index.ts", /new AstraDaemon\(\{\s*serveIpcWhileLocked/)).toMatch(
      /selfRepair:\s*\{ phoneWhenNoDesktop: true \}/,
    );
  });

  it("not the CLI's one-shot daemon", () => {
    const call = callAt("src/cli/index/helpers.ts", /new AstraDaemon\(\{\s*startIpcServer: false/);
    expect(call).toMatch(/skipBackgroundTimers: true/);
    expect(call).not.toMatch(/selfRepair/);
  });

  it("no other daemon in the CLI or the app", () => {
    const sites = (file: string): number => {
      const siblingDir = join(ROOT, file.replace(/\.ts$/, ""));
      const files = [
        file,
        ...(existsSync(siblingDir)
          ? readdirSync(siblingDir)
              .filter((name) => name.endsWith(".ts"))
              .map((name) => `${file.replace(/\.ts$/, "")}/${name}`)
          : []),
      ];
      return files.reduce(
        (sum, rel) => sum + (readFileSync(join(ROOT, rel), "utf8").match(/selfRepair:\s*\{/g)?.length ?? 0),
        0,
      );
    };
    expect(sites("src/cli/index.ts")).toBe(1);
    expect(sites("src/main/index.ts")).toBe(1);
  });
});
