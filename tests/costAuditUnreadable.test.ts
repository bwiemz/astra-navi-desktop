import { existsSync, readFileSync } from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { appendFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * An older version kept her cost log in a plain file beside her.db. The first start of a newer
 * version keys the entries her.db holds and notes that it has (`cost-audit:keyed`), whatever
 * happens to that file: from then on a plain-hashed entry in her.db was not written by her and
 * is never signed. Bringing the file in is a step of its own. A file that cannot be read for a
 * reason that does not clear by itself (a folder or a link in its place) is left where it is
 * and named; one that may clear (its permissions, a disk error) is tried again at a bounded
 * number of starts, and its entries come in after any spend recorded meanwhile, keyed on,
 * each once. What is said names the error, never where the data folder is.
 */

const fsHooks = vi.hoisted(() => ({
  /** Reading the older plain cost log fails, as when it cannot be opened. */
  refuseCostLog: false,
  /** How many times the plain cost log was opened or read. */
  tries: 0,
  /** Run once, when the plain cost log has next been read (and closed). */
  afterRead: null as (() => Promise<void>) | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  const isCostLog = (path: unknown): boolean => String(path).endsWith("cost-audit.jsonl");
  const touch = (path: string): void => {
    fsHooks.tries += 1;
    if (fsHooks.refuseCostLog) {
      throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
        code: "EACCES",
      });
    }
  };
  const afterRead = async (): Promise<void> => {
    const hook = fsHooks.afterRead;
    fsHooks.afterRead = null;
    await hook?.();
  };
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    if (!isCostLog(args[0])) return actual.readFile(...args);
    touch(String(args[0]));
    const read = await actual.readFile(...args);
    await afterRead();
    return read;
  }) as typeof actual.readFile;
  const open = (async (...args: Parameters<typeof actual.open>) => {
    if (!isCostLog(args[0])) return actual.open(...args);
    touch(String(args[0]));
    const handle = await actual.open(...args);
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      await afterRead();
    };
    return handle;
  }) as typeof actual.open;
  return { ...actual, readFile, open };
});

import { GENESIS_HASH } from "../src/core/actionLog.ts";
import { computeCostAuditHash, CostAuditLog, type CostAuditEntry } from "../src/core/costAudit.ts";
import { HerStore } from "../src/core/store.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import { boot, cleanUpRigs, makeRig, newDaemon, type Rig } from "./helpers/keysAndCopiesRig.ts";
import { auditHerDb } from "./helpers/zpDataDir.ts";

afterEach(async () => {
  fsHooks.refuseCostLog = false;
  fsHooks.tries = 0;
  fsHooks.afterRead = null;
  vi.restoreAllMocks();
  await cleanUpRigs();
});

const OLD_TASKS = ["older-cost-1", "older-cost-2", "older-cost-3"];
const COST_LOG = "cost-audit.jsonl";
/** Named here, not imported, so that the same test runs against a version without it. */
const UPGRADE_NOTE = "content-key-upgrade.enc";
const TAMPERING = "entries without a keyed hash were found";

/** The older version's cost log: in the plain file, and (when given) in a plain her.db too. */
async function olderCostLog(rig: Rig, inHerDb: boolean): Promise<void> {
  const store = inHerDb ? new HerStore(join(rig.dataDir, "her.db")) : undefined;
  const cost = new CostAuditLog({
    file: join(rig.dataDir, COST_LOG),
    ...(store ? { store } : {}),
  });
  await cost.load();
  OLD_TASKS.forEach((taskId, i) => {
    cost.record({
      taskId,
      kind: "model_call",
      inputTokens: i + 1,
      explicitCostUsd: i + 1,
      // Well before anything a newer version records.
      at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    });
  });
  await cost.flush();
  store?.close();
  expect(existsSync(join(rig.dataDir, COST_LOG))).toBe(true);
}

function costLogOf(daemon: AstraDaemon): CostAuditLog {
  const cost = daemon.getSafetyHandle()?.costAudit;
  if (!cost) throw new Error("The daemon did not start its cost log.");
  return cost;
}

function expectEachOnce(daemon: AstraDaemon, tasks: readonly string[], label: string): void {
  const cost = costLogOf(daemon);
  expect(cost.verifyChain(), label).toEqual(expect.objectContaining({ ok: true }));
  const found = cost.query({ limit: 50 }).map((entry) => entry.taskId);
  for (const task of tasks) {
    expect(
      found.filter((t) => t === task),
      `${label}: ${task}`,
    ).toHaveLength(1);
  }
}

