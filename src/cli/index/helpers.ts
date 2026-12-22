import type { Interface as ReadlineInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { RECOVERY_KEY_PENDING_NOTICE } from "../../core/encryptedStore.ts";
import { herRecordsOpenElsewhere, shouldPromptRecoveryKey } from "../../core/keyRecovery.ts";
import { dataDir } from "../../core/paths.ts";
import { realClock, type RepairClock } from "../../core/selfRepair/clock.ts";
import { REPAIR_GLANCE_MS, withRepairDeadline } from "../../core/selfRepair/deadline.ts";
import type { ProviderKind } from "../../core/providers/types.ts";
import { DaemonIpcClient, DaemonNotRunningError } from "../../daemon/ipcServer.ts";
import { AstraDaemon } from "../../daemon/runtime.ts";
import type { CliDeps, CliOutputStream } from "./types.ts";

export const REPAIR_TARGET_FORMS =
  "Targets: brain, voice:daemon, hearing:daemon, mcp:<id> (voice:desktop and hearing:desktop are repaired by the desktop app).";
/** G23: how to send her replies back to her brain's server, after the hold's line. */
export const RETRY_SERVER_LINE = "To try her brain's server again: astra repair retry brain";
/** G23: `astra status`, while her built-in engine stands in for her brain's server. */
export const BUILT_IN_STANDING_IN_LINE = `Her built-in engine is answering in place of her brain's server, which wouldn't start. ${RETRY_SERVER_LINE}`;

/**
 * While a recovery key has not been confirmed as saved, every command run in a terminal says
 * so in one line. The line never holds the key, and nothing is written to a pipe, a log or a
 * service journal; `astra recovery-key new` shows a key, in a terminal only.
 */
export function remindOfPendingRecoveryKey(pending: boolean, err: CliOutputStream): void {
  if (pending && err.isTTY === true) err.write(`${RECOVERY_KEY_PENDING_NOTICE}\n`);
}

/**
 * Whether her daemon is running, as far as can be told by connecting `client` to it:
 * "connected" (to hers, checked), "none" (certainly nothing there), or "unknown", with why: an
 * endpoint that answered but was not shown to be hers, a check that failed or timed out, a token
 * that could not be read. "unknown" is never taken for "none": what needs her daemon stopped
 * refuses, and no copy of her of its own is started beside one that may be running. The client
 * is closed unless it connected.
 */
export async function reachDaemon(
  client: DaemonIpcClient,
): Promise<{ state: "connected" } | { state: "none" } | { state: "unknown"; why: string }> {
  try {
    await client.connect();
    return { state: "connected" };
  } catch (error) {
    await client.close().catch(() => undefined);
    if (error instanceof DaemonNotRunningError) return { state: "none" };
    return { state: "unknown", why: error instanceof Error ? error.message : String(error) };
  }
}

/** The line said when it cannot be told whether her daemon is running. */
export function cannotTellWhetherRunning(why: string): string {
  return `Could not tell whether Astra Navi is running (${why}).`;
}

export async function remindOfPendingRecoveryKeyVia(
  client: DaemonIpcClient,
  err: CliOutputStream,
  clock: RepairClock,
): Promise<void> {
  if (err.isTTY !== true) return;
  try {
    // A reminder only: a daemon that does not answer it soon must not hold up the command.
    const asked = client.call("recoveryKey.status");
    const status = (await withRepairDeadline("recoveryKey.status", asked, clock, {
      ms: REPAIR_GLANCE_MS,
    })) as {
      pending?: unknown;
      hasSavedUserData?: unknown;
      shouldPrompt?: unknown;
    } | null;
    const shouldRemind =
      typeof status?.shouldPrompt === "boolean"
        ? status.shouldPrompt
        : shouldPromptRecoveryKey(status?.hasSavedUserData === true, {
            recoveryKeyPending: status?.pending === true,
          });
    remindOfPendingRecoveryKey(shouldRemind, err);
  } catch {
    // A daemon from before this call: no reminder.
  }
}

export async function withClientOrStandalone<T>(
  deps: CliDeps,
  standaloneOnly: boolean,
  onClient: (client: DaemonIpcClient) => Promise<T>,
  onDaemon: (daemon: AstraDaemon) => Promise<T>,
  remind = true,
): Promise<{ via: "daemon" | "standalone"; result: T }> {
  const err = deps.stderr ?? process.stderr;
  if (!standaloneOnly) {
    const client = deps.createClient ? deps.createClient() : new DaemonIpcClient();
    const reached = await reachDaemon(client);
    if (reached.state === "unknown") {
      // Her own copy beside a daemon that may be running would work on her data alongside it.
      throw new Error(
        `${cannotTellWhetherRunning(reached.why)} Nothing was done: no copy of her of its own is started beside one that may be running. Try again; if this goes on, quit the app or run astra daemon stop first.`,
      );
    }
    if (reached.state === "connected") {
      try {
        if (remind) await remindOfPendingRecoveryKeyVia(client, err, deps.repairClock ?? realClock);
        const result = await onClient(client);
        return { via: "daemon", result };
      } finally {
        await client.close().catch(() => undefined);
      }
    }
    // Certainly no daemon. Another of her programs may still have her records open (the app,
    // or another astra command running her on its own): a second of her started here would work
    // on the same data beside it, unseen by it. Stop instead.
    if (herRecordsOpenElsewhere(deps.dataDir ?? dataDir())) {
      throw new Error(
        "Her records are open in another of her programs (the app, her background service, or another astra command), and no daemon of hers answered. Nothing was done. Try again, or close that program and run the command again.",
      );
    }
  }

  return { via: "standalone", result: await withStandaloneDaemon(deps, onDaemon, remind) };
}

/** Runs `onDaemon` with a daemon of this process's own, never one reached over its socket. */
export async function withStandaloneDaemon<T>(
  deps: CliDeps,
  onDaemon: (daemon: AstraDaemon) => Promise<T>,
  remind = true,
): Promise<T> {
  const err = deps.stderr ?? process.stderr;
  const daemon = deps.createDaemon
    ? deps.createDaemon()
    : new AstraDaemon({ startIpcServer: false, skipBackgroundTimers: true });
  await daemon.start();
  if (remind) {
    remindOfPendingRecoveryKey(
      shouldPromptRecoveryKey(daemon.hasSavedUserData(), {
        recoveryKeyPending: daemon.getEncryptedStore()?.isRecoveryKeyPending() === true,
      }),
      err,
    );
  }
  try {
    return await onDaemon(daemon);
  } finally {
    await daemon.stop();
  }
}

export function parseProviderModelSpec(spec: string): { provider: ProviderKind; modelId: string } {
  const colon = spec.indexOf(":");
  if (colon <= 0) {
    throw new Error(`Model spec must be <provider:modelId> (got "${spec}").`);
  }
  const provider = spec.slice(0, colon).trim() as ProviderKind;
  const modelId = spec.slice(colon + 1).trim();
  const valid: readonly ProviderKind[] = ["local-llama", "mlx", "openai", "anthropic", "gemini"];
  if (!valid.includes(provider) || !modelId) {
    throw new Error(`Invalid provider or model in "${spec}".`);
  }
  return { provider, modelId };
}

/**
 * Where readline shows its prompts: the CLI's own output, so that they go wherever everything
 * else it prints goes (a terminal, or the stream a caller passed in).
 */
export function promptOutputFor(out: CliOutputStream): NodeJS.WritableStream {
  if (out === process.stdout) return process.stdout;
  return new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      out.write(chunk.toString());
      done();
    },
  });
}

