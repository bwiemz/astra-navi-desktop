import { cpSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { recoverEncryptedStoreAccess } from "../src/core/keyRecovery.ts";
import { HerStore, LAYOUT_VERSION } from "../src/core/store.ts";
import { APP_HER_STORE_OPEN, AstraDaemon, HER_STORE_WAIT_NOTICE } from "../src/daemon/runtime.ts";
import { memoryKeyring, PROBE } from "./helpers/zpDataDir.ts";

/**
 * The app runs her daemon in its own main process. When the background service (or the `astra`
 * command) holds her.db, bringing an older one up to date, opening it waits for that, up to two
 * minutes. The command and the service may wait with their thread; the app may not: its thread
 * is the whole app. Started with the options the app passes (`APP_HER_STORE_OPEN`), she waits
 * without holding the thread for more than about a second at a time, says she is waiting, opens
 * once the other program lets go, gives up with the named error after the limit, and gives the
 * wait up when she is stopped; and none of it writes anything while she waits.
 *
 * The other program is a connection in this test holding her.db's write lock, as one bringing
 * it forward does (see `herDbConcurrentOpen.test.ts`). `fixtures/layout5-data-dir` is a data
 * folder an older version (layout 5) left, so opening it has to take that lock.
 */

const FIXTURE = fileURLToPath(new URL("./fixtures/layout5-data-dir", import.meta.url));
const FIXTURE_PASSPHRASE = "layout5-fixture-passphrase-not-a-secret";
/** "About a second": one try (half a second) and the look before it, on a busy machine. */
const LONGEST_HOLD_MS = 1_500;
/**
 * A timer due every 50 ms, over three seconds of waiting, runs at least this often: a try holds
 * the thread for half a second and then leaves it free for a quarter, so a third of the time,
 * about 20 runs; half that leaves room for a busy machine and still shows it turning throughout.
 */
const MIN_TICKS_IN_3_S = 10;

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A copy of the older version's data folder, in a temporary place. */
async function olderDataDir(): Promise<{ root: string; dataDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "astra-herdb-wait-"));
  dirs.push(root);
  const dataDir = join(root, "data");
  cpSync(join(FIXTURE, "data"), dataDir, { recursive: true });
  await mkdir(join(root, "workspace"), { recursive: true });
  return { root, dataDir };
}

/** Holds her.db's write lock, as another program bringing it forward does, until `release`. */
function holdHerDb(dataDir: string): { release: () => void } {
  const holder = new DatabaseSync(join(dataDir, "her.db"));
  holder.exec("BEGIN IMMEDIATE");
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    holder.exec("ROLLBACK");
    holder.close();
  };
  cleanups.push(release);
  return { release };
}

/**
 * Reads her.db, as another program in the middle of reading it does, until `release`. It does
 * not stop her bringing the file forward; it stops her clearing out, afterwards, what that
 * left behind (the pages the rows had before they were sealed, and the side file).
 */
function readHerDb(dataDir: string): { release: () => void } {
  const reader = new DatabaseSync(join(dataDir, "her.db"));
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM sqlite_master").get();
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    reader.exec("COMMIT");
    reader.close();
  };
  cleanups.push(release);
  return { release };
}

/** Measures how long the thread went without running a timer due every `everyMs`. */
function watchTheThread(everyMs = 50): {
  restart(): void;
  readonly longestMs: number;
  readonly ticks: number;
} {
  let last = performance.now();
  let longestMs = 0;
  let ticks = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    longestMs = Math.max(longestMs, now - last);
    last = now;
    ticks += 1;
  }, everyMs);
  cleanups.push(() => clearInterval(timer));
  return {
    restart() {
      last = performance.now();
      longestMs = 0;
      ticks = 0;
    },
    // The time since the last timer counts too: a thread just let go may not have run it yet.
    get longestMs() {
      return Math.max(longestMs, performance.now() - last);
    },
    get ticks() {
      return ticks;
    },
  };
}

