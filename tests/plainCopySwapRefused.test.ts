import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCEPT_UNSEALED_ROWS_ENV, EncryptedStore } from "../src/core/encryptedStore.ts";
import { SEALED_SINCE_FILE } from "../src/core/sealedSince.ts";
import { HerStore } from "../src/core/store.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  boot,
  cleanUpRigs,
  makeRig,
  newDaemon,
  scriptModel,
  storeOf,
} from "./helpers/keysAndCopiesRig.ts";
import { runPlainSwap, type PlainSwapRow } from "./helpers/plainSwapRig.ts";
import { OWN_LOGIC_ROWS } from "./helpers/plainSwapRowsOwnLogic.ts";
import { KEYS_AND_FOLDERS_ROWS } from "./helpers/plainSwapRowsKeysAndFolders.ts";

/**
 * Once her data is sealed, a plain file at the name of a file she keeps sealed (an older
 * version's name for it) is never read as hers, whatever kind it is: it is left in place,
 * untouched, and she starts without it, naming it among what was left behind, or her start is
 * refused the way that kind already refused one. The same for an older, plain her.db put in
 * place of hers. One row per kind, each through a real daemon on a data folder of its own.
 *
 * Which plain files are hers (those an older version left when her data was first sealed) is
 * noted in `sealed-since.enc`, sealed under her key: it cannot be forged without it, and
 * removing it lets nothing in.
 */

afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanUpRigs();
});

const json = (value: unknown): string => JSON.stringify(value);

/** The journal of turns not yet written up, as her learner keeps it. */
const journalText = (said: string): string =>
  json({ version: 1, turns: [{ at: "2026-11-04T09:00:00.000Z", said, reply: "ok", did: [] }] });

