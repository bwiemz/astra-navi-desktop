import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { heldPassphraseForOwnProgram } from "../../core/secrets.ts";
import { DaemonIpcClient } from "../../daemon/ipcServer.ts";
import { cannotTellWhetherRunning, reachDaemon } from "./helpers.ts";
import type { CliDeps, CliOutputStream, SpawnedDaemon } from "./types.ts";

/** How long a daemon may take to answer before the command stops waiting for it. */
const START_WAIT_MS = 60_000;
const ASK_EVERY_MS = 100;

function spawnDetached(cliPath: string): SpawnedDaemon {
  const child = spawn(
    process.execPath,
    [cliPath, "daemon", "start", "--foreground"],
    // It opens her data, so it is the one program handed the passphrase back.
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, ...heldPassphraseForOwnProgram() },
    },
  );
  child.unref();
  return {
    pid: child.pid,
    ended: new Promise((resolveEnded) => {
      child.once("error", (error) => resolveEnded(error.message));
      child.once("exit", (code, signal) =>
        resolveEnded(signal ? `it was ended by ${signal}` : `it ended with exit code ${code}`),
      );
    }),
  };
}

export interface BackgroundStartOptions {
  /** The program to start her with: the very one this command runs from. */
  cliPath: string;
  asJson: boolean;
  out: CliOutputStream;
  err: CliOutputStream;
  deps: CliDeps;
}

/**
 * `astra daemon start`: starts her daemon as a process of its own, and says so only once it
 * answers. Exit code 0 when she runs (also when she already did), 1 when she did not start, 2 when
 * it cannot be told, as `astra daemon status` has it.
 */
export async function startDaemonInBackground(options: BackgroundStartOptions): Promise<number> {
  const { asJson, out, err, deps } = options;
  // A new client each time: one that failed to connect is closed.
  const reach = async (): Promise<Awaited<ReturnType<typeof reachDaemon>>> => {
    const client = deps.createClient ? deps.createClient() : new DaemonIpcClient();
    const reached = await reachDaemon(client);
    if (reached.state === "connected") await client.close().catch(() => undefined);
    return reached;
  };
  const say = (report: Record<string, unknown>, text: string, to = out): void => {
    if (asJson) out.write(`${JSON.stringify(report, null, 2)}\n`);
    else to.write(`${text}\n`);
  };

  const alreadyRunning = (): number => {
    say({ started: false, running: true, pid: null }, "AstraDaemon is already running.");
    return 0;
  };

  const before = await reach();
  if (before.state === "connected") return alreadyRunning();
  if (before.state === "unknown") {
    const reason = `${cannotTellWhetherRunning(before.why)} Nothing was started.`;
    say({ started: false, running: null, pid: null, reason }, reason, err);
    return 2;
  }

  const spawned = (deps.spawnDetachedDaemon ?? spawnDetached)(options.cliPath);
  const pid = spawned.pid ?? null;
  let ended: string | null = null;
  void spawned.ended.then((why) => {
    ended = why;
  });
  const giveUpAt = performance.now() + (deps.daemonStartWaitMs ?? START_WAIT_MS);
  for (;;) {
    // Read before asking: another daemon may have been the one that started first.
    const over = ended !== null;
    if ((await reach()).state === "connected") {
      if (over) return alreadyRunning();
      say(
        { started: true, running: true, pid },
        `Started AstraDaemon in background (pid=${pid ?? "unknown"}).`,
      );
      return 0;
    }
    if (over) {
      const reason = `AstraDaemon did not start: ${ended}. Run astra daemon start --foreground to see why.`;
      say({ started: false, running: false, pid: null, reason }, reason, err);
      return 1;
    }
    if (performance.now() >= giveUpAt) {
      const reason = `AstraDaemon (pid=${pid ?? "unknown"}) was started but does not answer yet. Ask again with astra daemon status.`;
      say({ started: null, running: null, pid, reason }, reason, err);
      return 2;
    }
    await wait(ASK_EVERY_MS);
  }
}
