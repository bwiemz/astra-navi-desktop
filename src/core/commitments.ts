import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { SealedDocument } from "./sealedFile.ts";
import { sameProjectPath } from "./ubtLog.ts";

export const MAX_ACTIVE_WATCHES = 8;
export const DEFAULT_WATCH_LIFETIME_MS = 12 * 3_600_000;
export const ENDED_RETENTION_MS = 24 * 3_600_000;
export const HISTORY_LIMIT = 20;

export type EndReason = "deadline" | "lifetime" | "cancelled" | "source_lost";

export interface CommitmentSubject {
  projectName: string;
  projectPath: string;
  projectDir: string;
  logsDir: string;
}

export interface WatchResultRecord {
  at: string;
  outcome: "failed" | "passed";
  branch: string;
  run: string;
  source: "editor" | "ubt";
  firstError?: { file?: string; line?: number; phase?: string; message: string };
}

export interface Commitment {
  id: string;
  kind: "build_watch";
  status: "watching" | "needs_you" | "ended";
  endReason?: EndReason;
  createdAt: string;
  endsAt: string;
  deadline?: string;
  promise: string;
  subject: CommitmentSubject;
  last?: WatchResultRecord;
  told?: { run: string; at: string; firstErrorKey: string };
  history: WatchResultRecord[];
  /** Opaque here: the watch policy keeps its own state in it and parses it back itself. */
  policy: Record<string, unknown>;
  endedAt?: string;
}

const ResultSchema = z.object({
  at: z.string(),
  outcome: z.enum(["failed", "passed"]),
  branch: z.string(),
  run: z.string(),
  source: z.enum(["editor", "ubt"]),
  firstError: z
    .object({
      file: z.string().optional(),
      line: z.number().optional(),
      phase: z.string().optional(),
      message: z.string(),
    })
    .optional(),
});

const CommitmentSchema = z.object({
  id: z.string(),
  kind: z.literal("build_watch"),
  status: z.enum(["watching", "needs_you", "ended"]),
  endReason: z.enum(["deadline", "lifetime", "cancelled", "source_lost"]).optional(),
  createdAt: z.string(),
  endsAt: z.string(),
  deadline: z.string().optional(),
  promise: z.string(),
  subject: z.object({
    projectName: z.string(),
    projectPath: z.string(),
    projectDir: z.string(),
    logsDir: z.string(),
  }),
  last: ResultSchema.optional(),
  told: z.object({ run: z.string(), at: z.string(), firstErrorKey: z.string() }).optional(),
  history: z.array(ResultSchema),
  policy: z.record(z.string(), z.unknown()),
  endedAt: z.string().optional(),
});

const LedgerFileSchema = z.object({
  version: z.literal(1),
  commitments: z.array(CommitmentSchema),
  approvedWatchRoots: z.array(z.string()),
  ubtLogApproved: z.boolean(),
});

export interface CommitmentLedgerOptions {
  file: string;
  encryptedStore?: EncryptedStore | null;
  now?: () => Date;
  /** Which platform's path rules compare project paths; defaults to this machine's. */
  platform?: NodeJS.Platform;
}

function copyOf(c: Commitment): Commitment {
  return structuredClone(c);
}

