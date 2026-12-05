import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { HerStore } from "../src/core/store.ts";
import {
  boot,
  cleanUpRigs,
  makeRig,
  newDaemon,
  storeOf,
  type Rig,
} from "./helpers/keysAndCopiesRig.ts";

/**
 * After an upgrade from a version that sealed nothing, the plain files it left are hers, and
 * are brought in once, whichever program of hers is the first to open her key on the folder:
 * the daemon, the `astra` CLI on its own, or a tool that opens her store and writes one sealed
 * file before her daemon has ever started there. None of them may make the next one take those
 * files for planted.
 */

afterEach(cleanUpRigs);

const json = (value: unknown): string => JSON.stringify(value);

const JOURNAL = json({
  version: 1,
  turns: [{ at: "2026-11-04T09:00:00.000Z", said: "Older words", reply: "ok", did: [] }],
});

/** A folder as a version that sealed nothing left it: a journal, reply records, her.db. */
async function olderPlainFolder(rig: Rig): Promise<void> {
  await mkdir(rig.dataDir, { recursive: true, mode: 0o700 });
  await writeFile(join(rig.dataDir, "journal.json"), JOURNAL, { mode: 0o600 });
  await writeFile(join(rig.dataDir, "traces.jsonl"), `${json({ said: "Older trace" })}\n`);
  const dir = await mkdtemp(join(tmpdir(), "astra-first-program-db-"));
  try {
    const store = new HerStore(join(dir, "her.db"));
    store.run(
      "INSERT INTO turns (said, reply, meta) VALUES (?, ?, ?)",
      "Older turn",
      "ok",
      json({ at: "2026-11-04T09:00:00.000Z", outside: 0 }),
    );
    store.settle();
    store.close();
    await writeFile(join(rig.dataDir, "her.db"), readFileSync(join(dir, "her.db")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Her daemon, started after that first program: everything the older version left is hers. */
async function expectAllBroughtIn(rig: Rig): Promise<void> {
  const daemon = await boot(rig);
  expect(daemon.getLearner()?.waiting).toBe(1);
  expect(await daemon.getTraceFile().readAll()).toEqual([{ said: "Older trace" }]);
  expect(
    daemon
      .getArchive()
      ?.latest(10)
      .map((turn) => turn.said),
  ).toContain("Older turn");
  expect(daemon.getLegacyLeftBehind()).toEqual([]);
  await daemon.stop();
  for (const name of ["journal.json", "traces.jsonl"]) {
    expect(existsSync(join(rig.dataDir, name)), name).toBe(false);
  }
}

describe("the first program of hers to open her key on an older version's plain folder", () => {
  it("the astra CLI on its own, before her daemon ever started there", async () => {
    const rig = await makeRig("astra-first-program-cli-");
    await olderPlainFolder(rig);
    const out: string[] = [];
    const code = await runCli(["config", "show", "--standalone"], {
      stdout: { write: (chunk) => void out.push(chunk) },
      stderr: { write: () => undefined },
      createDaemon: () => newDaemon(rig),
      dataDir: rig.dataDir,
    });
    expect(code).toBe(0);
    await expectAllBroughtIn(rig);
  }, 120_000);

  it("a tool that opens her store and writes one sealed file, before her daemon ever started", async () => {
    const rig = await makeRig("astra-first-program-tool-");
    await olderPlainFolder(rig);
    const tool = storeOf(rig);
    tool.verifyKeyAccess();
    await tool.writeEncrypted("search-count.enc", json({ month: "2026-12", count: 0 }));
    await expectAllBroughtIn(rig);
  }, 120_000);
});