/**
 * The lines typed into the interactive chat, none of them lost.
 *
 * readline hands a line to `question()` only while one is waiting. A line that arrives at any
 * other moment, such as the next message typed while a reply is still coming in, is emitted as
 * "line" and, with nobody listening, dropped. So every line is kept here as it arrives.
 */
export class ChatLines {
  private readonly rl: ReadlineInterface;
  private readonly queued: string[] = [];
  private waiter: ((line: string | null) => void) | null = null;
  private ended = false;

  constructor(rl: ReadlineInterface) {
    this.rl = rl;
    rl.on("line", (line: string) => {
      const waiter = this.waiter;
      if (waiter) {
        this.waiter = null;
        waiter(line);
      } else {
        this.queued.push(line);
      }
    });
    rl.on("close", () => {
      this.ended = true;
      const waiter = this.waiter;
      this.waiter = null;
      waiter?.(null);
    });
  }

  /** Shows `prompt` and gives the oldest line not yet read; null once input has ended. */
  next(prompt: string): Promise<string | null> {
    const line = this.queued.shift();
    if (line !== undefined) {
      this.show(prompt);
      return Promise.resolve(line);
    }
    return this.wait(prompt);
  }

  /**
   * Shows `question` and gives the first line typed after it; null once input has ended.
   * Lines typed before the question was shown stay queued for `next()`: an answer counts only
   * when it was given to a question that had been seen.
   */
  answer(question: string): Promise<string | null> {
    return this.wait(question);
  }

  private wait(prompt: string): Promise<string | null> {
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiter = resolve;
      this.show(prompt);
    });
  }

  private show(prompt: string): void {
    this.rl.setPrompt(prompt);
    this.rl.prompt();
  }
}
