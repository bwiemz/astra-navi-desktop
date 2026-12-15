/**
 * The code-fix journal: a write-ahead record of every job that fixes her own code.
 *
 * Like part 2's `RepairJournal`, nothing is edited in place. A try is written before it runs, and
 * what a job and its tries came to is worked out on read (`fold`). The file is a `SealedLog`
 * (`codeFixes.jsonl` in the data dir). A record that is not valid, field by field, is skipped.
 *
 * A try with a start and no end is live when this instance wrote the start and has not yet seen
 * the end (R25); a try left open by an earlier process is `interrupted`, with `endedAt` null (no
 * record says when it stopped), does not count, and puts its job back to `queued`.
 */
import { z } from "zod";
import { scrubCredentialTokens } from "../../credentialScrub.ts";
import type { EncryptedStore } from "../../encryptedStore.ts";
import { SealedLog } from "../../sealedFile.ts";
import { ERROR_NAMES } from "../signature.ts";
import { CHECK_NAMES } from "./checks.ts";
import type { BaseStamp, CodeFault, CodeFixJob, CodeFixTry, ReadyFix, TryStage } from "./types.ts";

export type CodeFixRecord = { jobId: string; at: number } & (
  | { t: "cf-queued"; fault: CodeFault }
  | { t: "cf-joined" }
  | { t: "cf-try-start"; n: number; brain: string; replay?: true; base?: BaseStamp }
  | {
      t: "cf-try-end";
      n: number;
      result: "failed" | "passed" | "interrupted";
      stage: TryStage | null;
      summary: string | null;
    }
  | { t: "cf-ready"; ready: ReadyFix }
  | { t: "cf-told" }
  | { t: "cf-applied"; commit: string; branch: string; detachedHead: boolean }
  | { t: "cf-undone"; commit: string }
  | { t: "cf-declined" }
  | { t: "cf-try-again" }
  | { t: "cf-remake"; base: BaseStamp }
  | { t: "cf-ended"; outcome: "gave_up" | "cancelled"; detail?: string }
);

const jobId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const at = z.number().finite();
const n = z.number().int().positive();
const hex = (...lengths: number[]): z.ZodString =>
  z.string().regex(new RegExp(`^(?:${lengths.map((l) => `[0-9a-f]{${l}}`).join("|")})$`));
const commitId = hex(40, 64);
const baseSchema = z.object({ commit: commitId, branch: z.string().nullable() });
const stageSchema = z.enum(["brain", "isolate", "patch", "verify"]);
/** A crash record as `cf-queued` holds it; the service checks a new fault with it too. */
export const codeFaultSchema = z.object({
  tool: z.string(),
  errorName: z.enum(ERROR_NAMES),
  topFrame: z.string(),
  callers: z.array(z.string()),
  message: z.string().optional(),
  base: baseSchema,
  recordedAt: at,
});
const readySchema = z.object({
  base: baseSchema,
  patch: z.string(),
  digest: hex(64),
  testPath: z.string(),
  test: z.string(),
  note: z.string(),
  checks: z.array(z.enum(CHECK_NAMES)),
  brain: z.string(),
  swallowsError: z.boolean(),
  files: z.array(z.string()),
});

const recordSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("cf-queued"), jobId, at, fault: codeFaultSchema }),
  z.object({ t: z.literal("cf-joined"), jobId, at }),
  z.object({
    t: z.literal("cf-try-start"),
    jobId,
    at,
    n,
    brain: z.string(),
    replay: z.literal(true).optional(),
    /** A replay's base, HEAD as it started (M4). */
    base: baseSchema.optional(),
  }),
  z.object({
    t: z.literal("cf-try-end"),
    jobId,
    at,
    n,
    result: z.enum(["failed", "passed", "interrupted"]),
    stage: stageSchema.nullable(),
    summary: z.string().nullable(),
  }),
  z.object({ t: z.literal("cf-ready"), jobId, at, ready: readySchema }),
  z.object({ t: z.literal("cf-told"), jobId, at }),
  z.object({
    t: z.literal("cf-applied"),
    jobId,
    at,
    commit: commitId,
    branch: z.string(),
    detachedHead: z.boolean(),
  }),
  z.object({ t: z.literal("cf-undone"), jobId, at, commit: commitId }),
  z.object({ t: z.literal("cf-declined"), jobId, at }),
  z.object({ t: z.literal("cf-try-again"), jobId, at }),
  z.object({ t: z.literal("cf-remake"), jobId, at, base: baseSchema }),
  z.object({
    t: z.literal("cf-ended"),
    jobId,
    at,
    outcome: z.enum(["gave_up", "cancelled"]),
    detail: z.string().optional(),
  }),
]);

