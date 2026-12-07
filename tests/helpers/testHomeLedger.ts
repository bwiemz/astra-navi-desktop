/**
 * The run's list of test homes, and the global setup that removes, when the run ends, each one
 * still there.
 *
 * Every test file gets a home of its own (`testHome.ts`), made as the setup module loads, and
 * removed by the setup's `afterAll` when the file ends. But Vitest runs no `afterAll` for a file
 * whose tests are all skipped, nor for one that fails to load, nor for one whose process was
 * stopped: a full Windows run left a home in %TEMP% for each of seven skipped files. A process
 * cannot clean up after itself as it ends either: Vitest stops each file's process with a signal
 * (on Windows, by terminating it), and no exit handler runs then.
 *
 * So each file writes its home down here as it makes it, and Vitest's main process, which
 * outlives every file, removes the ones still there when the run ends. Only those: a folder is
 * removed only when it is the very folder a file of this run wrote down (the same volume, file
 * id and creation time, not merely the same name), and only an `h-` folder in the run's own
 * temporary folder. Nothing else in the temporary folder is looked at: other runs' homes are
 * theirs.
 *
 * Loaded by Vitest's main process: nothing here runs on import.
 */
import { randomBytes } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";

/** Where the run's list is: a folder the global setup made, one file per home. */
export const TEST_HOME_LEDGER_ENV = "ASTRA_TEST_HOME_LEDGER";

/**
 * A folder a test file makes for itself, by name: its home as `testHome.ts` makes it (`h-`), or the
 * network guard's log folder (`setupNetworkGuard.ts`, made before the home takes over the
 * temporary folder, so in the real one), each with `mkdtemp`'s six letters and digits. A file whose
 * tests all skip removes neither; a Windows PC had piled up the guard's folders in %TEMP% before
 * they were written down here too. The set-up's other folders are made inside the home.
 */
const HOME_NAME = /^(?:h-|astra-navi-netguard-)[A-Za-z0-9]{6}$/;

/** What a file wrote down about its home. */
interface LedgerEntry {
  home: string;
  /** The folder's identity when it was made, so that only that folder is ever removed. */
  identity: string;
}

/** The volume, file id and creation time of `path`, exactly; null when nothing is there. */
function identityOf(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true });
    if (!stat.isDirectory()) return null;
    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  } catch {
    return null;
  }
}

/**
 * Writes `home` down in the run's list, when the run has one (`TEST_HOME_LEDGER_ENV`). A config
 * without the global setup has none; then the file's own `afterAll` is all that removes it.
 * Never throws: a list that cannot be written to is said so loudly, and the file runs on (mine:
 * its own `afterAll` still removes its home, and its tests' results are no less true).
 */
export function recordTestHome(home: string, env: NodeJS.ProcessEnv = process.env): void {
  const ledger = env[TEST_HOME_LEDGER_ENV];
  const identity = identityOf(home);
  if (!ledger || identity === null) return;
  const entry: LedgerEntry = { home, identity };
  // One file each: the files of a run write here at the same time.
  const name = `${basename(home)}-${process.pid}-${randomBytes(4).toString("hex")}.json`;
  try {
    writeFileSync(join(ledger, name), JSON.stringify(entry), { mode: 0o600 });
  } catch (error) {
    process.stderr.write(
      `\nTest home ${home} could not be written down in the run's list (${ledger}): ${String(error)}. If this file runs no cleanup of its own (all its tests skipped), it is left behind.\n`,
    );
  }
}

/** How long, in turn, removing a folder waits for what still holds a file in it to let go. */
const REMOVAL_WAITS_MS: readonly number[] = [50, 100, 200, 400, 800, 1200, 1600];

/**
 * Removes `folder`, trying again while something still holds a file in it. Windows will not
 * delete a file that is open, or a folder a process works in, and says so with whichever code
 * it pleases (EBUSY, EPERM, ENOTEMPTY, …); a process just stopped lets its files go only as it
 * finishes exiting. Any failure is tried again (mine: waiting costs time only while removal
 * fails). Never throws: the last failure is returned, or null once the folder is gone.
 */