/** What she said while `run` ran. */
async function sayings(run: () => Promise<void>): Promise<string[]> {
  const warn = vi.spyOn(console, "warn");
  try {
    await run();
    return warn.mock.calls.map((call) => call.map(String).join(" "));
  } finally {
    warn.mockRestore();
  }
}

/** Starts her once with the plain cost log unreadable; returns what she said. */
async function startWhileUnreadable(
  rig: Rig,
  during?: (daemon: AstraDaemon) => void,
): Promise<string[]> {
  return sayings(async () => {
    fsHooks.refuseCostLog = true;
    try {
      const daemon = await boot(rig);
      during?.(daemon);
      await daemon.stop();
    } finally {
      fsHooks.refuseCostLog = false;
    }
  });
}

/** Records one entry of new spend, and returns it as it now stands in her.db. */
function newSpend(daemon: AstraDaemon, taskId: string): CostAuditEntry {
  const cost = costLogOf(daemon);
  cost.record({ taskId, kind: "model_call", inputTokens: 9, explicitCostUsd: 0.5 });
  const [entry] = cost.query({ taskId, limit: 5 });
  if (!entry) throw new Error(`"${taskId}" was not recorded.`);
  return entry;
}

/** Each row's chain digest, by sequence number, read as anyone with the folder would. */
function chainDigests(rig: Rig): Map<number, string> {
  const db = new DatabaseSync(join(rig.dataDir, "her.db"));
  try {
    const rows = db.prepare("SELECT seq, entry_hash FROM cost_audit ORDER BY seq").all();
    return new Map(rows.map((row) => [Number(row["seq"]), String(row["entry_hash"])]));
  } finally {
    db.close();
  }
}

/**
 * Chains `entry` (the first in the log) again with plain SHA-256, as someone with write access
 * to the folder can while she is stopped: what it says is left as it is, and only its digests
 * are replaced, worked out over exactly what it says, so that as a plain chain it checks out.
 */
function plantPlainRow(rig: Rig, entry: CostAuditEntry): string {
  expect(entry.seq).toBe(1);
  const unsigned: Omit<CostAuditEntry, "entryHash"> = { ...entry, prevHash: GENESIS_HASH };
  // computeCostAuditHash reads its fields by name; the keyed entryHash is not one of them.
  const planted = computeCostAuditHash(unsigned);
  const db = new DatabaseSync(join(rig.dataDir, "her.db"));
  try {
    db.prepare("UPDATE cost_audit SET prev_hash = ?, entry_hash = ? WHERE seq = 1").run(
      GENESIS_HASH,
      planted,
    );
  } finally {
    db.close();
  }
  return planted;
}

/** Starts her and checks that the planted row is reported, and not signed. */
async function expectReportedNotSigned(rig: Rig, planted: string, label: string): Promise<void> {
  const said = await sayings(async () => {
    const daemon = await boot(rig);
    expect(costLogOf(daemon).verifyChain().ok, label).toBe(false);
    await daemon.stop();
  });
  expect(chainDigests(rig).get(1), label).toBe(planted);
  expect(
    said.filter((line) => line.includes(TAMPERING)),
    label,
  ).not.toEqual([]);
}

function namedCostLog(daemon: AstraDaemon): unknown[] {
  return daemon.getLegacyLeftBehind().filter((entry) => entry.path === COST_LOG);
}

/** What the closed list of her.db's contents finds in its `brought_over` markers. */
function markerProblems(rig: Rig): string[] {
  return auditHerDb(join(rig.dataDir, "her.db")).problems.filter((problem) =>
    problem.startsWith("brought_over"),
  );
}

/** The markers about the plain copy her.db holds, read as anyone with the folder would. */
function plainCopyMarkers(rig: Rig): string[] {
  const db = new DatabaseSync(join(rig.dataDir, "her.db"));
  try {
    return db
      .prepare("SELECT what FROM brought_over WHERE what LIKE 'cost-audit:file-%' ORDER BY what")
      .all()
      .map((row) => String(row["what"]));
  } finally {
    db.close();
  }
}

