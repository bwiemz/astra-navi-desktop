/**
 * One growth sample of the live soak, taken every 10 minutes: what her stores hold and what the
 * run costs, so a drift over eight hours shows. Counting is the only SQL: every column but the
 * id is sealed, so nothing here can match on a column's content.
 */
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { DreamingStatusSnapshot } from "../../../src/daemon/handlers/syncConnectorsHandlers.ts";
import type { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { inferProvenanceClass, isActiveMemory } from "../../../src/core/memory.ts";
import { ownLlamaPids } from "./ownPids.ts";
import type { RecallProbeResult } from "./review.ts";

export interface Sample {
  at: string;
  loop: number;
  rootBytes: number;
  herDbBytes: number;
  rows: Record<string, number>;
  memories: {
    total: number;
    active: number;
    byProvenance: Record<string, number>;
    byKind: Record<string, number>;
  };
  episodes: number;
  rssMb: { node: number; llama: number | null };
  dreaming: DreamingStatusSnapshot;
  repairs: { id: string; outcome: string; tries: number }[];
  /** Her repair log could not be read this session: `repairs` is then unknown, not empty. */
  repairsHistoryUnreadable: boolean;
  /** Her brain's own `shouldUseLexicalFallback()` now: the offline coordinator may settle late (M11). */
  brainOffline: boolean;
  recall: RecallProbeResult[];
}

export interface SampleContext {
  loop: number;
  /** The throwaway root the daemon lives in. */
  root: string;
  /** Runs the planted-fact recall probes; the loop passes the real ones. */
  recall: () => Promise<RecallProbeResult[]>;
}

const MB = 1024 * 1024;

/** The sum of every regular file's size under `dir`; symlinks are counted as nothing. */
export async function treeBytes(dir: string): Promise<number> {
  let total = 0;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const path = join(dir, name);
    try {
      const info = await lstat(path);
      if (info.isFile()) total += info.size;
      else if (info.isDirectory()) total += await treeBytes(path);
    } catch {
      // Gone between the listing and the stat: it adds nothing.
    }
  }
  return total;
}

async function fileBytes(path: string): Promise<number> {
  try {
    return (await lstat(path)).size;
  } catch {
    return 0;
  }
}

/** The first own llama-server's resident memory in MB; null with none. */
async function llamaRssMb(): Promise<number | null> {
  const [pid] = await ownLlamaPids("/proc", process.pid);
  if (pid === undefined) return null;
  try {
    const status = await readFile(join("/proc", String(pid), "status"), "utf8");
    const kb = /^VmRSS:\s+(\d+)\s*kB/m.exec(status)?.[1];
    return kb === undefined ? null : Number(kb) / 1024;
  } catch {
    return null;
  }
}

function tally<T>(items: readonly T[], key: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
  return counts;
}

/** The part of a `repair.list` job the sample reads. */
interface ListedJob {
  id?: unknown;
  outcome?: unknown;
  attempts?: unknown;
}

/**
 * `repair.list`'s `{ jobs }` as { id, outcome, tries }; an open job's outcome is "open". An answer
 * with no `jobs` list is an error, never "no repairs" (R17): that is unknown, not empty.
 */
export function repairsOf(answer: unknown): Pick<Sample, "repairs" | "repairsHistoryUnreadable"> {
  const listed = answer as { jobs?: unknown; historyUnreadable?: unknown } | null;
  const jobs = listed?.jobs;
  if (!Array.isArray(jobs)) throw new Error("repair.list gave no `jobs` list.");
  return {
    repairs: (jobs as ListedJob[]).map((job) => ({
      id: typeof job.id === "string" ? job.id : "",
      outcome: typeof job.outcome === "string" ? job.outcome : "open",
      tries: Array.isArray(job.attempts) ? job.attempts.length : 0,
    })),
    repairsHistoryUnreadable: listed?.historyUnreadable === true,
  };
}

export async function takeSample(daemon: AstraDaemon, ctx: SampleContext): Promise<Sample> {
  const rows: Record<string, number> = {};
  const store = daemon.getStore();
  if (store) {
    const tables = store.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'");
    for (const { name } of tables) {
      // The names come from sqlite_master; the quotes keep an odd one a single identifier.
      const [row] = store.all<{ n: number }>(
        `SELECT COUNT(*) AS n FROM "${name.replaceAll('"', '""')}"`,
      );
      rows[name] = Number(row?.n ?? 0);
    }
  }
  const memories = daemon.getMemoryStore()?.allHistory() ?? [];
  const dbPath = join(ctx.root, "data", "her.db");
  return {
    at: new Date().toISOString(),
    loop: ctx.loop,
    rootBytes: await treeBytes(ctx.root),
    herDbBytes: (await fileBytes(dbPath)) + (await fileBytes(`${dbPath}-wal`)),
    rows,
    memories: {
      total: memories.length,
      active: memories.filter((m) => isActiveMemory(m)).length,
      byProvenance: tally(memories, (m) => inferProvenanceClass(m)),
      byKind: tally(memories, (m) => m.kind),
    },
    episodes: rows["episodes"] ?? 0,
    rssMb: { node: process.memoryUsage().rss / MB, llama: await llamaRssMb() },
    dreaming: daemon.getDreamingStatus(),
    ...repairsOf(await daemon.invokeRpc("repair.list")),
    brainOffline: daemon.getOfflineCoordinator()?.shouldUseLexicalFallback() === true,
    recall: await ctx.recall(),
  };
}
