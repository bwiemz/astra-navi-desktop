/**
 * The llama-server processes this run owns, read from /proc with `fs` (no shell). The soak may
 * SIGKILL only its own: a direct child of the run whose `comm` is `llama-server`. Another
 * session's llama-server on the same machine is never listed.
 */
import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";

/** The parent pid of a process, from its stat line; null when the line is not one. */
function parentOf(stat: string): number | null {
  // Field 2 is "(comm)", and a comm may hold spaces or ")": the rest starts after the LAST ")".
  const rest = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/);
  // After the comm: state is field 3, the parent pid is field 4.
  const ppid = Number(rest[1]);
  return rest.length > 1 && Number.isInteger(ppid) ? ppid : null;
}

/** Direct children of `selfPid` whose `comm` is `llama-server`, in pid order. */
export async function ownLlamaPids(procDir: string, selfPid: number): Promise<number[]> {
  let names: string[];
  try {
    names = await readdir(procDir);
  } catch {
    return [];
  }
  const pids = names
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .sort((a, b) => a - b);
  const own: number[] = [];
  for (const pid of pids) {
    try {
      const comm = (await readFile(join(procDir, String(pid), "comm"), "utf8")).trim();
      if (comm !== "llama-server") continue;
      const stat = await readFile(join(procDir, String(pid), "stat"), "utf8");
      if (parentOf(stat) === selfPid) own.push(pid);
    } catch {
      // The process ended while it was being read: not ours any more.
    }
  }
  return own;
}

/**
 * Sends `kill` to each pid; one that fails (ESRCH: it ended meanwhile) never skips the rest
 * (R35, N5). The pids it reached.
 */
export function killEach(pids: readonly number[], kill: (pid: number) => void): number[] {
  const reached: number[] = [];
  for (const pid of pids) {
    try {
      kill(pid);
      reached.push(pid);
    } catch {
      // gone meanwhile, or no longer ours to signal: the next one is still killed
    }
  }
  return reached;
}

/** A process's arguments, or [] when they cannot be read (it ended meanwhile). */
async function argsOf(procDir: string, pid: number): Promise<string[]> {
  try {
    return (await readFile(join(procDir, String(pid), "cmdline"), "utf8"))
      .split("\0")
      .filter((arg) => arg !== "");
  } catch {
    return [];
  }
}

/** Which own llama-server to kill, or null and why none (M10). */
export interface BrainServer {
  pid: number | null;
  why: string | null;
}

/**
 * The brain's own llama-server: of this run's own, the one whose command line holds the brain's
 * model file. A vision sidecar is this run's child too, and killing it would measure nothing
 * (M10). With the model not known (a scripted model), the only own server. Anything else, none
 * of them, and why: one kill that measures nothing is worse than a kill reported as not done.
 */
export async function brainServer(
  procDir: string,
  selfPid: number,
  brainModel: string | null,
): Promise<BrainServer> {
  const own = await ownLlamaPids(procDir, selfPid);
  const listed = own.join(", ");
  if (own.length === 0) return { pid: null, why: "no llama-server of this run's own was running" };
  if (brainModel === null) {
    return own.length === 1
      ? { pid: own[0] ?? null, why: null }
      : {
          pid: null,
          why: `${own.length} llama-servers of this run's own (pids ${listed}) and no brain model to tell hers by`,
        };
  }
  const file = basename(brainModel);
  const holding: number[] = [];
  for (const pid of own) {
    const args = await argsOf(procDir, pid);
    if (args.some((arg) => basename(arg.slice(arg.indexOf("=") + 1)) === file)) holding.push(pid);
  }
  if (holding.length === 1) return { pid: holding[0] ?? null, why: null };
  return holding.length === 0
    ? {
        pid: null,
        why: `no llama-server of this run's own (pids ${listed}) holds the brain model ${file}`,
      }
    : {
        pid: null,
        why: `${holding.length} llama-servers of this run's own hold the brain model ${file} (pids ${holding.join(", ")})`,
      };
}

/**
 * SIGKILLs the brain's own llama-server, listing again first (`brainServer`): its pid, or null
 * and why none was killed.
 */
export async function killOwnLlama(
  procDir: string,
  selfPid: number,
  kill: (pid: number) => void = (pid) => {
    process.kill(pid, "SIGKILL");
  },
  brainModel: string | null = null,
): Promise<BrainServer> {
  const chosen = await brainServer(procDir, selfPid, brainModel);
  if (chosen.pid !== null) kill(chosen.pid);
  return chosen;
}