describe("an older plain cost log that cannot be read at the first start", () => {
  it("is kept, said by its code alone, and brought in whole by the next start that can read it", async () => {
    const rig = await makeRig("astra-cost-unreadable-");
    // A version that kept the log only in the file.
    await olderCostLog(rig, false);

    const said = await startWhileUnreadable(rig);
    expect(existsSync(join(rig.dataDir, COST_LOG))).toBe(true);

    const next = await boot(rig);
    expectEachOnce(next, OLD_TASKS, "next start");
    expect(existsSync(join(rig.dataDir, COST_LOG))).toBe(false);
    expect(said.filter((line) => line.includes("EACCES"))).not.toEqual([]);
    expect(said.filter((line) => line.includes(rig.root))).toEqual([]);
  }, 120_000);

  it("a line whose sequence number her.db cannot keep does not stop the first start", async () => {
    const rig = await makeRig("astra-cost-huge-seq-");
    await olderCostLog(rig, false);
    await appendFile(
      join(rig.dataDir, COST_LOG),
      `${JSON.stringify({ seq: 1e300, taskId: "HugeSeqCanary", kind: "model_call" })}\n`,
    );

    const daemon = await boot(rig);
    expect((await daemon.health()).subsystems["safety"]?.ok).toBe(true);
    expectEachOnce(daemon, OLD_TASKS, "first start");
    newSpend(daemon, "new-cost");
    expectEachOnce(daemon, [...OLD_TASKS, "new-cost"], "with new spend");
  }, 120_000);

  it("beside a her.db holding the same entries, is removed unread; the entries are keyed and hold through new spend", async () => {
    const rig = await makeRig("astra-cost-unreadable-db-");
    // A version that kept the log in her.db and in the file, both written together.
    await olderCostLog(rig, true);

    const said = await startWhileUnreadable(rig, (daemon) => {
      expectEachOnce(daemon, OLD_TASKS, "while it cannot be read");
      newSpend(daemon, "new-cost");
      expectEachOnce(daemon, [...OLD_TASKS, "new-cost"], "with new spend");
    });
    // Her.db holds all it held: it is not needed, and no plain copy is kept.
    expect(existsSync(join(rig.dataDir, COST_LOG))).toBe(false);
    expect(existsSync(join(rig.dataDir, UPGRADE_NOTE))).toBe(false);

    const next = await boot(rig);
    expectEachOnce(next, [...OLD_TASKS, "new-cost"], "next start");
    expect(said.filter((line) => line.includes(rig.root))).toEqual([]);
  }, 120_000);
});