/**
 * Compile-time only: the schema and the record type agree both ways, so a name added to either
 * list or a field changed on one side fails the type check instead of dropping records (T7-172).
 */
type SchemaRecord = z.infer<typeof recordSchema>;
const schemaAgrees: [SchemaRecord] extends [CodeFixRecord]
  ? [CodeFixRecord] extends [SchemaRecord]
    ? true
    : never
  : never = true;
void schemaAgrees;

function scrubbed(record: CodeFixRecord): CodeFixRecord {
  switch (record.t) {
    case "cf-queued":
      return record.fault.message === undefined
        ? record
        : {
            ...record,
            fault: { ...record.fault, message: scrubCredentialTokens(record.fault.message) },
          };
    case "cf-try-end":
      return record.summary === null
        ? record
        : { ...record, summary: scrubCredentialTokens(record.summary) };
    case "cf-ended":
      return record.detail === undefined
        ? record
        : { ...record, detail: scrubCredentialTokens(record.detail) };
    default:
      return record;
  }
}

function tryKey(id: string, tryN: number): string {
  return `${id}\u0000${tryN}`;
}

/**
 * Folds one job's records in order. A record whose move makes no sense from the job's state (for
 * example `cf-applied` on a queued job) is ignored, and so is a record for an unknown job.
 */