async function until(done: () => boolean, withinMs: number, what: string): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${withinMs} ms`);
    await sleep(25);
  }
}

/** Every file and folder under `dir`, with each file's size. */
function folderState(dir: string): Record<string, number | "dir"> {
  const out: Record<string, number | "dir"> = {};
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const full = join(at, entry.name);
      const rel = relative(dir, full);
      if (entry.isDirectory()) {
        out[rel] = "dir";
        walk(full);
      } else {
        out[rel] = statSync(full).size;
      }
    }
  };
  walk(dir);
  return out;
}

const backupsIn = (dataDir: string): string[] =>
  readdirSync(dataDir).filter((name) => name.startsWith("pre-migration."));

/** Her daemon, started as the app starts it: with the app's way of opening her.db. */
function asTheAppStartsHer(
  root: string,
  dataDir: string,
  herStoreOpen: { yielding?: boolean; waitMs?: number },
): { daemon: AstraDaemon; notices: string[] } {
  const notices: string[] = [];
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: join(root, "workspace"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: FIXTURE_PASSPHRASE,
    herStoreOpen,
    uiBridge: { onShowNotice: (text) => notices.push(text) },
  });
  cleanups.push(() => daemon.stop());
  return { daemon, notices };
}

/** Starts her and waits until she says she is waiting for her.db, which she must, still starting. */
async function startUntilSheSaysSheWaits(
  daemon: AstraDaemon,
  notices: readonly string[],
  thread: { readonly longestMs: number },
): Promise<{ starting: Promise<void>; settled: () => boolean }> {
  let settled = false;
  const starting = daemon.start().finally(() => {
    settled = true;
  });
  starting.catch(() => undefined);
  await until(() => notices.length > 0 || settled, 60_000, "a notice that she is waiting");
  expect(
    settled,
    `her start ended before she said she was waiting; the thread went ${Math.round(thread.longestMs)} ms without running a timer`,
  ).toBe(false);
  expect(notices).toEqual([HER_STORE_WAIT_NOTICE]);
  return { starting, settled: () => settled };
}

describe("the app waits for her.db without stopping its thread", () => {
  it("keeps the thread turning while another program holds her.db, says she is waiting, and opens once it lets go", async () => {
    const { root, dataDir } = await olderDataDir();
    const { release } = holdHerDb(dataDir);
    const { daemon, notices } = asTheAppStartsHer(root, dataDir, APP_HER_STORE_OPEN);
    const thread = watchTheThread();
    const { starting, settled } = await startUntilSheSaysSheWaits(daemon, notices, thread);

    // Longer than the two seconds a write waits once she is running: several tries.
    thread.restart();
    await sleep(3_000);
    expect(settled()).toBe(false);
    expect(thread.longestMs).toBeLessThan(LONGEST_HOLD_MS);
    expect(thread.ticks).toBeGreaterThanOrEqual(MIN_TICKS_IN_3_S);

    release();
    await starting;
    const store = daemon.getStore();
    expect(store?.isOpen).toBe(true);
    expect(store?.one<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(
      LAYOUT_VERSION,
    );
    // A copy of the older file was set aside before it was changed, once, however many tries.
    expect(backupsIn(dataDir)).toHaveLength(1);
    expect(notices).toHaveLength(1);
  }, 180_000);

  it("keeps the thread turning while another program reads her.db as she brings it forward, and clears out what that left once it is done", async () => {
    const { root, dataDir } = await olderDataDir();
    const { release } = readHerDb(dataDir);
    const { daemon, notices } = asTheAppStartsHer(root, dataDir, APP_HER_STORE_OPEN);
    const thread = watchTheThread();
    const { starting, settled } = await startUntilSheSaysSheWaits(daemon, notices, thread);
    // Let the try under way when she said so finish: from then on, waiting writes nothing.
    await sleep(1_000);
    const before = folderState(dataDir);

    thread.restart();
    await sleep(3_000);
    expect(settled()).toBe(false);
    expect(thread.longestMs).toBeLessThan(LONGEST_HOLD_MS);
    expect(thread.ticks).toBeGreaterThanOrEqual(MIN_TICKS_IN_3_S);
    expect(folderState(dataDir)).toEqual(before);

    release();
    await starting;
    const store = daemon.getStore();
    // The try that brought it forward was not the one that opened it: what it did still counts.
    expect(store?.openedWith).toEqual({ stepsRun: LAYOUT_VERSION - 5, sealedRows: true });
    // The pages the rows had before they were sealed were let go, and that is no longer owed.
    expect(store?.one<{ freelist_count: number }>("PRAGMA freelist_count")?.freelist_count).toBe(0);
    expect(store?.vacuumOwed()).toBe(false);
    expect(backupsIn(dataDir)).toHaveLength(1);
    expect(notices).toHaveLength(1);
  }, 180_000);

  it("checks her key once however many tries it waits, so no later try reads a copy of her.db", async () => {
    // While another program reads her.db, what bringing it forward wrote stays in the side file,
    // and checking her key with the side file full reads a copy of the whole file. Done at every
    // try, that held the thread for over two seconds on a busy Windows machine.
    const { dataDir } = await olderDataDir();
    const { release } = readHerDb(dataDir);
    const encryptedStore = new EncryptedStore({ dataDir, passphrase: FIXTURE_PASSPHRASE });
    const keyChecks = vi.spyOn(encryptedStore, "verifyKeyAccess");
    // Every try that gets as far as the vacuum asks whether it is owed.
    const vacuumLooks = vi.spyOn(HerStore.prototype, "vacuumOwed");
    cleanups.push(() => vacuumLooks.mockRestore());
    let settled = false;
    const opening = HerStore.open(
      join(dataDir, "her.db"),
      { encryptedStore },
      { tryMs: 100, pauseMs: 25 },
    ).finally(() => {
      settled = true;
    });
    opening.catch(() => undefined);
    // However the test ends, the reader lets go and what was opened is closed.
    cleanups.push(async () => {
      release();
      (await opening.catch(() => null))?.close();
    });

    await until(() => vacuumLooks.mock.calls.length >= 4 || settled, 60_000, "four tries");
    expect(settled).toBe(false);
    expect(keyChecks).toHaveBeenCalledTimes(1);

    release();
    const store = await opening;
    expect(store.vacuumOwed()).toBe(false);
    expect(keyChecks).toHaveBeenCalledTimes(1);
  }, 180_000);

  it("counts its limit from the try that first finds her.db held, so a slow first try still says she is waiting", async () => {
    // The first try does her own work before it waits: her key, a look at the older file, a copy
    // of it. Counted from before that, on a busy Windows machine it took a short limit's whole
    // length, and she gave up held "for longer than" a limit she had not waited, having said
    // nothing. Here her key check alone takes three times the limit, however fast the machine.
    const { dataDir } = await olderDataDir();
    holdHerDb(dataDir);
    const encryptedStore = new EncryptedStore({ dataDir, passphrase: FIXTURE_PASSPHRASE });
    const limitMs = 300;
    const checkKey = encryptedStore.verifyKeyAccess.bind(encryptedStore);
    vi.spyOn(encryptedStore, "verifyKeyAccess").mockImplementation(() => {
      const until = performance.now() + 3 * limitMs;
      while (performance.now() < until) {
        // Her own work, on the thread, slow.
      }
      return checkKey();
    });
    let waiting = 0;
    const failure = await HerStore.open(
      join(dataDir, "her.db"),
      { encryptedStore, openWaitMs: limitMs },
      { onWaiting: () => (waiting += 1) },
    ).then(
      (store) => {
        store.close();
        return null;
      },
      (error: unknown) => error,
    );
    expect(waiting).toBe(1);
    expect(failure).toMatchObject({
      name: "HerStoreHeldError",
      message: expect.stringContaining("for longer than 300 ms") as unknown,
    });
  }, 60_000);

  it("gives up with the named error after the limit, having written nothing while it waited", async () => {
    const { root, dataDir } = await olderDataDir();
    holdHerDb(dataDir);
    const { daemon, notices } = asTheAppStartsHer(root, dataDir, {
      ...APP_HER_STORE_OPEN,
      waitMs: 2_500,
    });
    const thread = watchTheThread();
    const { starting } = await startUntilSheSaysSheWaits(daemon, notices, thread);
    const told = Date.now();
    const before = folderState(dataDir);
    const herDbBefore = readFileSync(join(dataDir, "her.db"));
    thread.restart();

    const failure = await starting.then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      name: "HerStoreHeldError",
      code: "HER_STORE_HELD",
      message: expect.stringMatching(/held by another program of hers for longer than/) as unknown,
    });
    expect(Date.now() - told).toBeLessThan(10_000);
    expect(thread.longestMs).toBeLessThan(LONGEST_HOLD_MS);
    expect(daemon.getStore()).toBeNull();
    expect(folderState(dataDir)).toEqual(before);
    expect(readFileSync(join(dataDir, "her.db")).equals(herDbBefore)).toBe(true);
    expect(backupsIn(dataDir)).toHaveLength(1);
  }, 180_000);

  it("gives the wait up when she is stopped: nothing is opened, nothing is left, and the next start opens it", async () => {
    const { root, dataDir } = await olderDataDir();
    const { release } = holdHerDb(dataDir);
    const { daemon, notices } = asTheAppStartsHer(root, dataDir, APP_HER_STORE_OPEN);
    const { starting } = await startUntilSheSaysSheWaits(daemon, notices, watchTheThread());
    const names = Object.keys(folderState(dataDir)).sort();
    const herDbBefore = readFileSync(join(dataDir, "her.db"));

    await daemon.stop();
    await expect(starting).rejects.toMatchObject({ name: "AbortError" });
    expect(daemon.getStore()).toBeNull();
    expect(Object.keys(folderState(dataDir)).sort()).toEqual(names);
    release();
    await sleep(1_000);
    expect(daemon.getStore()).toBeNull();
    // With the other program gone nothing holds her.db open, hers included: SQLite has removed
    // the side files it made for them.
    expect(Object.keys(folderState(dataDir)).sort()).toEqual(
      names.filter((name) => name !== "her.db-wal" && name !== "her.db-shm"),
    );
    expect(readFileSync(join(dataDir, "her.db")).equals(herDbBefore)).toBe(true);

    // Nothing was left half done: the next start, as the command or the service starts her, opens it.
    const next = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: join(root, "workspace"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: FIXTURE_PASSPHRASE,
    });
    cleanups.push(() => next.stop());
    await next.start();
    expect(
      next.getStore()?.one<{ user_version: number }>("PRAGMA user_version")?.user_version,
    ).toBe(LAYOUT_VERSION);
  }, 180_000);

  it("a stop that comes while she is still starting, before her.db is reached, leaves it unopened", async () => {
    const { root, dataDir } = await olderDataDir();
    const herDbBefore = readFileSync(join(dataDir, "her.db"));
    const { daemon } = asTheAppStartsHer(root, dataDir, APP_HER_STORE_OPEN);

    // The app quits as soon as it has begun starting her.
    const starting = daemon.start();
    const stopping = daemon.stop();
    await expect(starting).rejects.toMatchObject({ name: "AbortError" });
    await stopping;
    expect(daemon.getStore()).toBeNull();
    expect(readFileSync(join(dataDir, "her.db")).equals(herDbBefore)).toBe(true);
    expect(readdirSync(dataDir).filter((name) => name.startsWith("her.db-"))).toEqual([]);
    expect(backupsIn(dataDir)).toEqual([]);
  }, 180_000);

  it("recovering her data in Settings, which re-seals her.db, waits without stopping the thread too", async () => {
    const { dataDir } = await olderDataDir();
    const { release } = holdHerDb(dataDir);
    const thread = watchTheThread();

    let settled = false;
    // What Settings calls, in the app's main process, when the passphrase is used to get back in.
    const recovering = recoverEncryptedStoreAccess({
      dataDir,
      recoveryPassphrase: FIXTURE_PASSPHRASE,
      keyring: memoryKeyring(),
      secretBackend: PROBE,
    }).finally(() => {
      settled = true;
    });
    recovering.catch(() => undefined);
    await sleep(1_000);
    expect(
      settled,
      `recovery ended while her.db was held; the thread went ${Math.round(thread.longestMs)} ms without running a timer`,
    ).toBe(false);
    thread.restart();
    await sleep(3_000);
    expect(settled).toBe(false);
    expect(thread.longestMs).toBeLessThan(LONGEST_HOLD_MS);

    release();
    await expect(recovering).resolves.toMatchObject({
      method: "passphrase",
      rotatedToKeyring: true,
    });
  }, 180_000);
});
