import { writeSync } from "node:fs";

/**
 * Telling a child process that was killed from one that ended by itself.
 *
 * On Linux and macOS a kill shows as its signal: the parent sees signal "SIGKILL". Windows has
 * no signals: there `process.kill(pid, "SIGKILL")` ends the process at once with exit code 1
 * (libuv's TerminateProcess), and the parent sees code 1 and no signal, just as for a program
 * that exited with code 1 by itself. So a child these tests mean to see killed marks every end of
 * its own (`markOwnExit`): a line written from its "exit" listener, which Node runs whenever it
 * ends the process itself (its work done, `process.exit`, an uncaught error) and never when the
 * process is killed.
 */
export const OWN_EXIT_MARK = "[ended by itself with exit code]";

/** Installs the mark in this process: call it first thing in a child that a test may kill. */
export function markOwnExit(): void {
  process.on("exit", (code) => {
    try {
      // Synchronous: nothing written later than this listener is waited for.
      writeSync(1, `\n${OWN_EXIT_MARK} ${code}\n`);
    } catch {
      // Standard output closed: the parent then sees no mark, and the exit code still differs.
    }
  });
}

export interface ChildEnd {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Everything it wrote to its standard output. */
  stdout: string;
}

/** "killed", or how it ended instead (for a failure that says what happened). */
export function howItEnded(
  { code, signal, stdout }: ChildEnd,
  platform: NodeJS.Platform = process.platform,
): string {
  const how = `exit code ${String(code)}, signal ${String(signal)}`;
  if (stdout.includes(OWN_EXIT_MARK)) return `ended by itself (${how})`;
  if (platform === "win32") return code === 1 && signal === null ? "killed" : `ended (${how})`;
  return signal === "SIGKILL" ? "killed" : `ended (${how})`;
}
