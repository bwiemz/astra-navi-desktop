/**
 * The repair journal: a write-ahead record of every attempt to repair one of her parts.
 *
 * An attempt is written before the fix runs, so a fix that takes the process down with it still
 * counts. Nothing is ever edited in place: what an attempt came to, when it has no end record,
 * is worked out on read from the host records around it (`fold`). The file is a `SealedLog`.
 */
import { z } from "zod";
import { scrubCredentialTokens } from "../credentialScrub.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import { SealedLog } from "../sealedFile.ts";
import {
  signatureKey,
  type ErrorClass,
  type ErrorName,
  type FailureSignature,
} from "./signature.ts";

export type AttemptResult = "verified" | "failed" | "crashed" | "interrupted" | "skipped";
export type JobOutcome = "fixed" | "worked_around" | "gave_up" | "cancelled" | "needs_code_fix";
export type JournalHost = "daemon" | "desktop";

/**
 * A job that began within 10 minutes of the same part's last fix carries the run of fixes so far:
 * its tries, how many times it worked, and when the first of those jobs began (R-M, I2).
 */
export type CarriedRun = { attempts: number; fixes: number; since: number };

export type JournalRecord =
  | {
      t: "job-start";
      jobId: string;
      target: string;
      signature: FailureSignature;
      hintKind: string;
      host: JournalHost;
      carried?: CarriedRun;
      at: number;
    }
  | { t: "attempt-start"; jobId: string; n: number; fix: string; waitMs: number; at: number }
  | {
      t: "attempt-end";
      jobId: string;
      n: number;
      result: AttemptResult;
      verify: { what: string; ok: boolean; detail?: string } | null;
      at: number;
    }
  | {
      t: "job-end";
      jobId: string;
      outcome: JobOutcome;
      fixThatWorked: string | null;
      codeSuspect?: {
        errorClass: ErrorClass;
        topFrame: string;
        errorName?: ErrorName;
        callers?: string[];
      };
      detail?: string;
      quiet?: boolean;
      at: number;
    }
  | { t: "host-start"; host: JournalHost; at: number }
  | { t: "host-stop"; host: JournalHost; at: number }
  | { t: "retry"; target: string; at: number };

export type RepairAttempt = {
  n: number;
  fix: string;
  waitMs: number;
  startedAt: number;
  /** Null while it is still running (or judged without an end record). */
  endedAt: number | null;
  /** Null while it may still be running in a live process. */
  result: AttemptResult | null;
  verify: { what: string; ok: boolean; detail?: string } | null;
};

/** The folded view of one job, as the card, the CLI and reports use it. */
export type RepairJob = {
  id: string;
  target: string;
  signature: FailureSignature;
  hintKind: string;
  host: JournalHost;
  startedAt: number;
  endedAt: number | null;
  attempts: RepairAttempt[];
  /** Null while the job is still running. */
  outcome: JobOutcome | null;
  fixThatWorked: string | null;
  codeSuspect?: {
    errorClass: ErrorClass;
    topFrame: string;
    errorName?: ErrorName;
    callers?: string[];
  };
  detail?: string;
  /** A second give-up within 24 h: say nothing new about it. */
  quiet?: boolean;
  /** The run of fixes this job follows on from, when the part broke again soon after one. */
  carried?: CarriedRun;
};

export type RecoveredAttempt = { jobId: string; n: number; result: "crashed" | "interrupted" };

const errorClassSchema = z.enum([
  "exit",
  "enoent",
  "econnrefused",
  "timeout",
  "digest",
  "oom",
  "load",
  "programming",
  "too-slow",
  "other",
]);
const hostSchema = z.enum(["daemon", "desktop"]);
const at = z.number().finite();
const attemptResultSchema = z.enum(["verified", "failed", "crashed", "interrupted", "skipped"]);
const outcomeSchema = z.enum(["fixed", "worked_around", "gave_up", "cancelled", "needs_code_fix"]);
const signatureSchema = z.object({ target: z.string(), errorClass: errorClassSchema });