/** A plain her.db as an older version left it: one turn, in the clear. */
async function plainHerDb(canary: string): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "astra-plain-her-db-"));
  try {
    const store = new HerStore(join(dir, "her.db"));
    store.run(
      "INSERT INTO turns (said, reply, meta) VALUES (?, ?, ?)",
      `Turn about ${canary}`,
      "ok",
      json({ at: "2026-11-04T09:00:00.000Z", outside: 0 }),
    );
    store.settle();
    store.close();
    return readFileSync(join(dir, "her.db"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Kinds kept through `SealedDocument` / `SealedLog`, and her.db. */
const SHARED_ROWS: readonly PlainSwapRow[] = [
  {
    kind: "the conversation so far",
    plain: "conversation.json",
    bytes: (canary) =>
      json([
        { type: "user", text: `Remember ${canary}` },
        { type: "model", response: ["ok"] },
        { type: "user", text: "And this" },
        { type: "model", response: ["ok"] },
      ]),
    trigger: async (daemon) => {
      scriptModel(daemon);
      await daemon.getBrain()?.forgetLastTurn();
    },
    seen: (daemon) => Promise.resolve(daemon.getEngine()?.getHistory()),
  },
  {
    kind: "the journal of turns not yet written up",
    plain: "journal.json",
    bytes: (canary) => journalText(canary),
  },
  {
    kind: "the routines she noticed",
    plain: "routines.json",
    bytes: (canary) =>
      json({ version: 1, seen: { [canary]: ["2026-11-04T09:00:00.000Z"] }, offered: [] }),
  },
  {
    kind: "the reminders",
    plain: "reminders.json",
    bytes: (canary) =>
      json({
        version: 1,
        reminders: [{ id: "r-planted", text: canary, at: "2099-01-01T09:00:00.000Z" }],
      }),
    trigger: async (daemon) => daemon.getReminders()?.start(),
    seen: (daemon) => Promise.resolve(daemon.getReminders()?.list()),
  },
  {
    kind: "the agenda",
    plain: "agenda.json",
    bytes: (canary) =>
      json({
        version: 1,
        entries: [{ id: "a-planted", title: canary, start: "2099-01-01T09:00:00.000Z" }],
      }),
    seen: async (daemon) => daemon.getAgenda()?.between(new Date(0), new Date("2100-01-01")),
  },
  {
    kind: "the missions",
    plain: "missions.json",
    bytes: (canary) =>
      json({ version: 1, missions: [{ id: "m-planted", goal: canary, steps: [] }] }),
    trigger: async (daemon) => daemon.getMissionBoard()?.load(),
    seen: (daemon) => Promise.resolve(daemon.getMissionBoard()?.list()),
  },
  {
    kind: "what waits to be sent once she is online",
    plain: "offline-outbox.json",
    bytes: (canary) => json({ version: 1, jobs: [{ id: "o-planted", text: canary }] }),
    seen: async (daemon) => daemon.getOfflineCoordinator()?.listOutbox(),
  },
  {
    kind: "the web searches used this month",
    plain: "search-count.json",
    bytes: (canary) => json({ month: canary, count: 0 }),
  },
  {
    kind: "the MCP tool pins",
    plain: "mcp-tools.lock.json",
    bytes: (canary) => json({ version: 1, servers: { [canary]: { tools: {} } } }),
    trigger: async (daemon) => {
      await daemon.getMcpHub()?.lockfile.load();
    },
  },
  {
    kind: "the skills she compiled",
    plain: "compiled-skills.json",
    bytes: (canary) => json({ version: 1, skills: [{ id: "s-planted", name: canary }] }),
    seen: (daemon) => Promise.resolve(daemon.getCompiledSkills()?.list()),
  },
  {
    kind: "the phones paired with the Station",
    plain: "station/devices.json",
    bytes: (canary) => json({ version: 1, devices: [{ id: "d-planted", name: canary }] }),
  },
  {
    kind: "the Station sign-in",
    plain: "station/account.json",
    bytes: (canary) => json({ version: 1, user: canary, hash: "planted" }),
  },
  {
    kind: "the key her exported workflows are signed with",
    plain: "workflows/.signing-key.json",
    bytes: (canary) => json({ privateKey: canary, publicKey: canary }),
  },
  {
    kind: "the record of each reply",
    plain: "traces.jsonl",
    bytes: (canary) => `${json({ kind: "user", said: canary })}\n`,
    seen: async (daemon) => daemon.getTraceFile().readAll(),
  },
  {
    kind: "the preference pairs set aside for training",
    plain: "training-pairs.jsonl",
    bytes: (canary) => `${json({ prompt: canary, chosen: "a", rejected: "b" })}\n`,
    seen: async (daemon) => daemon.getTrainingSink().readPairs(),
  },
  {
    kind: "the examples set aside for training",
    plain: "training-sft.jsonl",
    bytes: (canary) => `${json({ messages: [{ role: "user", content: canary }] })}\n`,
    seen: async (daemon) => daemon.getTrainingSink().readSft(),
  },
  {
    kind: "her.db (an older, plain one put in place of hers)",
    plain: "her.db",
    removeSealed: ["her.db", "her.db-wal", "her.db-shm"],
    bytes: (canary) => plainHerDb(canary),
    startRefusedWith: "UnsealedRowsRefusedError",
  },
];

const ROWS: readonly PlainSwapRow[] = [...SHARED_ROWS, ...OWN_LOGIC_ROWS, ...KEYS_AND_FOLDERS_ROWS];

describe("a plain file at the name of one of her sealed files, once her data is sealed", () => {
  it.each(ROWS.map((row) => [row.kind, row] as const))(
    "%s: never read as hers, left in place untouched",
    async (_kind, row) => {
      const rig = await makeRig("astra-plain-swap-");
      await runPlainSwap(row, rig);
    },
    120_000,
  );

  it("removing the note of which plain files are hers lets nothing in: it is made again, empty", async () => {
    const rig = await makeRig("astra-plain-swap-note-removed-");
    await (await boot(rig)).stop();
    await rm(join(rig.dataDir, SEALED_SINCE_FILE));
    const planted = journalText("Planted");
    await writeFile(join(rig.dataDir, "journal.json"), planted, { mode: 0o600 });

    const daemon = newDaemon(rig);
    await daemon.start();
    expect(daemon.getLearner()?.waiting).toBe(0);
    expect(daemon.getLegacyLeftBehind()).toContainEqual({
      path: "journal.json",
      why: "not-recognised",
    });
    await daemon.stop();
    expect(readFileSync(join(rig.dataDir, "journal.json"), "utf8")).toBe(planted);
    expect(JSON.parse(storeOf(rig).readEncryptedSync(SEALED_SINCE_FILE).toString("utf8"))).toEqual({
      v: 1,
      legacy: {},
    });
  });

  it("a note not sealed under her key is not taken: nothing is brought in, and it is named", async () => {
    const rig = await makeRig("astra-plain-swap-note-forged-");
    await (await boot(rig)).stop();
    const planted = journalText("Planted");
    await writeFile(join(rig.dataDir, "journal.json"), planted, { mode: 0o600 });
    const digest = createHash("sha256").update(planted).digest("hex");
    // A note that would let it in, sealed with another key, under the right name.
    const other = new EncryptedStore({
      dataDir: await mkdtemp(join(tmpdir(), "astra-other-key-")),
      key: Buffer.alloc(32, 7),
    });
    const forged = other.seal(
      json({ v: 1, legacy: { "journal.json": digest } }),
      SEALED_SINCE_FILE,
    );
    await writeFile(join(rig.dataDir, SEALED_SINCE_FILE), json(forged));
    await rm(other.dataDir, { recursive: true, force: true });

    const daemon = newDaemon(rig);
    await daemon.start();
    expect(daemon.getLearner()?.waiting).toBe(0);
    expect(daemon.getLegacyLeftBehind()).toEqual(
      expect.arrayContaining([
        { path: "journal.json", why: "not-recognised" },
        expect.objectContaining({ path: SEALED_SINCE_FILE, why: "unreadable" }),
      ]),
    );
    await daemon.stop();
    expect(readFileSync(join(rig.dataDir, "journal.json"), "utf8")).toBe(planted);
  });

  it("the plain files an older version left when her data was first sealed are brought in, once", async () => {
    const rig = await makeRig("astra-plain-first-sealing-");
    // An older version that sealed nothing: plain files only.
    await mkdir(rig.dataDir, { recursive: true, mode: 0o700 });
    const journal = journalText("Older words");
    await writeFile(join(rig.dataDir, "journal.json"), journal, { mode: 0o600 });
    await writeFile(join(rig.dataDir, "traces.jsonl"), `${json({ said: "Older trace" })}\n`);
    await writeFile(join(rig.dataDir, "her.db"), await plainHerDb("Older turn"));

    const first = await boot(rig);
    expect(first.getLearner()?.waiting).toBe(1);
    expect(await first.getTraceFile().readAll()).toEqual([{ said: "Older trace" }]);
    expect(
      first
        .getArchive()
        ?.latest(10)
        .map((turn) => turn.said),
    ).toContain("Turn about Older turn");
    await first.stop();
    for (const name of ["journal.json", "traces.jsonl"]) {
      expect(existsSync(join(rig.dataDir, name)), name).toBe(false);
    }
    // Crossed off as they came in.
    expect(JSON.parse(storeOf(rig).readEncryptedSync(SEALED_SINCE_FILE).toString("utf8"))).toEqual({
      v: 1,
      legacy: {},
    });

    // A journal an older version writes after that (a downgrade) is not hers. (One holding
    // exactly what her sealed journal holds would only be a copy of it, and is deleted.)
    const later = journalText("Written after a downgrade");
    await writeFile(join(rig.dataDir, "journal.json"), later, { mode: 0o600 });
    const second = newDaemon(rig);
    await second.start();
    expect(second.getLearner()?.waiting).toBe(1);
    expect(second.getLegacyLeftBehind()).toContainEqual({
      path: "journal.json",
      why: "not-recognised",
    });
    await second.stop();
    expect(readFileSync(join(rig.dataDir, "journal.json"), "utf8")).toBe(later);
  });

  it(`an older plain her.db is brought in only when the user says so (${ACCEPT_UNSEALED_ROWS_ENV}=1)`, async () => {
    const rig = await makeRig("astra-plain-her-db-accepted-");
    await (await boot(rig)).stop();
    for (const name of ["her.db", "her.db-wal", "her.db-shm"]) {
      await rm(join(rig.dataDir, name), { force: true });
    }
    await writeFile(join(rig.dataDir, "her.db"), await plainHerDb("Accepted turn"));
    const refused = newDaemon(rig);
    await expect(refused.start()).rejects.toMatchObject({ name: "UnsealedRowsRefusedError" });
    await refused.stop();

    vi.stubEnv(ACCEPT_UNSEALED_ROWS_ENV, "1");
    const accepted: AstraDaemon = newDaemon(rig);
    await accepted.start();
    expect(
      accepted
        .getArchive()
        ?.latest(10)
        .map((turn) => turn.said),
    ).toContain("Turn about Accepted turn");
    await accepted.stop();
    expect(readFileSync(join(rig.dataDir, "her.db")).includes("Accepted turn")).toBe(false);
  });
});
