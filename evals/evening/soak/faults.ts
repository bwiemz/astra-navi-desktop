/**
 * What the sandboxed run does with a fault nothing in it caught (I6). An unhandled rejection is
 * logged to soak.jsonl and counted in the report, and the run goes on, as her Electron host
 * would: how many there were is a measurement of its own. An uncaught exception stops her rig,
 * kills any llama-server of the run's own that is left, and ends the process non-zero, so the
 * card is never left held. The script wires these to `process.on`; the tests call them.
 */

/** One unhandled rejection, as the report keeps it. */
export interface Fault {
  at: string;
  message: string;
  /** The read-only path it tried to write, when it was an EROFS (R32); null otherwise. */
  readOnlyPath: string | null;
}

/** A fault outside the run that stops it: the run's report gives it as its error (I6, R32). */
export interface OutsideFault {
  message: string;
  readOnlyPath: string | null;
}

/** How long an uncaught exception waits for her rig to stop before it exits anyway. */
export const EXCEPTION_STOP_LIMIT_MS = 60_000;

function messageOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * The path a write was refused at because the sandbox keeps it read-only (EROFS), from the
 * error or its causes, or null when it is no such error. "(not named)" when it names none.
 */
export function readOnlyPath(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    const fields = current as { code?: unknown; path?: unknown; cause?: unknown };
    const message = current instanceof Error ? current.message : String(current);
    if (fields.code === "EROFS" || /\bEROFS\b/.test(message)) {
      if (typeof fields.path === "string" && fields.path !== "") return fields.path;
      return /'([^']+)'/.exec(message)?.[1] ?? "(not named)";
    }
    current = fields.cause;
  }
  return null;
}

export interface FaultDeps {
  now(): number;
  /** Appends one entry to soak.jsonl. */
  log(entry: object): void;
  /** The run's "stop now", given the fault, once it runs; null before. */
  stopNow(): ((fault: OutsideFault) => Promise<void>) | null;
  /** SIGKILLs this run's own llama-servers still alive; their pids. */
  killLeftovers(): Promise<number[]>;
  /** Resolves after `ms` (a real timer in the script). */
  wait(ms: number): Promise<void>;
  exit(code: number): void;
}

export function faultHandlers(deps: FaultDeps): {
  onRejection(reason: unknown): void;
  onException(error: unknown): Promise<void>;
  faults(): readonly Fault[];
} {
  const faults: Fault[] = [];
  return {
    onRejection(reason) {
      const fault: Fault = {
        at: new Date(deps.now()).toISOString(),
        message: messageOf(reason),
        readOnlyPath: readOnlyPath(reason),
      };
      faults.push(fault);
      try {
        deps.log({ type: "unhandled-rejection", ...fault });
      } catch {
        // --out is gone: the count in the report still says it happened
      }
      // A write the sandbox refused ends the run even when nothing awaited it (R32).
      if (fault.readOnlyPath !== null) {
        void deps
          .stopNow()?.({ message: fault.message, readOnlyPath: fault.readOnlyPath })
          .catch(() => undefined);
      }
    },
    async onException(error) {
      const path = readOnlyPath(error);
      try {
        deps.log({
          type: "uncaught-exception",
          at: new Date(deps.now()).toISOString(),
          message: messageOf(error),
          readOnlyPath: path,
        });
      } catch {
        // --out is gone: the exit code still says it
      }
      const stop = deps.stopNow();
      if (stop) {
        const fault = {
          message: `An uncaught exception stopped the run: ${messageOf(error)}`,
          readOnlyPath: path,
        };
        await Promise.race([
          stop(fault).catch(() => undefined),
          deps.wait(EXCEPTION_STOP_LIMIT_MS),
        ]);
      }
      await deps.killLeftovers().catch(() => []);
      deps.exit(path === null ? 1 : 3);
    },
    faults: () => faults,
  };
}
