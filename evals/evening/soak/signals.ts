/**
 * How the live soak is stopped from its terminal (R27, R35). The sandbox runs in its own session,
 * so Ctrl-C reaches only the outer step. The first Ctrl-C (or SIGTERM) writes the stop file, and
 * the run ends at its next look at it, through the path that writes the report. Each later one
 * sends SIGTERM to the sandboxed node itself, whose own handler stops her at once. A closed
 * terminal or a lost ssh session (SIGHUP) and Ctrl-\ (SIGQUIT) do both at once: nobody is there to
 * press twice. The outer must outlive the signal to wait for the run, so its writes to a terminal
 * that is gone are ignored. `--die-with-parent` stays: an outer that dies takes the sandbox with
 * it, but SIGKILLs the run, so her llama-server would be left on the card.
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

/**
 * What each signal the outer relays asks for: `ask` stops at the run's next look at the stop file
 * (a second one stops her now), `now` writes the stop file and stops her at once (R35).
 */
export const RELAYED_SIGNALS = {
  SIGINT: "ask",
  SIGTERM: "ask",
  SIGHUP: "now",
  SIGQUIT: "now",
} as const satisfies Readonly<Record<string, "ask" | "now">>;

export type RelayedSignal = keyof typeof RELAYED_SIGNALS;

/**
 * The outer's handler: the first `ask` stops at the next look, later ones (and any `now`) stop
 * her at once. The stop file is written once, by whichever signal comes first.
 */
export function stopRelay(relay: StopRelay): (signal: RelayedSignal) => Promise<void> {
  let stopWritten = false;
  return async (signal) => {
    const first = !stopWritten;
    if (first) {
      stopWritten = true;
      relay.writeStop();
    }
    if (first && RELAYED_SIGNALS[signal] === "ask") {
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
    relay.say(`Stopping her now (${signal}; SIGTERM to the sandboxed run, pid ${pid}).`);
  };
}

/** Installs `handle` for every relayed signal, each told which one came. */
export function installStopRelay(
  target: { on(signal: RelayedSignal, listener: () => void): unknown },
  handle: (signal: RelayedSignal) => Promise<void>,
): void {
  for (const signal of Object.keys(RELAYED_SIGNALS) as RelayedSignal[]) {
    target.on(signal, () => {
      void handle(signal);
    });
  }
}

/** What a write to a terminal that is gone fails with: a closed window, a lost ssh session. */
const DEAD_TERMINAL = new Set(["EIO", "EPIPE", "ENXIO", "EBADF"]);

/**
 * Lets the process outlive its terminal (R35): a write error on `streams` that says the terminal
 * is gone is ignored instead of ending the process as an uncaught error. Any other passes on.
 */
export function quietOnDeadTerminal(
  streams: readonly { on(event: "error", listener: (error: Error) => void): unknown }[],
): void {
  for (const stream of streams) {
    stream.on("error", (error) => {
      if (!DEAD_TERMINAL.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    });
  }
}
