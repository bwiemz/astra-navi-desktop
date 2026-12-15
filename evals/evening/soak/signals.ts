/**
 * How the live soak is stopped from its terminal (R27). The sandbox runs in its own session, so
 * Ctrl-C reaches only the outer step. The first Ctrl-C (or SIGTERM) writes the stop file, and the
 * run ends at its next look at it, through the path that writes the report. Each later one sends
 * SIGTERM to the sandboxed node itself, whose own handler stops her at once. `--die-with-parent`
 * stays: an outer that dies takes the sandbox with it.
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

/** Every pid under `pid`, nearest first, from each thread's `children` list in /proc. */
export async function descendants(procDir: string, pid: number): Promise<number[]> {
  const found: number[] = [];
  const queue = [pid];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    let threads: string[];
    try {
      threads = await readdir(join(procDir, String(next), "task"));
    } catch {
      continue; // gone meanwhile
    }
    for (const thread of threads) {
      let listed = "";
      try {
        listed = await readFile(join(procDir, String(next), "task", thread, "children"), "utf8");
      } catch {
        // the thread ended meanwhile
      }
      for (const child of listed.split(/\s+/).filter((part) => /^\d+$/.test(part))) {
        const childPid = Number(child);
        if (found.includes(childPid)) continue;
        found.push(childPid);
        queue.push(childPid);
      }
    }
  }
  return found;
}

/** The sandboxed node under `sandboxPid`: the one whose first argument is `script`, or null. */
export async function innerPid(
  procDir: string,
  sandboxPid: number,
  script: string,
): Promise<number | null> {
  for (const pid of await descendants(procDir, sandboxPid)) {
    try {
      const args = (await readFile(join(procDir, String(pid), "cmdline"), "utf8")).split("\0");
      if (args[1] === script) return pid;
    } catch {
      // gone meanwhile
    }
  }
  return null;
}

export interface StopRelay {
  /** Writes the stop file. */
  writeStop(): void;
  /** The sandboxed node's pid, or null when it is not (or no longer) there. */
  findInner(): Promise<number | null>;
  /** Sends it SIGTERM. */
  terminate(pid: number): void;
  /** A line for the terminal. */
  say(line: string): void;
}

/** The outer's handler for SIGINT and SIGTERM: the first stops at the next look, later ones now. */
export function stopRelay(relay: StopRelay): () => Promise<void> {
  let signals = 0;
  return async () => {
    signals += 1;
    if (signals === 1) {
      relay.writeStop();
      relay.say(
        "Stopping: the run ends at its next look at the stop file (within a minute) and writes its report. Press Ctrl-C again to stop her now.",
      );
      return;
    }
    const pid = await relay.findInner();
    if (pid === null) {
      relay.say("The sandboxed run is not there to stop; it is ending on its own.");
      return;
    }
    relay.terminate(pid);
    relay.say(`Stopping her now (SIGTERM to the sandboxed run, pid ${pid}).`);
  };
}
