import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import { isSelfCheckedSealedFile } from "../src/core/cryptoPrimitives.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { SealedLog } from "../src/core/sealedFile.ts";
import {
  parseJournalRecord,
  parseSignature,
  RepairHistoryUnreadable,
  RepairJournal,
  type JournalHost,
  type JournalRecord,
} from "../src/core/selfRepair/journal.ts";
import type { FailureSignature } from "../src/core/selfRepair/signature.ts";

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "repair-journal-"));
  dirs.push(dir);
  return dir;
}

async function makeJournal(): Promise<{ dir: string; journal: RepairJournal }> {
  const dir = await makeDir();
  return { dir, journal: new RepairJournal(join(dir, "repairs.jsonl")) };
}

const SIG: FailureSignature = { target: "mcp:files", errorClass: "exit" };
const OTHER_SIG: FailureSignature = { target: "voice:desktop", errorClass: "timeout" };

let clock = 0;
function tick(): number {
  clock += 1;
  return clock;
}

async function put(journal: RepairJournal, records: JournalRecord[]): Promise<void> {
  for (const record of records) await journal.append(record);
}

const hostStart = (host: JournalHost): JournalRecord => ({ t: "host-start", host, at: tick() });
const hostStop = (host: JournalHost): JournalRecord => ({ t: "host-stop", host, at: tick() });
const jobStart = (
  jobId: string,
  host: JournalHost = "daemon",
  signature: FailureSignature = SIG,
): JournalRecord => ({
  t: "job-start",
  jobId,
  target: signature.target,
  signature,
  hintKind: "mcp",
  host,
  at: tick(),
});
const attemptStart = (jobId: string, n: number, fix: string): JournalRecord => ({
  t: "attempt-start",
  jobId,
  n,
  fix,
  waitMs: 0,
  at: tick(),
});
const attemptEnd = (
  jobId: string,
  n: number,
  result: "verified" | "failed" | "skipped",
): JournalRecord => ({ t: "attempt-end", jobId, n, result, verify: null, at: tick() });

/** A host start, a job with one attempt left open, and no stop. */
function openAttempt(jobId: string, fix: string, host: JournalHost = "daemon"): JournalRecord[] {
  return [jobStart(jobId, host), attemptStart(jobId, 1, fix)];
}

