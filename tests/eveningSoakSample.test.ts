/**
 * The soak's own-pid llama-server lookup and its 10-minute growth sampler (phase 10 slice 2).
 * The proc tree is a fake one in a temp folder; the sampler runs on a real scripted-model daemon.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startEveningRig, type EveningRig } from "../evals/evening/rig.ts";
import { killOwnLlama, ownLlamaPids } from "../evals/evening/soak/ownPids.ts";
import { takeSample } from "../evals/evening/soak/sample.ts";
import { scriptedModel } from "./helpers/eveningDriver.ts";
import { testLimit } from "./helpers/testLimit.ts";

const SELF = 4242;

async function fakeProcess(proc: string, pid: number, comm: string, ppid: number): Promise<void> {
  const dir = join(proc, String(pid));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "comm"), `${comm}\n`);
  // A comm may hold spaces and ")": the parent is read after the LAST ")".
  await writeFile(join(dir, "stat"), `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1\n`);
}

describe("own llama-server pids", () => {
  let proc = "";
  beforeAll(async () => {
    proc = await mkdtemp(join(tmpdir(), "astra-proc-"));
    await fakeProcess(proc, 10, "llama-server", SELF);
    await fakeProcess(proc, 11, "llama-server", 999);
    await fakeProcess(proc, 12, "node", SELF);
    await mkdir(join(proc, "self"), { recursive: true });
  }, testLimit(10_000)); // a few small files in a temp folder
  afterAll(async () => {
    await rm(proc, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }, testLimit(10_000)); // removing a temp folder

  it(
    "lists only the direct llama-server children of the given pid",
    async () => {
      expect(await ownLlamaPids(proc, SELF)).toEqual([10]);
    },
    testLimit(10_000), // a few small reads
  );

  it(
    "reads the parent after the last ')' of the stat line",
    async () => {
      await fakeProcess(proc, 13, "llama-server", SELF);
      await writeFile(join(proc, "13", "stat"), `13 (llama) x) S ${SELF} 13 13 0\n`);
      expect(await ownLlamaPids(proc, SELF)).toEqual([10, 13]);
      await rm(join(proc, "13"), { recursive: true, force: true });
    },
    testLimit(10_000), // a few small reads
  );

  it(
    "kills only its own, and reads the list afresh at the kill",
    async () => {
      const killed: number[] = [];
      expect(await killOwnLlama(proc, SELF, (pid) => killed.push(pid))).toBe(10);
      expect(killed).toEqual([10]);

      expect(await ownLlamaPids(proc, SELF)).toEqual([10]);
      await fakeProcess(proc, 10, "llama-server", 999);
      const again: number[] = [];
      expect(await killOwnLlama(proc, SELF, (pid) => again.push(pid))).toBeNull();
      expect(again).toEqual([]);
    },
    testLimit(10_000), // a few small reads
  );
});

describe("takeSample", () => {
  let rig: EveningRig | undefined;
  let root = "";
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "astra-evening-"));
    rig = await startEveningRig({
      root,
      ledgerFile: join(root, "ledger.jsonl"),
      passphrase: "evening-sample-passphrase",
      principal: "evening-ci",
      scriptedModel,
      selfRepair: {},
    });
  }, testLimit(60_000)); // starting a daemon is several times slower on Windows
  afterAll(async () => {
    await rig?.stop();
  }, testLimit(30_000)); // stopping the daemon and removing its folder

  it(
    "reads the growth numbers of a running daemon",
    async () => {
      const daemon = (rig as EveningRig).daemon;
      const sample = await takeSample(daemon, { loop: 3, root, recall: async () => [] });
      expect(sample.loop).toBe(3);
      expect(Number.isNaN(Date.parse(sample.at))).toBe(false);
      expect(sample.rows["memory_facts"]).toBeGreaterThanOrEqual(0);
      expect(typeof sample.memories.byProvenance).toBe("object");
      expect(sample.memories.active).toBeLessThanOrEqual(sample.memories.total);
      expect(sample.episodes).toBeGreaterThanOrEqual(0);
      expect(sample.rssMb.node).toBeGreaterThan(0);
      expect(sample.rssMb.llama).toBeNull();
      expect(sample.herDbBytes).toBeGreaterThan(0);
      expect(sample.rootBytes).toBeGreaterThanOrEqual(sample.herDbBytes);
      expect(sample.recall).toEqual([]);
      expect(sample.dreaming.localOnly).toBe(true);
      expect(sample.repairs).toEqual([]);
    },
    testLimit(30_000), // a count over every table and a walk of the root
  );
});