function fold(records: CodeFixRecord[], live: ReadonlySet<string>): CodeFixJob[] {
  const byId = new Map<string, CodeFixJob>();
  const jobs: CodeFixJob[] = [];

  /** A try left open by an earlier process was cut off: it did not run on, and the job is free again. */
  const settle = (job: CodeFixJob): void => {
    for (const t of job.tries) {
      if (t.result === null && !live.has(tryKey(job.id, t.n))) t.result = "interrupted";
    }
    if (job.state === "working" && !job.tries.some((t) => t.result === null)) job.state = "queued";
  };

  for (const r of records) {
    if (r.t === "cf-queued") {
      if (byId.has(r.jobId)) continue;
      const job: CodeFixJob = {
        id: r.jobId,
        fault: r.fault,
        base: r.fault.base,
        state: "queued",
        tries: [],
        joined: 0,
        ready: null,
        remake: null,
        applied: null,
        undone: null,
        told: false,
        detail: null,
        createdAt: r.at,
        endedAt: null,
        countFrom: 0,
      };
      byId.set(r.jobId, job);
      jobs.push(job);
      continue;
    }
    const job = byId.get(r.jobId);
    if (!job) continue;
    // A try's own end closes it before it can be judged cut off.
    if (r.t === "cf-try-start") {
      // The same number started again: a still-open try with it was cut off, even when this
      // instance's live set holds that number (the live key cannot tell the two starts apart).
      for (const t of job.tries) if (t.n === r.n && t.result === null) t.result = "interrupted";
    }
    if (r.t !== "cf-try-end") settle(job);
    const open = job.state === "queued" || job.state === "working" || job.state === "ready";
    switch (r.t) {
      case "cf-joined":
        // An applied fix is joined while the code she runs does not hold it yet (I2).
        if (open || (job.state === "applied" && job.undone === null)) job.joined += 1;
        break;
      case "cf-try-start": {
        // Try numbers are unique per job (R29): a start that reuses the number of a try a restart
        // cut off supersedes it, and one that repeats a try with a real result is ignored.
        const same = job.tries.findIndex((t) => t.n === r.n);
        if (job.state === "queued" && (same < 0 || job.tries[same]?.result === "interrupted")) {
          const t: CodeFixTry = {
            n: r.n,
            brain: r.brain,
            replay: r.replay === true,
            startedAt: r.at,
            endedAt: null,
            result: null,
            stage: null,
            summary: null,
          };
          if (same < 0) job.tries.push(t);
          else job.tries[same] = t;
          job.state = "working";
          // A replay runs on his folder as it was when it started, not at his click (M4).
          if (r.replay === true && r.base !== undefined) job.base = r.base;
        }
        break;
      }
      case "cf-try-end": {
        const t = job.tries.find((x) => x.n === r.n);
        if (!t || t.result !== null) break;
        t.result = r.result;
        t.endedAt = r.at;
        t.stage = r.stage;
        t.summary = r.summary;
        // A replay that reached a verdict is not replayed again (R30); an interrupted one is.
        if (r.result !== "interrupted") job.remake = null;
        if (r.result !== "passed" && job.state === "working") job.state = "queued";
        break;
      }
      case "cf-ready":
        if (job.state === "queued" || job.state === "working") {
          job.state = "ready";
          job.ready = r.ready;
          job.remake = null;
          // A `cf-told` is for the outcome it follows: a fix made again (after Try again or a
          // re-make) is new to him, even when he was told of an earlier one (R47).
          job.told = false;
        }
        break;
      case "cf-told":
        // A give-up is told once too, so a restart does not tell it again.
        if (job.state === "ready" || job.state === "applied" || job.state === "gave_up") {
          job.told = true;
        }
        break;
      case "cf-applied":
        if (job.state === "ready") {
          job.state = "applied";
          job.applied = {
            commit: r.commit,
            branch: r.branch,
            detachedHead: r.detachedHead,
            at: r.at,
          };
        }
        break;
      case "cf-undone":
        if (job.state === "applied") job.undone = { commit: r.commit, at: r.at };
        break;
      case "cf-declined":
        if (job.state === "ready") {
          job.state = "declined";
          job.endedAt = r.at;
        }
        break;
      case "cf-try-again":
        if (job.state === "declined" || job.state === "gave_up") {
          job.state = "queued";
          job.ready = null;
          job.remake = null;
          job.endedAt = null;
          job.detail = null;
          job.countFrom = job.tries.length;
        }
        break;
      case "cf-remake":
        if (job.state === "ready") {
          // The fix moves to `remake`, so the re-make can replay it on the new base (R30).
          job.state = "queued";
          job.base = r.base;
          job.remake = job.ready;
          job.ready = null;
        }
        break;
      case "cf-ended":
        if (open) {
          job.state = r.outcome;
          // A give-up is new to him too, whatever he was told before it (R47).
          if (r.outcome === "gave_up") job.told = false;
          job.remake = null;
          job.detail = r.detail ?? null;
          job.endedAt = r.at;
        }
        break;
    }
  }
  for (const job of jobs) settle(job);
  return jobs;
}

export class CodeFixJournal {
  private readonly log: SealedLog;
  /** Tries this instance started and has not yet seen ended: the ones that are running now (R25). */
  private readonly live = new Set<string>();
  private chain: Promise<void> = Promise.resolve();

  constructor(file: string, log?: SealedLog) {
    this.log = log ?? new SealedLog(file);
  }

  useEncryptedStore(enc: EncryptedStore): Promise<void> {
    return this.log.useEncryptedStore(enc);
  }

  /** Resolves once the record is written. A failure to write is the caller's to know. */
  append(record: CodeFixRecord): Promise<void> {
    const line = `${JSON.stringify(scrubbed(record))}\n`;
    const run = this.chain.then(() => this.log.append(line));
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run.then(() => {
      if (record.t === "cf-try-start") this.live.add(tryKey(record.jobId, record.n));
      if (record.t === "cf-try-end") this.live.delete(tryKey(record.jobId, record.n));
    });
  }

  /** Every job, in `cf-queued` order. */
  async jobs(): Promise<CodeFixJob[]> {
    await this.chain;
    const raw = await this.log.readAll();
    const records: CodeFixRecord[] = [];
    for (const item of raw) {
      const parsed = recordSchema.safeParse(item);
      if (parsed.success) records.push(parsed.data);
    }
    return fold(records, this.live);
  }
}
