import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore, UnsealedRowsRefusedError } from "../src/core/encryptedStore.ts";
import { HerStore, LAYOUT_VERSION } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { auditHerDb, EXPECT_BACK, readBack, type Exercised } from "./helpers/zpDataDir.ts";

/**
 * Her records are opened by more than one program: the app, the background service, and the
 * `astra` command. When a new version first starts, two of them can open an older her.db at
 * the same moment. Each must end up open on the one database brought forward once, the second
 * waiting for the first rather than failing to start (a failed start counts towards Safe Mode).
 *
 * Each opener here is its own process (`helpers/herStoreOpener.ts`), as they are on a real
 * machine. The test holds the database's write lock while both start, so that both have read
 * the older layout before either can change it: the moment the race needs, made certain
 * instead of left to chance. `fixtures/layout5-data-dir` is a data folder an older version
 * (layout 5) left; see `zpHerDbRows.test.ts`.
 */

const FIXTURE = fileURLToPath(new URL("./fixtures/layout5-data-dir", import.meta.url));
const FIXTURE_PASSPHRASE = "layout5-fixture-passphrase-not-a-secret";
const OPENER = fileURLToPath(new URL("./helpers/herStoreOpener.ts", import.meta.url));

const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface OpenerReport {
  layout?: number;
  opened?: { stepsRun: number; sealedRows: boolean };
  rows?: Record<string, number>;
  error?: string;
}

interface Opener {
  /** Resolves once the opener is about to open her.db. */
  opening: Promise<void>;
  /** What it found, once it has exited. */
  done: Promise<{ code: number | null; report: OpenerReport; stderr: string }>;
}

function startOpener(dataDir: string): Opener {
  const child = spawn(process.execPath, [OPENER, dataDir], {
    env: { ...process.env, HER_STORE_OPENER_PASSPHRASE: FIXTURE_PASSPHRASE },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let stdout = "";
  let stderr = "";
  let announced: () => void = () => undefined;
  const opening = new Promise<void>((resolve) => {
    announced = resolve;
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
    if (stdout.includes('{"opening":true}')) announced();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const done = new Promise<{ code: number | null; report: OpenerReport; stderr: string }>(
    (resolve) => {
      child.on("exit", (code) => {
        announced();
        const last = stdout.trim().split("\n").at(-1) ?? "{}";
        let report: OpenerReport;
        try {
          report = JSON.parse(last) as OpenerReport;
        } catch {
          report = { error: `unreadable report: ${last}` };
        }
        resolve({ code, report, stderr });
      });
    },
  );
  return { opening, done };
}

/** A copy of the older version's data folder, in a temporary place. */
async function olderDataDir(): Promise<{ root: string; dataDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "astra-herdb-race-"));
  dirs.push(root);
  const dataDir = join(root, "data");
  cpSync(join(FIXTURE, "data"), dataDir, { recursive: true });
  await mkdir(join(root, "workspace"), { recursive: true });
  return { root, dataDir };
}

const backupsIn = (dataDir: string): string[] =>
  readdirSync(dataDir).filter((name) => name.startsWith("pre-migration."));

/**
 * Holds her.db's write lock, as a program bringing it forward does, until `release`. Both
 * openers are started while it is held, and it is let go `holdMs` after both have set their
 * copy of the older database aside and gone on to open it.
 */
async function raceTwoOpeners(dataDir: string, holdMs: number): Promise<OpenerReport[]> {
  const holder = new DatabaseSync(join(dataDir, "her.db"));
  holder.exec("BEGIN IMMEDIATE");
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    holder.exec("ROLLBACK");
    holder.close();
  };
  try {
    const openers = [startOpener(dataDir), startOpener(dataDir)];
    await Promise.all(openers.map((opener) => opener.opening));
    // Each sets a sealed copy of the older database aside before it opens it.
    const deadline = Date.now() + 30_000;
    while (backupsIn(dataDir).length < 2 && Date.now() < deadline) await sleep(25);
    await sleep(holdMs);
    release();
    const results = await Promise.all(openers.map((opener) => opener.done));
    for (const { code, report, stderr } of results) {
      expect({ code, error: report.error, stderr: code === 0 ? "" : stderr }).toEqual({
        code: 0,
        error: undefined,
        stderr: "",
      });
    }
    return results.map((result) => result.report);
  } finally {
    release();
  }
}

/** Starts her on the folder and reads everything the older version had back through her. */
async function expectEverythingStillHers(root: string, dataDir: string): Promise<void> {
  const madeWith = JSON.parse(readFileSync(join(FIXTURE, "made-with.json"), "utf8")) as Pick<
    Exercised,
    "expectBack"
  >;
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: join(root, "workspace"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: FIXTURE_PASSPHRASE,
  });
  try {
    await daemon.start();
    expect(await readBack(daemon, madeWith)).toEqual(EXPECT_BACK);
  } finally {
    await daemon.stop();
  }
  expect(auditHerDb(join(dataDir, "her.db")).problems).toEqual([]);
}

