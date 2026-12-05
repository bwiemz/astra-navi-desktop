import { resolve, sep } from "node:path";

/**
 * Data folders that nothing in this process may write to any more.
 *
 * A profile restore replaces her data folder whole and then restarts the app. Whatever was
 * still running when it began (a reply being finished, a note being written up, a setting
 * being saved) must not write its own, older state over what was restored. She is stopped
 * first (`AstraDaemon.quiesceForProfileReplace`), and then the folder is frozen here, so a
 * write that was missed fails instead of landing. The freeze lasts until the process ends:
 * the restart is what reads the restored profile.
 *
 * These writers ask `assertDataDirWritable` before they write: the sealed store (every
 * `.enc` file, the key slots, a key change), her database when it is opened, her settings,
 * and the state files that are plain by design (exclusions, standing orders, the play
 * log, a `SealedDocument` or `SealedLog` with no store). Not covered: the plain `.json`
 * forms of her lists (reminders, agenda, routines, missions, notes, archive), which are
 * only written when there is no sealed store, and a daemon always has one; and a database
 * handle that was already open, which is why the daemon is shut down before the freeze.
 * The restore itself writes with its own functions, which do not ask.
 */
const frozen = new Map<string, string>();

/** A write to a data folder that was frozen for a restore. */
export class DataDirFrozenError extends Error {
  readonly code = "EDATADIRFROZEN";

  constructor(why: string) {
    super(`Nothing more is written to her data folder: ${why}`);
    this.name = "DataDirFrozenError";
  }
}

/**
 * She could not be stopped for a restore. `restartNeeded` is false when she was only asked
 * to stop and goes on as before, and true when she was already being shut down: nothing
 * was replaced either way, but the app has to restart to work again.
 */
export class ProfileQuiesceError extends Error {
  readonly restartNeeded: boolean;

  constructor(message: string, restartNeeded: boolean) {
    super(message);
    this.name = "ProfileQuiesceError";
    this.restartNeeded = restartNeeded;
  }
}

/** From now on every write under `dir` by this process is refused, saying `why`. */
export function freezeDataDir(dir: string, why: string): void {
  frozen.set(resolve(dir), why);
}

export function isDataDirFrozen(dir: string): boolean {
  return frozen.has(resolve(dir));
}

/** Throws `DataDirFrozenError` when `path` is a frozen data folder or lies inside one. */
export function assertDataDirWritable(path: string): void {
  if (frozen.size === 0) return;
  const target = resolve(path);
  for (const [dir, why] of frozen) {
    if (target === dir || target.startsWith(`${dir}${sep}`)) throw new DataDirFrozenError(why);
  }
}