const recordSchema: z.ZodType<JournalRecord> = z.discriminatedUnion("t", [
  z.object({
    t: z.literal("job-start"),
    jobId: z.string(),
    target: z.string(),
    signature: signatureSchema,
    hintKind: z.string(),
    host: hostSchema,
    carried: z
      .object({
        attempts: z.number().int().min(0),
        fixes: z.number().int().min(0),
        since: at,
      })
      .optional(),
    at,
  }),
  z.object({
    t: z.literal("attempt-start"),
    jobId: z.string(),
    n: z.number().int(),
    fix: z.string(),
    waitMs: z.number(),
    at,
  }),
  z.object({
    t: z.literal("attempt-end"),
    jobId: z.string(),
    n: z.number().int(),
    result: attemptResultSchema,
    verify: z
      .object({ what: z.string(), ok: z.boolean(), detail: z.string().optional() })
      .nullable(),
    at,
  }),
  z.object({
    t: z.literal("job-end"),
    jobId: z.string(),
    outcome: outcomeSchema,
    fixThatWorked: z.string().nullable(),
    codeSuspect: z
      .object({
        errorClass: errorClassSchema,
        topFrame: z.string(),
        errorName: z.enum(["TypeError", "ReferenceError", "RangeError"]).optional(),
        callers: z.array(z.string()).optional(),
      })
      .optional(),
    detail: z.string().optional(),
    quiet: z.boolean().optional(),
    at,
  }),
  z.object({ t: z.literal("host-start"), host: hostSchema, at }),
  z.object({ t: z.literal("host-stop"), host: hostSchema, at }),
  z.object({ t: z.literal("retry"), target: z.string(), at }),
]) as z.ZodType<JournalRecord>;

