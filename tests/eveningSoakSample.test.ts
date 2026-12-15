/**
 * The soak's own-pid llama-server lookup and its 10-minute growth sampler (phase 10 slice 2).
 * The proc tree is a fake one in a temp folder; the sampler runs on a real scripted-model daemon.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EveningLedger } from "../evals/evening/ledger.ts";
import { cardFor, startEveningRig, type EveningRig } from "../evals/evening/rig.ts";
import { STUB_BUILD } from "../evals/evening/scenario.ts";
import { headCommit } from "../evals/evening/soak/loop.ts";
import {
  brainServer,
  killEach,
  killOwnLlama,
  ownLlamaPids,
} from "../evals/evening/soak/ownPids.ts";
import { repairsOf, takeSample } from "../evals/evening/soak/sample.ts";
import { descendants, innerPid } from "../evals/evening/soak/signals.ts";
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
      expect(await killOwnLlama(proc, SELF, (pid) => killed.push(pid))).toEqual({
        pid: 10,
        why: null,
      });
      expect(killed).toEqual([10]);

      expect(await ownLlamaPids(proc, SELF)).toEqual([10]);
      await fakeProcess(proc, 10, "llama-server", 999);
      const again: number[] = [];
      expect(await killOwnLlama(proc, SELF, (pid) => again.push(pid))).toEqual({
        pid: null,
        why: "no llama-server of this run's own was running",
      });
      expect(again).toEqual([]);
      await fakeProcess(proc, 10, "llama-server", SELF);
    },
    testLimit(10_000), // a few small reads
  );

  it(
    "kills the brain's own server by its model file, never the vision sidecar (M10)",
    async () => {
      const brain = "/models/orbit-brain-Q4.gguf";
      const cmdline = (pid: number, args: string[]): Promise<void> =>
        writeFile(join(proc, String(pid), "cmdline"), `${args.join("\0")}\0`);
      // The vision sidecar comes first in pid order: a "first own server" kill would take it.
      await cmdline(10, ["llama-server", "--model", "/models/orbit-vision.gguf", "--mmproj", "p"]);
      await fakeProcess(proc, 14, "llama-server", SELF);
      await cmdline(14, ["llama-server", `--model=${brain}`, "--port", "0"]);
      const killed: number[] = [];
      expect(await killOwnLlama(proc, SELF, (pid) => killed.push(pid), brain)).toEqual({
        pid: 14,
        why: null,
      });
      expect(killed).toEqual([14]);
      // Several own and none holding the brain's model: nothing is killed, and the record says why.
      expect(await brainServer(proc, SELF, "/models/other.gguf")).toEqual({
        pid: null,
        why: "no llama-server of this run's own (pids 10, 14) holds the brain model other.gguf",
      });
      // The model not known: only a lone own server may be taken.
      expect(await brainServer(proc, SELF, null)).toEqual({
        pid: null,
        why: "2 llama-servers of this run's own (pids 10, 14) and no brain model to tell hers by",
      });
      await rm(join(proc, "14"), { recursive: true, force: true });
    },
    testLimit(10_000), // a few small reads
  );
});

describe("killEach (R35, N5)", () => {
  it(
    "kills every pid even when one is already gone",
    () => {
      const killed: number[] = [];
      const reached = killEach([10, 11, 12], (pid) => {
        if (pid === 11) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
        killed.push(pid);
      });
      expect(killed).toEqual([10, 12]);
      expect(reached).toEqual([10, 12]);
    },
    testLimit(5_000), // pure
  );
});

describe("repairsOf (T3)", () => {
  it(
    "throws on an answer with no jobs list, and carries an unreadable history",
    () => {
      expect(() => repairsOf(null)).toThrow(/no `jobs` list/);
      expect(() => repairsOf({ jobs: "none" })).toThrow(/no `jobs` list/);
      expect(repairsOf({ jobs: [] })).toEqual({ repairs: [], repairsHistoryUnreadable: false });
      expect(
        repairsOf({
          jobs: [{ id: "r1", outcome: null, attempts: [{}, {}] }],
          historyUnreadable: true,
        }),
      ).toEqual({
        repairs: [{ id: "r1", outcome: "open", tries: 2 }],
        repairsHistoryUnreadable: true,
      });
    },
    testLimit(5_000), // pure
  );
});

describe("headCommit (M6)", () => {
  let outside = "";
  beforeAll(async () => {
    outside = await mkdtemp(join(tmpdir(), "astra-no-git-"));
  }, testLimit(10_000)); // one temp folder
  afterAll(async () => {
    await rm(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }, testLimit(10_000)); // removing a temp folder

  it(
    "reads the soak's own checkout wherever it is started from, and says unknown outside one",
    async () => {
      const checkout = process.cwd();
      const own = await headCommit(checkout);
      expect(own).toMatch(/^[0-9a-f]{40}$/);
      expect(await headCommit(outside)).toBe("unknown");
      // Started from a folder outside any checkout, it still names its own checkout's commit.
      process.chdir(outside);
      try {
        expect(await headCommit()).toBe(own);
      } finally {
        process.chdir(checkout);
      }
    },
    testLimit(10_000), // two short git calls
  );
});

describe("the rig's build-retry card (M1)", () => {
  it(
    "takes the card for its own command, and never answers one of hers that opens first",
    async () => {
      const ledger = new EveningLedger();
      const own = cardFor(ledger, ledger.mark(), STUB_BUILD);
      ledger.record({ type: "decision-opened", key: "approval:a", title: STUB_BUILD });
      expect(await own).toBe("approval:a");
      const hers = cardFor(ledger, ledger.mark(), STUB_BUILD);
      ledger.record({ type: "decision-opened", key: "approval:b", title: "git push --force" });
      await expect(hers).rejects.toThrow(/did not open/);
      expect(ledger.openApprovals()).toEqual([]);
      expect(ledger.events.filter((e) => e.type === "decision-answered")).toEqual([]);
    },
    testLimit(5_000), // pure
  );
});

describe("the sandboxed run under bwrap (R27)", () => {
  const SCRIPT = "/checkout/scripts/evening-soak.ts";
  let proc = "";

  /** A process with its command line and the children its one thread lists. */
  async function made(pid: number, args: string[], children: number[]): Promise<void> {
    const task = join(proc, String(pid), "task", String(pid));
    await mkdir(task, { recursive: true });
    await writeFile(join(proc, String(pid), "cmdline"), `${args.join("\0")}\0`);
    await writeFile(join(task, "children"), children.length > 0 ? `${children.join(" ")} ` : "");
  }

  beforeAll(async () => {
    proc = await mkdtemp(join(tmpdir(), "astra-proc-"));
    // bwrap's own command line names the script too, as the command it runs.
    await made(100, ["bwrap", "--ro-bind", "/", "/", "node", SCRIPT, "--out", "o"], [101]);
    await made(101, ["node", SCRIPT, "--out", "o"], [102]);
    await made(102, ["/usr/local/lib/ollama/llama-server", "-m", "brain.gguf"], []);
    await made(200, ["node", SCRIPT, "--out", "other"], []);
  }, testLimit(10_000)); // a few small files in a temp folder
  afterAll(async () => {
    await rm(proc, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }, testLimit(10_000)); // removing a temp folder

  it(
    "finds the node that runs the script under bwrap, never bwrap itself or a run outside it",
    async () => {
      expect(await descendants(proc, 100)).toEqual([101, 102]);
      expect(await innerPid(proc, 100, SCRIPT)).toBe(101);
      expect(await innerPid(proc, 100, "/elsewhere/evening-soak.ts")).toBeNull();
      expect(await innerPid(proc, 999, SCRIPT)).toBeNull();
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
      expect(sample.repairsHistoryUnreadable).toBe(false);
      // Read off her own offline coordinator: a scripted brain is never offline (M11).
      expect(sample.brainOffline).toBe(false);
    },
    testLimit(30_000), // a count over every table and a walk of the root
  );
});