export async function removePatiently(
  folder: string,
  remove: (folder: string) => void = (path) => rmSync(path, { recursive: true, force: true }),
  waits: readonly number[] = REMOVAL_WAITS_MS,
): Promise<Error | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      remove(folder);
      return null;
    } catch (error) {
      const wait = waits[attempt];
      if (wait === undefined) return error instanceof Error ? error : new Error(String(error));
      await new Promise((done) => setTimeout(done, wait));
    }
  }
}

/** Every spelling of `path`: on Windows the temporary folder is often given in 8.3 short form. */
function formsOf(path: string): string[] {
  const forms = [resolve(path)];
  for (const real of [realpathSync.native, realpathSync]) {
    try {
      forms.push(real(path));
    } catch {
      // Not there: the given form stands.
    }
  }
  return [...new Set(forms)];
}

/** Whether `path` is `folder` or inside it, in any case where the system ignores case. */
function within(path: string, folder: string): boolean {
  const fold = (name: string): string =>
    process.platform === "win32" || process.platform === "darwin" ? name.toLowerCase() : name;
  const [inner, outer] = [fold(path), fold(folder)];
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : `${outer}${sep}`);
}

function readEntry(file: string): LedgerEntry | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<LedgerEntry>;
    return typeof parsed.home === "string" && typeof parsed.identity === "string"
      ? { home: parsed.home, identity: parsed.identity }
      : null;
  } catch {
    return null;
  }
}

/**
 * Removes each home in `ledger` that is still there and is the folder its file wrote down, in
 * `tempRoot`. Never throws: returns a line for each one left, and why.
 */
export async function removeHomesLeft(
  ledger: string,
  tempRoot: string,
  remove: (folder: string) => Promise<Error | null> = (folder) => removePatiently(folder),
): Promise<string[]> {
  const left: string[] = [];
  let names: string[];
  try {
    names = readdirSync(ledger);
  } catch (error) {
    return [`The list of test homes (${ledger}) could not be read: ${String(error)}`];
  }
  const roots = formsOf(tempRoot);
  const homes: string[] = [];
  for (const name of names) {
    const entry = readEntry(join(ledger, name));
    if (entry === null) {
      left.push(`${join(ledger, name)}: not an entry this list holds; nothing was removed for it`);
      continue;
    }
    const { home } = entry;
    const now = identityOf(home);
    // Gone: its own file removed it. Another folder by that name: not this run's.
    if (now === null || now !== entry.identity) continue;
    const inRunTemp = formsOf(home).some((form) => roots.some((root) => within(form, root)));
    if (!isAbsolute(home) || !HOME_NAME.test(basename(home)) || !inRunTemp) {
      left.push(`${home}: not a test home in ${tempRoot}, so not removed`);
      continue;
    }
    homes.push(home);
  }
  // Side by side: each one held waits a few seconds for what holds it, and they need not add up.
  await Promise.all(
    homes.map(async (home) => {
      const failure = await remove(home);
      if (failure !== null) left.push(`${home} (${failure.message})`);
    }),
  );
  return left;
}

/**
 * Vitest's global setup: makes the run's list, and when the run ends removes every home still
 * there, naming loudly any it cannot. A home cannot be removed while something holds a file in
 * it; by the end of the run the processes of the files that made them have been stopped.
 */
export function setup(): () => Promise<void> {
  const tempRoot = tmpdir();
  const ledger = mkdtempSync(join(tempRoot, "astra-test-homes-"));
  const before = process.env[TEST_HOME_LEDGER_ENV];
  // Read by each file's process, which Vitest starts with this process's environment.
  process.env[TEST_HOME_LEDGER_ENV] = ledger;
  return async () => {
    if (before === undefined) Reflect.deleteProperty(process.env, TEST_HOME_LEDGER_ENV);
    else process.env[TEST_HOME_LEDGER_ENV] = before;
    const left = await removeHomesLeft(ledger, tempRoot);
    // Never throws: Vitest would count it as an error of the run, failing one that passed.
    const failure = await removePatiently(ledger);
    if (failure !== null) left.push(`${ledger}, the list itself (${failure.message})`);
    if (left.length > 0) {
      process.stderr.write(
        `\nTest homes NOT removed when the run ended (something still holds a file in each, or it is not one this run made): ${left.join("; ")}. Remove each once nothing holds it.\n`,
      );
    }
  };
}