describe("RepairJournal folding", () => {
  it("folds records into one job with ordered attempts", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      jobStart("j1"),
      attemptStart("j1", 1, "restart"),
      { ...attemptEnd("j1", 1, "failed") },
      attemptStart("j1", 2, "reinstall"),
      {
        t: "attempt-end",
        jobId: "j1",
        n: 2,
        result: "verified",
        verify: { what: "list tools", ok: true },
        at: tick(),
      },
      {
        t: "job-end",
        jobId: "j1",
        outcome: "fixed",
        fixThatWorked: "reinstall",
        quiet: true,
        at: tick(),
      },
    ]);
    const jobs = await journal.jobs();
    expect(jobs).toHaveLength(1);
    const [job] = jobs;
    expect(job?.id).toBe("j1");
    expect(job?.attempts.map((a) => [a.n, a.fix, a.result])).toEqual([
      [1, "restart", "failed"],
      [2, "reinstall", "verified"],
    ]);
    expect(job?.outcome).toBe("fixed");
    expect(job?.fixThatWorked).toBe("reinstall");
    expect(job?.quiet).toBe(true);
  });

  it("job-end round-trips errorName and callers, and one without them still parses", () => {
    const base = {
      t: "job-end",
      jobId: "j1",
      outcome: "needs_code_fix",
      fixThatWorked: null,
      at: 1,
    };
    const full = {
      ...base,
      codeSuspect: {
        errorClass: "programming",
        topFrame: "src/core/a.ts:12",
        errorName: "TypeError",
        callers: ["src/core/b.ts:3"],
      },
    };
    expect(parseJournalRecord(full)).toEqual(full);
    const plain = {
      ...base,
      codeSuspect: { errorClass: "programming", topFrame: "src/core/a.ts:12" },
    };
    expect(parseJournalRecord(plain)).toEqual(plain);
  });

  it("shows a job that is still running with outcome null", async () => {
    const { journal } = await makeJournal();
    await put(journal, [hostStart("daemon"), ...openAttempt("j1", "restart")]);
    const [job] = await journal.jobs();
    expect(job?.outcome).toBeNull();
    expect(job?.attempts[0]?.result).toBeNull();
  });

  it("keeps a flapping job's carried run, so a report read back from the log has the totals", async () => {
    const { journal } = await makeJournal();
    const carried = { attempts: 3, fixes: 3, since: 7 };
    await put(journal, [hostStart("daemon"), { ...jobStart("j1"), carried } as JournalRecord]);
    const [job] = await journal.jobs();
    expect(job?.carried).toEqual(carried);
    expect(parseJournalRecord({ ...jobStart("j2"), carried: { attempts: -1 } })).toBeNull();
  });

  it("scrubs a token from detail before it reaches the file", async () => {
    const { dir, journal } = await makeJournal();
    const token = "AIzaSyA1234567890abcdefghijklmnopqrstuv";
    await put(journal, [
      jobStart("j1"),
      attemptStart("j1", 1, "restart"),
      {
        t: "attempt-end",
        jobId: "j1",
        n: 1,
        result: "failed",
        verify: { what: "ping", ok: false, detail: `key ${token} refused` },
        at: tick(),
      },
      {
        t: "job-end",
        jobId: "j1",
        outcome: "gave_up",
        fixThatWorked: null,
        detail: `again ${token}`,
        at: tick(),
      },
    ]);
    const text = await readFile(join(dir, "repairs.jsonl"), "utf8");
    expect(text).not.toContain(token);
    expect(text).toContain("[hidden]");
    const [job] = await journal.jobs();
    expect(job?.detail).not.toContain(token);
    expect(job?.attempts[0]?.verify?.detail).not.toContain(token);
  });

  it("skips a malformed line and an invalid record, and still returns the rest", async () => {
    const dir = await makeDir();
    const file = join(dir, "repairs.jsonl");
    const log = new SealedLog(file);
    await log.append("{not json\n");
    await log.append(`${JSON.stringify({ t: "job-start", jobId: 7 })}\n`);
    await log.append(`${JSON.stringify(jobStart("j1"))}\n`);
    const journal = new RepairJournal(file, log);
    const jobs = await journal.jobs();
    expect(jobs.map((j) => j.id)).toEqual(["j1"]);
  });

  it("returns empty results when the log cannot be read, but says so: barred refuses to guess (Minor 5)", async () => {
    const dir = await makeDir();
    const log = new SealedLog(join(dir, "repairs.jsonl"));
    const readAll = log.readAll.bind(log);
    log.readAll = (): Promise<unknown[]> => Promise.reject(new Error("locked"));
    const journal = new RepairJournal(join(dir, "repairs.jsonl"), log);
    expect(journal.historyUnreadable).toBe(false);
    expect(await journal.jobs()).toEqual([]);
    expect(journal.historyUnreadable).toBe(true);
    expect(await journal.recoverOpenAttempts()).toEqual([]);
    expect((await journal.fixStats(SIG)).size).toBe(0);
    await expect(journal.barred(SIG)).rejects.toBeInstanceOf(RepairHistoryUnreadable);
    // For the rest of the session, even once a read works again.
    log.readAll = readAll;
    await expect(journal.barred(SIG)).rejects.toBeInstanceOf(RepairHistoryUnreadable);
    expect(journal.historyUnreadable).toBe(true);
  });

  it("a log that reads is not marked, and barred answers as before", async () => {
    const { journal } = await makeJournal();
    expect((await journal.barred(SIG)).size).toBe(0);
    expect(journal.historyUnreadable).toBe(false);
  });

  it("lets an append error through", async () => {
    const dir = await makeDir();
    const log = new SealedLog(join(dir, "repairs.jsonl"));
    log.append = (): Promise<void> => Promise.reject(new Error("disk full"));
    const journal = new RepairJournal(join(dir, "repairs.jsonl"), log);
    await expect(journal.append(hostStart("daemon"))).rejects.toThrow("disk full");
  });

  it("whenSaved resolves after every pending append", async () => {
    const { dir, journal } = await makeJournal();
    const pending = [
      journal.append(hostStart("daemon")),
      journal.append(jobStart("j1")),
      journal.append(jobStart("j2")),
    ];
    await journal.whenSaved();
    const text = await readFile(join(dir, "repairs.jsonl"), "utf8");
    expect(text.trim().split("\n")).toHaveLength(3);
    await Promise.all(pending);
  });
});

