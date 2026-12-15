/**
 * The llama-server processes this run owns, read from /proc with `fs` (no shell). The soak may
 * SIGKILL only its own: a direct child of the run whose `comm` is `llama-server`. Another
 * session's llama-server on the same machine is never listed.
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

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

/** SIGKILLs the first own llama-server, listing again first; its pid, or null when none. */
export async function killOwnLlama(
  procDir: string,
  selfPid: number,
  kill: (pid: number) => void = (pid) => {
    process.kill(pid, "SIGKILL");
  },
): Promise<number | null> {
  const [pid] = await ownLlamaPids(procDir, selfPid);
  if (pid === undefined) return null;
  kill(pid);
  return pid;
}
