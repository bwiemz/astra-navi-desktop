import { existsSync } from "node:fs";
import type * as NodeFsPromises from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * An older version kept her cost log in a plain file beside her.db. The first start of a newer
 * version brings it into her.db and keys its chain, then deletes the file, and notes that it is
 * done. When the file is there and cannot be read (its permissions changed, a disk error), none
 * of that may be noted: the next start would take it as done and delete the file unread. What
 * is said names the error, never where the data folder is.
 */

const fsHooks = vi.hoisted(() => ({
  /** Reading the older plain cost log fails, as when it cannot be opened. */
  refuseCostLog: false,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    const path = String(args[0]);
    if (fsHooks.refuseCostLog && path.endsWith("cost-audit.jsonl")) {
      throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
        code: "EACCES",
      });
    }
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  return { ...actual, readFile };
});

import { CostAuditLog } from "../src/core/costAudit.ts";
import { HerStore } from "../src/core/store.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import { boot, cleanUpRigs, makeRig, type Rig } from "./helpers/keysAndCopiesRig.ts";

afterEach(async () => {
  fsHooks.refuseCostLog = false;
  vi.restoreAllMocks();
  await cleanUpRigs();
});

const OLD_TASKS = ["older-cost-1", "older-cost-2", "older-cost-3"];

/** The older version's cost log: in the plain file, and (when given) in a plain her.db too. */
async function olderCostLog(rig: Rig, inHerDb: boolean): Promise<void> {
  const store = inHerDb ? new HerStore(join(rig.dataDir, "her.db")) : undefined;
  const cost = new CostAuditLog({
    file: join(rig.dataDir, "cost-audit.jsonl"),
    ...(store ? { store } : {}),
  });
  await cost.load();
  OLD_TASKS.forEach((taskId, i) => {
    cost.record({ taskId, kind: "model_call", inputTokens: i + 1, explicitCostUsd: i + 1 });
  });
  await cost.flush();
  store?.close();
  expect(existsSync(join(rig.dataDir, "cost-audit.jsonl"))).toBe(true);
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

/** Starts her once with the plain cost log unreadable; returns what she said. */
async function startWhileUnreadable(
  rig: Rig,
  during?: (daemon: AstraDaemon) => void,
): Promise<string[]> {
  const warn = vi.spyOn(console, "warn");
  fsHooks.refuseCostLog = true;
  const daemon = await boot(rig);
  during?.(daemon);
  await daemon.stop();
  fsHooks.refuseCostLog = false;
  const said = warn.mock.calls.map((call) => call.map(String).join(" "));
  warn.mockRestore();
  return said;
}

describe("an older plain cost log that cannot be read at the first start", () => {
  it("is kept, said by its code alone, and brought in whole by the next start that can read it", async () => {
    const rig = await makeRig("astra-cost-unreadable-");
    // A version that kept the log only in the file.
    await olderCostLog(rig, false);

    const said = await startWhileUnreadable(rig);
    expect(existsSync(join(rig.dataDir, "cost-audit.jsonl"))).toBe(true);

    const next = await boot(rig);
    expectEachOnce(next, OLD_TASKS, "next start");
    expect(existsSync(join(rig.dataDir, "cost-audit.jsonl"))).toBe(false);
    expect(said.filter((line) => line.includes("EACCES"))).not.toEqual([]);
    expect(said.filter((line) => line.includes(rig.root))).toEqual([]);
  }, 120_000);

  it("still keys the older entries her.db holds, and the chain holds through new spend", async () => {
    const rig = await makeRig("astra-cost-unreadable-db-");
    // A version that kept the log in her.db and in the file, both written together.
    await olderCostLog(rig, true);

    const said = await startWhileUnreadable(rig, (daemon) => {
      expectEachOnce(daemon, OLD_TASKS, "while it cannot be read");
      costLogOf(daemon).record({ taskId: "new-cost", kind: "model_call", inputTokens: 9 });
      expectEachOnce(daemon, [...OLD_TASKS, "new-cost"], "with new spend");
    });
    expect(existsSync(join(rig.dataDir, "cost-audit.jsonl"))).toBe(true);

    const next = await boot(rig);
    expectEachOnce(next, [...OLD_TASKS, "new-cost"], "next start");
    expect(existsSync(join(rig.dataDir, "cost-audit.jsonl"))).toBe(false);
    expect(said.filter((line) => line.includes(rig.root))).toEqual([]);
  }, 120_000);
});