describe("RepairJournal recovery", () => {
  it("judges an open attempt followed by a host-stop as interrupted", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      ...openAttempt("j1", "restart"),
      hostStop("daemon"),
      hostStart("daemon"),
    ]);
    expect(await journal.recoverOpenAttempts()).toEqual([
      { jobId: "j1", n: 1, result: "interrupted" },
    ]);
    const [job] = await journal.jobs();
    expect(job?.attempts[0]?.result).toBe("interrupted");
    expect(job?.outcome).toBe("cancelled");
  });

  it("does not judge the current run", async () => {
    const { journal } = await makeJournal();
    await put(journal, [hostStart("daemon"), ...openAttempt("j1", "restart")]);
    expect(await journal.recoverOpenAttempts()).toEqual([]);
  });

  it("judges one unclean end as interrupted, and bars nothing", async () => {
    const { journal } = await makeJournal();
    await put(journal, [hostStart("daemon"), ...openAttempt("j1", "restart"), hostStart("daemon")]);
    expect(await journal.recoverOpenAttempts()).toEqual([
      { jobId: "j1", n: 1, result: "interrupted" },
    ]);
    expect((await journal.barred(SIG)).size).toBe(0);
  });

  it("judges the same fix open at two unclean ends in a row as crashed, and bars it", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      ...openAttempt("j1", "restart"),
      hostStart("daemon"),
      ...openAttempt("j2", "restart"),
      hostStart("daemon"),
    ]);
    expect(await journal.recoverOpenAttempts()).toEqual([
      { jobId: "j1", n: 1, result: "interrupted" },
      { jobId: "j2", n: 1, result: "crashed" },
    ]);
    expect([...(await journal.barred(SIG))]).toEqual(["restart"]);
    const stats = await journal.fixStats(SIG);
    expect(stats.get("restart")).toEqual({ verified: 0, failedInARow: 1 });
  });

  it("keeps a different fix at the earlier unclean end interrupted", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      ...openAttempt("j1", "reinstall"),
      hostStart("daemon"),
      ...openAttempt("j2", "restart"),
      hostStart("daemon"),
    ]);
    expect((await journal.recoverOpenAttempts()).map((r) => r.result)).toEqual([
      "interrupted",
      "interrupted",
    ]);
    expect((await journal.barred(SIG)).size).toBe(0);
  });

  it("still counts the daemon's own two unclean ends with desktop restarts between them", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      hostStart("desktop"),
      ...openAttempt("j1", "restart", "daemon"),
      hostStart("desktop"),
      hostStart("desktop"),
      hostStart("daemon"),
      ...openAttempt("j2", "restart", "daemon"),
      hostStart("desktop"),
      hostStart("daemon"),
    ]);
    // The daemon's two unclean ends are in a row for the daemon, so j2 is crashed...
    expect((await journal.recoverOpenAttempts()).find((r) => r.jobId === "j2")?.result).toBe(
      "crashed",
    );
  });

  it("judges per host: desktop starts between two daemon starts are not daemon unclean ends", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      ...openAttempt("j1", "restart", "daemon"),
      hostStop("daemon"),
      hostStart("daemon"),
      hostStart("desktop"),
      ...openAttempt("j2", "restart", "daemon"),
      hostStart("desktop"),
      hostStart("desktop"),
      hostStart("daemon"),
    ]);
    // j1 ended clean; j2 is the daemon's first unclean end. Desktop restarts changed nothing.
    expect(await journal.recoverOpenAttempts()).toEqual([
      { jobId: "j1", n: 1, result: "interrupted" },
      { jobId: "j2", n: 1, result: "interrupted" },
    ]);
    expect((await journal.barred(SIG)).size).toBe(0);
  });

  it("does not count a desktop host-start as a daemon unclean end", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      ...openAttempt("j1", "restart", "daemon"),
      hostStart("desktop"),
      ...openAttempt("j2", "restart", "daemon"),
      hostStart("daemon"),
    ]);
    const result = Object.fromEntries(
      (await journal.recoverOpenAttempts()).map((r) => [r.jobId, r.result]),
    );
    expect(result).toEqual({ j1: "interrupted", j2: "interrupted" });
    expect((await journal.barred(SIG)).size).toBe(0);
  });

  it("folds a job cut short, with no attempt open, as cancelled once its run has ended", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      jobStart("bare"),
      jobStart("between"),
      attemptStart("between", 1, "restart"),
      attemptEnd("between", 1, "failed"),
      hostStart("daemon"),
      jobStart("live"),
    ]);
    const outcomes = Object.fromEntries((await journal.jobs()).map((j) => [j.id, j.outcome]));
    expect(outcomes).toEqual({ bare: "cancelled", between: "cancelled", live: null });
  });

  it("lets one unclean end after a retry stand alone, not bar again", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      ...openAttempt("a", "restart"),
      hostStart("daemon"),
      { t: "retry", target: SIG.target, at: tick() },
      ...openAttempt("b", "restart"),
      hostStart("daemon"),
    ]);
    expect((await journal.recoverOpenAttempts()).map((r) => [r.jobId, r.result])).toEqual([
      ["a", "interrupted"],
      ["b", "interrupted"],
    ]);
    expect((await journal.barred(SIG)).size).toBe(0);
  });

  it("resets the count at a clean end of that host", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      ...openAttempt("j1", "restart"),
      hostStart("daemon"),
      hostStop("daemon"),
      hostStart("daemon"),
      ...openAttempt("j2", "restart"),
      hostStart("daemon"),
    ]);
    expect((await journal.recoverOpenAttempts()).map((r) => [r.jobId, r.result])).toEqual([
      ["j1", "interrupted"],
      ["j2", "interrupted"],
    ]);
    expect((await journal.barred(SIG)).size).toBe(0);
  });

  it("resets the count when that fix verifies for that signature in between", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      ...openAttempt("j1", "restart"),
      hostStart("daemon"),
      jobStart("jv"),
      attemptStart("jv", 1, "restart"),
      attemptEnd("jv", 1, "verified"),
      ...openAttempt("j2", "restart"),
      hostStart("daemon"),
    ]);
    const crashed = (await journal.recoverOpenAttempts()).filter((r) => r.result === "crashed");
    expect(crashed).toEqual([]);
    expect((await journal.barred(SIG)).size).toBe(0);
    expect((await journal.fixStats(SIG)).get("restart")?.verified).toBe(1);
  });

  it("lifts a bar when a retry record comes after the crash, and it survives a re-read", async () => {
    const { dir, journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      ...openAttempt("j1", "restart"),
      hostStart("daemon"),
      ...openAttempt("j2", "restart"),
      hostStart("daemon"),
    ]);
    expect([...(await journal.barred(SIG))]).toEqual(["restart"]);
    await journal.append({ t: "retry", target: SIG.target, at: tick() });
    expect((await journal.barred(SIG)).size).toBe(0);
    // Another target's retry lifts nothing here, and a fresh journal reads the same file.
    const again = new RepairJournal(join(dir, "repairs.jsonl"));
    expect((await again.barred(SIG)).size).toBe(0);
    await journal.append({ t: "retry", target: OTHER_SIG.target, at: tick() });
    expect((await journal.barred(SIG)).size).toBe(0);
  });

  it("keeps a crash from before an unrelated target's retry barred", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      ...openAttempt("j1", "restart"),
      hostStart("daemon"),
      ...openAttempt("j2", "restart"),
      hostStart("daemon"),
      { t: "retry", target: OTHER_SIG.target, at: tick() },
    ]);
    expect([...(await journal.barred(SIG))]).toEqual(["restart"]);
  });
});