describe("the window in which her.db's entries are keyed closes at the first start, whatever the plain log does", () => {
  it("a folder in place of the plain log: it is left and named, and a plain row planted after one start is reported, not signed", async () => {
    const rig = await makeRig("astra-cost-folder-");
    await olderCostLog(rig, false);
    // Someone with write access to the folder puts a folder where the plain log was, so that
    // it can never be read.
    await rm(join(rig.dataDir, COST_LOG));
    await mkdir(join(rig.dataDir, COST_LOG));

    const first = await boot(rig);
    const genuine = newSpend(first, "genuine");
    expect(namedCostLog(first)).toEqual([{ path: COST_LOG, why: "unreadable", code: "EISDIR" }]);
    await first.stop();
    // The upgrade is over after this one start: the note that allowed keying is gone.
    expect(existsSync(join(rig.dataDir, UPGRADE_NOTE))).toBe(false);
    expect(plainCopyMarkers(rig)).toEqual(["cost-audit:file-left:EISDIR"]);
    expect(markerProblems(rig)).toEqual([]);

    const planted = plantPlainRow(rig, genuine);
    await expectReportedNotSigned(rig, planted, "after one start");

    // The folder is still where it was, and still named; nothing was read from it.
    const again = await boot(rig);
    expect(namedCostLog(again)).toEqual([{ path: COST_LOG, why: "unreadable", code: "EISDIR" }]);
    expect(existsSync(join(rig.dataDir, COST_LOG))).toBe(true);
  }, 120_000);

  it("an error that clears by the next start: every entry comes in once, after the spend recorded meanwhile, and nothing keyed is signed again", async () => {
    const rig = await makeRig("astra-cost-passing-");
    await olderCostLog(rig, false);
    const older = readFileSync(join(rig.dataDir, COST_LOG), "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as CostAuditEntry);

    const recorded: CostAuditEntry[] = [];
    const said = await startWhileUnreadable(rig, (daemon) => {
      recorded.push(newSpend(daemon, "new-cost"));
    });
    const [between] = recorded;
    if (!between) throw new Error("Nothing was recorded.");
    expect(existsSync(join(rig.dataDir, UPGRADE_NOTE))).toBe(false);
    expect(said.filter((line) => line.includes("EACCES"))).not.toEqual([]);
    const before = chainDigests(rig);

    const next = await boot(rig);
    expectEachOnce(next, [...OLD_TASKS, "new-cost"], "next start");
    expect(existsSync(join(rig.dataDir, COST_LOG))).toBe(false);
    // What was keyed before keeps its digest: nothing was signed again.
    for (const [seq, digest] of before) expect(chainDigests(rig).get(seq)).toBe(digest);
    // Each older entry keeps its own time, and comes after the newer one in the chain.
    const cost = costLogOf(next);
    for (const entry of older) {
      const [found] = cost.query({ taskId: entry.taskId, limit: 5 });
      expect(found?.at, entry.taskId).toBe(entry.at);
      expect(found?.seq ?? 0, entry.taskId).toBeGreaterThan(between.seq);
    }
    await next.stop();

    // And so it stays.
    expectEachOnce(await boot(rig), [...OLD_TASKS, "new-cost"], "the start after");
  }, 120_000);

  it("an error that never clears: tried at a bounded number of starts, then left and named; never read again", async () => {
    const rig = await makeRig("astra-cost-lasting-");
    await olderCostLog(rig, false);

    const recorded: CostAuditEntry[] = [];
    await startWhileUnreadable(rig, (daemon) => {
      recorded.push(newSpend(daemon, "genuine"));
    });
    expect(existsSync(join(rig.dataDir, UPGRADE_NOTE))).toBe(false);
    expect(plainCopyMarkers(rig)).toEqual([expect.stringMatching(/^cost-audit:file-pending:1:/)]);
    expect(markerProblems(rig)).toEqual([]);
    // While the file may still come in, a plain row planted in her.db is not signed.
    const [genuine] = recorded;
    if (!genuine) throw new Error("Nothing was recorded.");
    const planted = plantPlainRow(rig, genuine);
    fsHooks.refuseCostLog = true;
    await expectReportedNotSigned(rig, planted, "while the file may still come in");

    // Two more starts that cannot read it (four in all): the last of them settles it.
    let named: unknown[] = [];
    for (let start = 3; start <= 4; start += 1) {
      const daemon = await boot(rig);
      named = namedCostLog(daemon);
      await daemon.stop();
    }
    expect(named).toEqual([{ path: COST_LOG, why: "unreadable", code: "EACCES" }]);
    expect(plainCopyMarkers(rig)).toEqual(["cost-audit:file-left:EACCES"]);
    expect(markerProblems(rig)).toEqual([]);
    fsHooks.refuseCostLog = false;

    // Readable again now: it is not read, not brought in, and still named.
    fsHooks.tries = 0;
    const after = await boot(rig);
    expect(fsHooks.tries).toBe(0);
    expect(
      costLogOf(after)
        .query({ limit: 50 })
        .map((entry) => entry.taskId),
    ).toEqual(["genuine"]);
    expect(namedCostLog(after)).toEqual([{ path: COST_LOG, why: "unreadable", code: "EACCES" }]);
    expect(existsSync(join(rig.dataDir, COST_LOG))).toBe(true);
  }, 120_000);

  it("two of her programs starting together where it can be read again bring it in once", async () => {
    const rig = await makeRig("astra-cost-passing-race-");
    await olderCostLog(rig, false);
    await startWhileUnreadable(rig, (daemon) => {
      newSpend(daemon, "new-cost");
    });

    // The second starts, and brings the log in, after the first has read it and before the
    // first has brought it in.
    const second = newDaemon(rig);
    let secondStarted: Promise<void> | null = null;
    fsHooks.afterRead = async () => {
      secondStarted = second.start();
      await secondStarted;
    };
    const first = newDaemon(rig);
    await first.start();
    expect(fsHooks.afterRead).toBeNull();
    await secondStarted;

    expectEachOnce(first, [...OLD_TASKS, "new-cost"], "first");
    expectEachOnce(second, [...OLD_TASKS, "new-cost"], "second");
    expect(costLogOf(first).query({ limit: 50 })).toHaveLength(OLD_TASKS.length + 1);
    expect(existsSync(join(rig.dataDir, COST_LOG))).toBe(false);
    expect(plainCopyMarkers(rig)).toEqual([]);
  }, 120_000);

  it("folders put in the plain copy's place after the upgrade are named, and her log goes on", async () => {
    const rig = await makeRig("astra-cost-folders-later-");
    const first = await boot(rig);
    newSpend(first, "before");
    await first.stop();
    for (const name of [COST_LOG, `${COST_LOG}.tmp`]) await mkdir(join(rig.dataDir, name));

    const daemon = await boot(rig);
    newSpend(daemon, "after");
    expectEachOnce(daemon, ["before", "after"], "with folders in the way");
    expect(
      daemon
        .getLegacyLeftBehind()
        .filter((entry) => entry.path.startsWith(COST_LOG))
        .map((entry) => entry.path)
        .sort(),
    ).toEqual([COST_LOG, `${COST_LOG}.tmp`]);
  }, 120_000);

  it("a note that it may still come in, written without her key, opens nothing", async () => {
    const rig = await makeRig("astra-cost-forged-note-");
    await (await boot(rig)).stop();
    expect(existsSync(join(rig.dataDir, UPGRADE_NOTE))).toBe(false);
    // Someone with write access to the folder notes that the plain copy may still come in,
    // and puts one there whose plain chain checks out.
    const db = new DatabaseSync(join(rig.dataDir, "her.db"));
    db.prepare("INSERT INTO brought_over (what) VALUES (?)").run(
      `cost-audit:file-pending:1:hm1:${"0".repeat(64)}`,
    );
    db.close();
    const forged = new CostAuditLog({ file: join(rig.dataDir, COST_LOG) });
    forged.record({ taskId: "PlantedCopyCanary", kind: "model_call", explicitCostUsd: 99 });
    await forged.flush();

    fsHooks.tries = 0;
    const said = await sayings(async () => {
      const daemon = await boot(rig);
      expect(costLogOf(daemon).query({ taskId: "PlantedCopyCanary" })).toEqual([]);
      await daemon.stop();
    });
    expect(fsHooks.tries).toBe(0);
    expect(said.filter((line) => line.includes("her key did not make"))).not.toEqual([]);
    expect(plainCopyMarkers(rig)).toEqual([]);
    // Removed unread, as any plain copy found after the upgrade is.
    expect(existsSync(join(rig.dataDir, COST_LOG))).toBe(false);
  }, 120_000);

  it("a trigger put in her.db to keep that note is dropped at the next start: the copy comes in once, and nothing planted after", async () => {
    const rig = await makeRig("astra-cost-kept-note-");
    await olderCostLog(rig, false);
    await startWhileUnreadable(rig, (daemon) => {
      newSpend(daemon, "new-cost");
    });
    expect(plainCopyMarkers(rig)).toEqual([expect.stringMatching(/^cost-audit:file-pending:1:/)]);
    // Someone with write access to the folder makes her.db keep the note whatever she does,
    // so that each start would bring in whatever is put in the plain copy's place.
    const db = new DatabaseSync(join(rig.dataDir, "her.db"));
    db.exec(
      "CREATE TRIGGER keep_note BEFORE DELETE ON brought_over WHEN old.what LIKE 'cost-audit:file-pending:%' BEGIN SELECT RAISE(IGNORE); END",
    );
    db.close();

    const tasksAfterStart = async (): Promise<string[]> => {
      const daemon = await boot(rig);
      const cost = costLogOf(daemon);
      const tasks = cost.query({ limit: 50 }).map((entry) => entry.taskId);
      // The rest of her log is not held up: what she spends now is chained on.
      newSpend(daemon, "spent-now");
      expect(cost.verifyChain().ok).toBe(true);
      await daemon.stop();
      return tasks.filter((task) => task !== "spent-now");
    };
    // Her.db's triggers are dropped as it opens, so the note does its work: the older copy,
    // readable now, comes in once, after what was spent meanwhile.
    const first = await tasksAfterStart();
    expect([...first].sort()).toEqual([...OLD_TASKS, "new-cost"].sort());
    expect(plainCopyMarkers(rig)).toEqual([]);
    const db2 = new DatabaseSync(join(rig.dataDir, "her.db"), { readOnly: true });
    expect(db2.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()).toEqual([]);
    db2.close();
    // And a plain copy put there afterwards, whose plain chain checks out, is not brought in.
    await rm(join(rig.dataDir, COST_LOG), { force: true });
    const planted = new CostAuditLog({ file: join(rig.dataDir, COST_LOG) });
    planted.record({ taskId: "PlantedCopyCanary", kind: "model_call", explicitCostUsd: 99 });
    await planted.flush();
    expect(await tasksAfterStart()).toEqual(first);
  }, 120_000);
});