/** The signature, with only its two fields, or null when it is not one (a desktop question). */
export function parseSignature(value: unknown): FailureSignature | null {
  const parsed = signatureSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The record, with only the fields a record has, or null when it is not one (a desktop append). */
export function parseJournalRecord(value: unknown): JournalRecord | null {
  const parsed = recordSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function scrubbed(record: JournalRecord): JournalRecord {
  if (record.t === "attempt-end" && record.verify?.detail !== undefined) {
    return {
      ...record,
      verify: { ...record.verify, detail: scrubCredentialTokens(record.verify.detail) },
    };
  }
  if (record.t === "job-end" && record.detail !== undefined) {
    return { ...record, detail: scrubCredentialTokens(record.detail) };
  }
  return record;
}

type Judged = "crashed" | "interrupted";

type Fold = {
  records: JournalRecord[];
  /** Jobs in `job-start` order. */
  jobs: RepairJob[];
  /** `jobId\0n` -> what a judged open attempt came to. */
  judged: Map<string, Judged>;
  /** `jobId\0n` -> index of its `attempt-start` record. */
  attemptIndex: Map<string, number>;
  /** Job ids that trimming must keep for the crash rule. */
  protectedJobs: Set<string>;
  /** Index of each job's first record. */
  firstIndex: Map<string, number>;
};

function attemptKey(jobId: string, n: number): string {
  return `${jobId}\u0000${n}`;
}

type HostState = {
  /** Attempts open in the current run: key -> pair. */
  open: Map<string, { jobId: string; pair: string }>;
  stopped: boolean;
  /** Pair -> keys of the attempts that held it open at the previous unclean end. */
  prevUnclean: Map<string, string[]>;
  /** Keys open at the latest unclean end. */
  lastUncleanKeys: string[];
  /** Jobs started in the current run. */
  runJobs: Set<string>;
};

function newHostState(): HostState {
  return {
    open: new Map(),
    stopped: false,
    prevUnclean: new Map(),
    lastUncleanKeys: [],
    runJobs: new Set(),
  };
}

function fold(records: JournalRecord[]): Fold {
  const jobById = new Map<string, RepairJob>();
  const jobs: RepairJob[] = [];
  const firstIndex = new Map<string, number>();
  const judged = new Map<string, Judged>();
  const attemptIndex = new Map<string, number>();
  const attemptByKey = new Map<string, RepairAttempt>();
  const protectedJobs = new Set<string>();
  /** Jobs whose host run has ended (a later `host-start`): none of them is still running. */
  const judgedJobs = new Set<string>();
  const hosts: Record<JournalHost, HostState> = {
    daemon: newHostState(),
    desktop: newHostState(),
  };

  const judgeRun = (host: JournalHost): void => {
    const state = hosts[host];
    const clean = state.stopped;
    const nextPrev = new Map<string, string[]>();
    for (const [key, { pair }] of state.open) {
      let result: Judged = "interrupted";
      if (!clean) {
        const before = state.prevUnclean.get(pair);
        if (before) {
          result = "crashed";
        }
        nextPrev.set(pair, [...(nextPrev.get(pair) ?? []), key]);
      }
      judged.set(key, result);
    }
    state.prevUnclean = nextPrev;
    state.lastUncleanKeys = clean ? [] : [...state.open.keys()];
    state.open = new Map();
    state.stopped = false;
    for (const jobId of state.runJobs) judgedJobs.add(jobId);
    state.runJobs = new Set();
  };

  records.forEach((record, index) => {
    switch (record.t) {
      case "job-start": {
        if (jobById.has(record.jobId)) return;
        const job: RepairJob = {
          id: record.jobId,
          target: record.target,
          signature: record.signature,
          hintKind: record.hintKind,
          host: record.host,
          startedAt: record.at,
          endedAt: null,
          attempts: [],
          outcome: null,
          fixThatWorked: null,
          ...(record.carried === undefined ? {} : { carried: record.carried }),
        };
        jobById.set(record.jobId, job);
        jobs.push(job);
        firstIndex.set(record.jobId, index);
        hosts[record.host].runJobs.add(record.jobId);
        return;
      }
      case "attempt-start": {
        const job = jobById.get(record.jobId);
        if (!job) return;
        const key = attemptKey(record.jobId, record.n);
        if (attemptByKey.has(key)) return;
        const attempt: RepairAttempt = {
          n: record.n,
          fix: record.fix,
          waitMs: record.waitMs,
          startedAt: record.at,
          endedAt: null,
          result: null,
          verify: null,
        };
        job.attempts.push(attempt);
        attemptByKey.set(key, attempt);
        attemptIndex.set(key, index);
        hosts[job.host].open.set(key, {
          jobId: record.jobId,
          pair: `${signatureKey(job.signature)}\u0000${record.fix}`,
        });
        return;
      }
      case "attempt-end": {
        const job = jobById.get(record.jobId);
        const key = attemptKey(record.jobId, record.n);
        const attempt = attemptByKey.get(key);
        if (!job || !attempt) return;
        attempt.endedAt = record.at;
        attempt.result = record.result;
        attempt.verify = record.verify;
        const state = hosts[job.host];
        state.open.delete(key);
        if (record.result === "verified") {
          state.prevUnclean.delete(`${signatureKey(job.signature)}\u0000${attempt.fix}`);
        }
        return;
      }
      case "job-end": {
        const job = jobById.get(record.jobId);
        if (!job) return;
        job.endedAt = record.at;
        job.outcome = record.outcome;
        job.fixThatWorked = record.fixThatWorked;
        if (record.codeSuspect) job.codeSuspect = record.codeSuspect;
        if (record.detail !== undefined) job.detail = record.detail;
        if (record.quiet !== undefined) job.quiet = record.quiet;
        return;
      }
      case "host-stop":
        hosts[record.host].stopped = true;
        return;
      case "host-start":
        judgeRun(record.host);
        return;
      case "retry":
        // "Try again" starts the count afresh: one unclean end never re-bars on its own.
        for (const state of Object.values(hosts)) {
          for (const [pair, keys] of state.prevUnclean) {
            const jobId = (keys[0] ?? "").split("\u0000")[0] ?? "";
            if (jobById.get(jobId)?.signature.target === record.target) {
              state.prevUnclean.delete(pair);
            }
          }
        }
        return;
    }
  });

  // What the judged attempts came to; a job that never ended, in a run that has ended, was cut short.
  for (const [key, result] of judged) {
    const attempt = attemptByKey.get(key);
    if (attempt && attempt.result === null) attempt.result = result;
  }
  for (const job of jobs) {
    if (job.outcome === null && judgedJobs.has(job.id)) job.outcome = "cancelled";
  }
  // Attempts a later trim must keep: still open in a live run, or open at the latest unclean end.
  for (const state of Object.values(hosts)) {
    for (const { jobId } of state.open.values()) protectedJobs.add(jobId);
    for (const key of state.lastUncleanKeys) protectedJobs.add(key.split("\u0000")[0] ?? "");
  }
  return { records, jobs, judged, attemptIndex, protectedJobs, firstIndex };
}

const HISTORY_UNREADABLE =
  "Her repair log could not be read, so which fixes crashed her is not known.";

/**
 * The repair log could not be read this session, so which fixes crashed her is unknown (Minor 5).
 * `barred` throws it rather than answer "none".
 */
export class RepairHistoryUnreadable extends Error {
  constructor() {
    super(HISTORY_UNREADABLE);
    this.name = "RepairHistoryUnreadable";
  }
}

/**
 * True for the journal's own "could not be read" answer, wherever it was thrown (NB4). Over the
 * daemon's socket only an error's message crosses, so the desktop knows it by its wording.
 */
export function isRepairHistoryUnreadable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "RepairHistoryUnreadable" || error.message === HISTORY_UNREADABLE;
}

export class RepairJournal {
  private readonly log: SealedLog;
  private unreadable = false;

  constructor(file: string, log?: SealedLog) {
    this.log = log ?? new SealedLog(file);
  }

  useEncryptedStore(enc: EncryptedStore): Promise<void> {
    return this.log.useEncryptedStore(enc);
  }

  /**
   * Appends and the rewrite of `trim` run one after another through this chain, so a record
   * issued while a trim is reading is never erased by its `clear()`, and two trims never
   * overlap.
   */
  private chain: Promise<void> = Promise.resolve();

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Resolves once the record is written. A failure to write is the caller's to know. */
  append(record: JournalRecord): Promise<void> {
    const line = `${JSON.stringify(scrubbed(record))}\n`;
    return this.enqueue(() => this.log.append(line));
  }

  /** Resolves once every append and trim issued before this call has been written (or has failed). */
  async whenSaved(): Promise<void> {
    await this.chain;
    await this.log.whenWritten();
  }

  /**
   * True once a read of the log failed this session (Minor 5): an empty history is then unknown,
   * not empty, for the rest of the session.
   */
  get historyUnreadable(): boolean {
    return this.unreadable;
  }

  /** Every valid record, in file order; nothing when the log cannot be read (then marked). */
  private async readRecords(): Promise<JournalRecord[]> {
    let raw: unknown[];
    try {
      raw = await this.log.readAll();
    } catch {
      this.unreadable = true;
      return [];
    }
    const records: JournalRecord[] = [];
    for (const item of raw) {
      const parsed = recordSchema.safeParse(item);
      if (parsed.success) records.push(parsed.data);
    }
    return records;
  }

  /** Reads after every append and trim issued so far, so never a half-cleared log. */
  private async read(): Promise<JournalRecord[]> {
    await this.chain;
    return this.readRecords();
  }

  async jobs(): Promise<RepairJob[]> {
    return fold(await this.read()).jobs;
  }

  /**
   * What each attempt left open by an earlier run of a host came to. Nothing is written back:
   * the verdict is worked out again from the records on every read. A host appends its own
   * `host-start` first, then calls this.
   */
  async recoverOpenAttempts(): Promise<RecoveredAttempt[]> {
    const { judged } = fold(await this.read());
    const out: RecoveredAttempt[] = [];
    for (const [key, result] of judged) {
      const [jobId = "", n = "0"] = key.split("\u0000");
      out.push({ jobId, n: Number(n), result });
    }
    return out;
  }

  /** Per fix: how often it verified, and how many failures it has had since it last did. */
  async fixStats(
    sig: FailureSignature,
  ): Promise<Map<string, { verified: number; failedInARow: number }>> {
    const wanted = signatureKey(sig);
    const stats = new Map<string, { verified: number; failedInARow: number }>();
    // A brain too slow on this processor is no fault any fix mends (G25): nothing it went through
    // may become the first fix tried for it.
    if (sig.errorClass === "too-slow") return stats;
    for (const job of fold(await this.read()).jobs) {
      if (signatureKey(job.signature) !== wanted) continue;
      for (const attempt of job.attempts) {
        const stat = stats.get(attempt.fix) ?? { verified: 0, failedInARow: 0 };
        stats.set(attempt.fix, stat);
        if (attempt.result === "verified") {
          stat.verified += 1;
          stat.failedInARow = 0;
        } else if (attempt.result === "failed" || attempt.result === "crashed") {
          stat.failedInARow += 1;
        }
      }
    }
    return stats;
  }

  /**
   * The fixes that crashed the process for this signature, unless "try again" came after. Throws
   * `RepairHistoryUnreadable` once a read has failed this session: "none" would be a guess.
   */
  async barred(sig: FailureSignature): Promise<Set<string>> {
    const records = await this.read();
    if (this.unreadable) throw new RepairHistoryUnreadable();
    const { jobs, attemptIndex } = fold(records);
    let retryAt = -1;
    records.forEach((record, index) => {
      if (record.t === "retry" && record.target === sig.target) retryAt = index;
    });
    const wanted = signatureKey(sig);
    const barred = new Set<string>();
    for (const job of jobs) {
      if (signatureKey(job.signature) !== wanted) continue;
      for (const attempt of job.attempts) {
        const started = attemptIndex.get(attemptKey(job.id, attempt.n)) ?? -1;
        if (attempt.result === "crashed" && started > retryAt) barred.add(attempt.fix);
      }
    }
    return barred;
  }

  /**
   * Once there are more than `maxJobs + 100` jobs, keeps the newest `maxJobs` of them, and any
   * older one with an attempt still open in a live run or open at its host's latest unclean
   * end, with every host and retry record from the oldest kept job on. Below that it does
   * nothing, so the rewrite is rare.
   *
   * The rewrite is `clear()` then one `append`, and a stop between the two loses the journal.
   * That window is accepted: losing history never makes a fix run (nothing is barred without
   * a record of a crash), and the window is small and rare. Run as one link of the chain,
   * so no append or other trim lands inside it.
   */
  trim(maxJobs: number): Promise<void> {
    return this.enqueue(async () => {
      const records = await this.readRecords();
      const { jobs, protectedJobs, firstIndex } = fold(records);
      if (jobs.length <= maxJobs + TRIM_SLACK_JOBS) return;
      const keep = new Set<string>(maxJobs > 0 ? jobs.slice(-maxJobs).map((j) => j.id) : []);
      for (const id of protectedJobs) if (firstIndex.has(id)) keep.add(id);
      let cutoff = Infinity;
      for (const id of keep) cutoff = Math.min(cutoff, firstIndex.get(id) ?? Infinity);
      const kept = records.filter((record, index) => {
        if (record.t === "host-start" || record.t === "host-stop" || record.t === "retry") {
          return index > cutoff;
        }
        return keep.has(record.jobId);
      });
      await this.log.clear();
      if (kept.length > 0) {
        await this.log.append(kept.map((r) => `${JSON.stringify(r)}\n`).join(""));
      }
    });
  }
}

/** How far past `maxJobs` the journal may grow before `trim` rewrites it. */
const TRIM_SLACK_JOBS = 100;