describe("RepairJournal fixStats", () => {
  it("counts verified and resets failedInARow on success", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      jobStart("j1"),
      attemptStart("j1", 1, "restart"),
      attemptEnd("j1", 1, "failed"),
      attemptStart("j1", 2, "restart"),
      attemptEnd("j1", 2, "failed"),
      jobStart("j2"),
      attemptStart("j2", 1, "restart"),
      attemptEnd("j2", 1, "verified"),
      attemptStart("j2", 2, "restart"),
      attemptEnd("j2", 2, "failed"),
      jobStart("j3", "daemon", OTHER_SIG),
      attemptStart("j3", 1, "restart"),
      attemptEnd("j3", 1, "failed"),
    ]);
    const stats = await journal.fixStats(SIG);
    expect(stats.get("restart")).toEqual({ verified: 1, failedInARow: 1 });
  });

  it("never learns a first fix from a brain too slow on this processor (G25)", async () => {
    const { journal } = await makeJournal();
    const slow: FailureSignature = { target: "brain", errorClass: "too-slow" };
    // Even a try that passed the short check: a restart that "worked" left the next turn as slow.
    await put(journal, [
      jobStart("j1", "daemon", slow),
      attemptStart("j1", 1, "restart-llama-server"),
      attemptEnd("j1", 1, "verified"),
    ]);
    expect((await journal.fixStats(slow)).size).toBe(0);
  });
});