describe("two programs opening an older her.db at the same time", () => {
  it("both open it, on the same rows, and it is brought forward and sealed once", async () => {
    const { root, dataDir } = await olderDataDir();
    const reports = await raceTwoOpeners(dataDir, 400);

    for (const report of reports) expect(report.layout).toBe(LAYOUT_VERSION);
    // The same database: the same rows, seen by each.
    expect(reports[1]?.rows).toEqual(reports[0]?.rows);
    expect(reports[0]?.rows?.["episodes"]).toBeGreaterThan(0);
    // One of them brought it forward and sealed it; the other found that done.
    const work = reports
      .map((report) => report.opened)
      .sort((a, b) => (b?.stepsRun ?? 0) - (a?.stepsRun ?? 0));
    expect(work).toEqual([
      { stepsRun: LAYOUT_VERSION - 5, sealedRows: true },
      { stepsRun: 0, sealedRows: false },
    ]);

    await expectEverythingStillHers(root, dataDir);
  }, 180_000);

  it("waits for another program that holds the database longer than a moment", async () => {
    const { root, dataDir } = await olderDataDir();
    // Longer than the two seconds a write waits for another program once she is running.
    const reports = await raceTwoOpeners(dataDir, 3_500);
    for (const report of reports) expect(report.layout).toBe(LAYOUT_VERSION);
    await expectEverythingStillHers(root, dataDir);
  }, 180_000);
});

describe("whether her rows need sealing is decided under the write lock", () => {
  /**
   * Two connections to one file in this process. SQLite's locks belong to a connection, not to
   * a process, so this is the same race as between two programs; here the moment between one
   * connection's look at the database and its taking the lock is made certain with a hook.
   */
  it("refuses rows found unsealed after another program sealed everything, instead of sealing and trusting them", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-herdb-marker-"));
    dirs.push(root);
    const file = join(root, "her.db");
    const enc = new EncryptedStore({ dataDir: root, passphrase: "marker-race-not-a-secret" });
    const late = new HerStore(file, { encryptedStore: enc });
    const raw = new DatabaseSync(file);
    try {
      // As an older version left it: a plain turn, and no record yet that every row was sealed.
      raw.exec("DELETE FROM brought_over WHERE what LIKE 'sealed-rows:%'");
      raw
        .prepare("INSERT INTO turns (said, reply, meta) VALUES (?, ?, ?)")
        .run("older words", "older reply", JSON.stringify({ at: "2026-11-01T10:00:00.000Z" }));

      // Between `late`'s look and its lock: another program opens the file and seals it all,
      // then a plain row turns up that this program did not write.
      const together = late.together.bind(late);
      let interleaved = false;
      late.together = <Result>(work: () => Result): Result => {
        if (!interleaved) {
          interleaved = true;
          new HerStore(file, { encryptedStore: enc }).close();
          raw
            .prepare("INSERT INTO turns (said, reply, meta) VALUES (?, ?, ?)")
            .run(
              "planted words",
              "planted reply",
              JSON.stringify({ at: "2026-12-01T10:00:00.000Z" }),
            );
        }
        return together(work);
      };

      expect(() => late.migratePlaintextToSealedIfNeeded()).toThrow(UnsealedRowsRefusedError);
      expect(interleaved).toBe(true);
      // Nothing was changed: the planted row is still as it was found, not sealed as hers.
      expect(raw.prepare("SELECT said FROM turns ORDER BY id").all()).toEqual([
        { said: expect.stringMatching(/^enc:v1:/) as unknown },
        { said: "planted words" },
      ]);
    } finally {
      raw.close();
      late.close();
    }
  });
});