/** The durable record of the builds she promised to watch. */
export class CommitmentLedger {
  private readonly options: CommitmentLedgerOptions;
  private readonly sealed: SealedDocument | null;
  private commitments: Commitment[] = [];
  private roots: string[] = [];
  private ubtApproved = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: CommitmentLedgerOptions) {
    this.options = options;
    this.sealed = options.encryptedStore
      ? new SealedDocument(options.file, options.encryptedStore, "commitments.enc")
      : null;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform;
  }

  private pruneEnded(): void {
    const cutoff = this.now().getTime() - ENDED_RETENTION_MS;
    this.commitments = this.commitments.filter((c) => {
      if (c.status !== "ended") return true;
      const endedAt = Date.parse(c.endedAt ?? c.endsAt);
      return !Number.isFinite(endedAt) || endedAt >= cutoff;
    });
  }

  /** Reads the saved record. A damaged or foreign file loads as empty; this never throws. */
  async load(): Promise<void> {
    try {
      const raw = this.sealed
        ? await this.sealed.read()
        : await readFile(this.options.file, "utf8").catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
          });
      if (raw === null) return;
      const parsed = LedgerFileSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        console.warn("[commitments] saved watches are in an unknown format; starting empty");
        return;
      }
      this.commitments = parsed.data.commitments;
      this.roots = parsed.data.approvedWatchRoots;
      this.ubtApproved = parsed.data.ubtLogApproved;
      this.pruneEnded();
    } catch (error) {
      console.warn("[commitments] could not read saved watches; starting empty:", error);
    }
  }

  list(filter?: { active?: boolean }): Commitment[] {
    return this.commitments
      .filter((c) => filter?.active === undefined || (c.status !== "ended") === filter.active)
      .map(copyOf);
  }

  get(id: string): Commitment | undefined {
    const found = this.commitments.find((c) => c.id === id);
    return found ? copyOf(found) : undefined;
  }

  findActiveByProject(projectPath: string, platform: NodeJS.Platform): Commitment | undefined {
    const found = this.commitments.find(
      (c) => c.status !== "ended" && sameProjectPath(c.subject.projectPath, projectPath, platform),
    );
    return found ? copyOf(found) : undefined;
  }

  async startWatch(input: {
    subject: CommitmentSubject;
    promise: string;
    endsAt?: Date;
    /** The end Captain gave; it is the watch's end, and stays apart from the 12-hour default. */
    deadline?: Date;
    policy: Record<string, unknown>;
  }): Promise<
    { ok: true; commitment: Commitment; updated: boolean } | { ok: false; reason: "cap" }
  > {
    const now = this.now();
    const endsAt = (
      input.deadline ??
      input.endsAt ??
      new Date(now.getTime() + DEFAULT_WATCH_LIFETIME_MS)
    ).toISOString();
    const deadline = input.deadline?.toISOString();
    const existing = this.commitments.find(
      (c) =>
        c.status !== "ended" &&
        sameProjectPath(c.subject.projectPath, input.subject.projectPath, this.platform),
    );
    if (existing) {
      existing.endsAt = endsAt;
      if (deadline === undefined) delete existing.deadline;
      else existing.deadline = deadline;
      existing.promise = input.promise;
      await this.persist();
      return { ok: true, commitment: copyOf(existing), updated: true };
    }
    const activeCount = this.commitments.filter((c) => c.status !== "ended").length;
    if (activeCount >= MAX_ACTIVE_WATCHES) return { ok: false, reason: "cap" };
    const commitment: Commitment = {
      id: `cmt-${randomBytes(6).toString("hex")}`,
      kind: "build_watch",
      status: "watching",
      createdAt: now.toISOString(),
      endsAt,
      ...(deadline === undefined ? {} : { deadline }),
      promise: input.promise,
      subject: { ...input.subject },
      history: [],
      policy: structuredClone(input.policy),
    };
    this.commitments.push(commitment);
    await this.persist();
    return { ok: true, commitment: copyOf(commitment), updated: false };
  }

  async update(id: string, mutate: (c: Commitment) => void): Promise<Commitment | undefined> {
    const target = this.commitments.find((c) => c.id === id);
    if (!target) return undefined;
    const draft = copyOf(target);
    mutate(draft);
    draft.history = draft.history.slice(-HISTORY_LIMIT);
    this.commitments[this.commitments.indexOf(target)] = draft;
    await this.persist();
    return copyOf(draft);
  }

  async end(id: string, reason: EndReason): Promise<Commitment | undefined> {
    const target = this.commitments.find((c) => c.id === id);
    if (!target) return undefined;
    if (target.status !== "ended") {
      target.status = "ended";
      target.endReason = reason;
      target.endedAt = this.now().toISOString();
      await this.persist();
    }
    return copyOf(target);
  }

  approvedRoots(): string[] {
    return [...this.roots];
  }

  async approveRoot(dir: string): Promise<void> {
    if (this.roots.includes(dir)) return;
    this.roots.push(dir);
    await this.persist();
  }

  ubtLogApproved(): boolean {
    return this.ubtApproved;
  }

  async approveUbtLog(): Promise<void> {
    if (this.ubtApproved) return;
    this.ubtApproved = true;
    await this.persist();
  }

  /** Waits for any in-flight save to settle. */
  async flush(): Promise<void> {
    await this.writeChain.catch(() => undefined);
  }

  async stop(): Promise<void> {
    await this.flush();
  }

  private persist(): Promise<void> {
    this.pruneEnded();
    const payload = `${JSON.stringify(
      {
        version: 1,
        commitments: this.commitments,
        approvedWatchRoots: this.roots,
        ubtLogApproved: this.ubtApproved,
      },
      null,
      2,
    )}\n`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        if (this.sealed) {
          await this.sealed.write(payload);
          return;
        }
        await mkdir(dirname(this.options.file), { recursive: true, mode: 0o700 });
        await writeFileDurably(this.options.file, payload);
      })
      .catch((error: unknown) => {
        console.warn("[commitments] could not save watches:", error);
      });
    return this.writeChain;
  }
}