describe("RepairJournal with a brain too slow on this processor (G25)", () => {
  it("keeps the job through a write and a read, its class, outcome and note intact", async () => {
    const { dir, journal } = await makeJournal();
    const slow: FailureSignature = { target: "brain", errorClass: "too-slow" };
    const note =
      "Her brain reads too slowly on this processor to answer within 10 minutes. Restarting it won't help, so nothing was tried.";
    await put(journal, [
      hostStart("daemon"),
      jobStart("slow-1", "daemon", slow),
      {
        t: "job-end",
        jobId: "slow-1",
        outcome: "cancelled",
        fixThatWorked: null,
        detail: note,
        at: tick(),
      },
    ]);
    // A fresh journal on the same file: what a restarted daemon reads.
    const jobs = await new RepairJournal(join(dir, "repairs.jsonl")).jobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      id: "slow-1",
      signature: slow,
      outcome: "cancelled",
      detail: note,
      attempts: [],
    });
    expect(parseSignature(slow)).toEqual(slow);
  });
});

/** Finished jobs that failed, for padding a journal past the trim threshold. */
function fillers(prefix: string, count: number, fix = "other"): JournalRecord[] {
  const records: JournalRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    records.push(
      jobStart(`${prefix}${i}`),
      attemptStart(`${prefix}${i}`, 1, fix),
      attemptEnd(`${prefix}${i}`, 1, "failed"),
    );
  }
  return records;
}

describe("RepairJournal trim", () => {
  it("does nothing until the jobs pass maxJobs + 100", async () => {
    const { journal } = await makeJournal();
    await put(journal, [hostStart("daemon"), ...fillers("j", 550)]);
    await journal.trim(500);
    expect(await journal.jobs()).toHaveLength(550);
  });

  it("keeps the newest maxJobs jobs once past the threshold", async () => {
    const { journal } = await makeJournal();
    await put(journal, [hostStart("daemon"), ...fillers("j", 601)]);
    await journal.trim(500);
    const jobs = await journal.jobs();
    expect(jobs).toHaveLength(500);
    expect(jobs[0]?.id).toBe("j101");
    expect(jobs[499]?.id).toBe("j600");
  });

  it("keeps an old job with an open attempt and its later host records, so recovery still works", async () => {
    const { dir, journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      ...openAttempt("old", "restart"),
      hostStart("daemon"),
      ...fillers("j", 620),
      hostStop("daemon"),
    ]);
    expect(await journal.recoverOpenAttempts()).toEqual([
      { jobId: "old", n: 1, result: "interrupted" },
    ]);
    await journal.trim(500);
    const kinds = (await readFile(join(dir, "repairs.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { t: string }).t);
    expect(kinds.filter((t) => t === "host-start")).toHaveLength(1);
    expect(kinds.filter((t) => t === "host-stop")).toHaveLength(1);
    const jobs = await journal.jobs();
    expect(jobs).toHaveLength(501);
    expect(jobs[0]?.id).toBe("old");
    expect(await journal.recoverOpenAttempts()).toEqual([
      { jobId: "old", n: 1, result: "interrupted" },
    ]);
  });

  it("lets a bar lapse when its crash lies outside the kept window, and invents none", async () => {
    const { journal } = await makeJournal();
    await put(journal, [
      hostStart("daemon"),
      ...fillers("f", 100),
      ...openAttempt("P", "restart"),
      hostStart("daemon"),
      ...openAttempt("C", "restart"),
      hostStart("daemon"),
      jobStart("V"),
      attemptStart("V", 1, "restart"),
      attemptEnd("V", 1, "verified"),
      ...openAttempt("D", "restart"),
      hostStart("daemon"),
      ...fillers("E", 2),
    ]);
    expect([...(await journal.barred(SIG))]).toEqual(["restart"]);
    await journal.trim(3);
    expect((await journal.jobs()).map((j) => j.id)).toEqual(["D", "E0", "E1"]);
    const d = (await journal.jobs())[0];
    expect(d?.attempts[0]?.result).toBe("interrupted");
    expect((await journal.barred(SIG)).size).toBe(0);
    expect((await journal.fixStats(SIG)).get("restart")).toEqual({ verified: 0, failedInARow: 0 });
  });

  it("leaves an empty journal alone", async () => {
    const { journal } = await makeJournal();
    await journal.trim(500);
    expect(await journal.jobs()).toEqual([]);
  });

  it("keeps an append issued while a trim runs, after the kept records", async () => {
    const { journal } = await makeJournal();
    await put(journal, [hostStart("daemon"), ...fillers("j", 610)]);
    const trimmed = journal.trim(500);
    const late = journal.append(jobStart("late"));
    await Promise.all([trimmed, late]);
    const ids = (await journal.jobs()).map((j) => j.id);
    expect(ids).toHaveLength(501);
    expect(ids.at(-1)).toBe("late");
    expect(ids[0]).toBe("j110");
  });

  it("does not duplicate records when two trims run at once", async () => {
    const { journal } = await makeJournal();
    await put(journal, [hostStart("daemon"), ...fillers("j", 610)]);
    await Promise.all([journal.trim(500), journal.trim(500)]);
    const ids = (await journal.jobs()).map((j) => j.id);
    expect(ids).toHaveLength(500);
    expect(new Set(ids).size).toBe(500);
  });

  it("makes reads wait for a trim in progress", async () => {
    const { journal } = await makeJournal();
    await put(journal, [hostStart("daemon"), ...fillers("j", 610)]);
    const trimmed = journal.trim(500);
    expect(await journal.jobs()).toHaveLength(500);
    await trimmed;
  });
});

describe("RepairJournal sealed", () => {
  it("keeps a record readable after sealing, in a file that holds no plain text", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const journal = new RepairJournal(join(dir, "repairs.jsonl"));
    await journal.useEncryptedStore(enc);
    await put(journal, [hostStart("daemon"), jobStart("j1")]);
    const names = await readdir(dir);
    expect(names).toContain("repairs.enc");
    expect(names).not.toContain("repairs.jsonl");
    const again = new RepairJournal(join(dir, "repairs.jsonl"));
    await again.useEncryptedStore(enc);
    expect((await again.jobs()).map((j) => j.id)).toEqual(["j1"]);
  });
});

describe("RepairJournal and her start", () => {
  it("is a self-checked sealed file, in its open name and its segments", () => {
    expect(isSelfCheckedSealedFile("repairs.enc")).toBe(true);
    expect(isSelfCheckedSealedFile("repairs-0000000001.enc")).toBe(true);
    expect(isSelfCheckedSealedFile("repairs-1.enc")).toBe(false);
  });

  it("does not stop the start-time key check when its file is damaged", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    // One of her own files that opens, so the key is told by that and not by the damaged one.
    await enc.writeEncrypted("exclusions.enc", "{}");
    await writeFile(join(dir, "repairs.enc"), "not sealed at all");
    await writeFile(join(dir, "repairs-0000000001.enc"), "not sealed either");
    const check = (enc as unknown as { verifyExistingCiphertextAccess(): void })
      .verifyExistingCiphertextAccess;
    expect(() => check.call(enc)).not.toThrow();
  });
});

describe("parseJournalRecord", () => {
  it("returns a valid record as it is", () => {
    const start = jobStart("j1", "desktop", OTHER_SIG);
    expect(parseJournalRecord(start)).toEqual(start);
    expect(parseJournalRecord({ t: "retry", target: "voice:desktop", at: 5 })).toEqual({
      t: "retry",
      target: "voice:desktop",
      at: 5,
    });
  });

  it("drops fields a record does not have", () => {
    expect(parseJournalRecord({ t: "host-stop", host: "desktop", at: 3, note: "x" })).toEqual({
      t: "host-stop",
      host: "desktop",
      at: 3,
    });
  });

  it("refuses anything that is not a record", () => {
    for (const value of [
      null,
      "host-start",
      { t: "job-start", jobId: 7 },
      { t: "host-start", host: "phone", at: 1 },
      { t: "attempt-end", jobId: "j1", n: 1, result: "maybe", verify: null, at: 1 },
      { t: "unknown", at: 1 },
    ]) {
      expect(parseJournalRecord(value)).toBeNull();
    }
  });
});

describe("parseSignature", () => {
  it("returns a valid signature with only its two fields", () => {
    expect(parseSignature({ target: "voice:desktop", errorClass: "exit", note: "x" })).toEqual({
      target: "voice:desktop",
      errorClass: "exit",
    });
  });

  it("refuses anything that is not a signature", () => {
    for (const value of [
      null,
      "brain|exit",
      { target: "brain" },
      { target: 7, errorClass: "exit" },
      { target: "brain", errorClass: "the model said so" },
    ]) {
      expect(parseSignature(value)).toBeNull();
    }
  });
});
