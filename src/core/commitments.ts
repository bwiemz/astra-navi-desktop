import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { SealedDocument } from "./sealedFile.ts";
import { sameProjectPath } from "./ubtLog.ts";

export const MAX_ACTIVE_WATCHES = 8;
export const DEFAULT_WATCH_LIFETIME_MS = 12 * 3_600_000;
export const ENDED_RETENTION_MS = 24 * 3_600_000;
export const HISTORY_LIMIT = 20;

export type EndReason = "deadline" | "lifetime" | "cancelled" | "source_lost";

export type WatchBranchAttribution =
  | "explicit"
  | "log_metadata"
  | "git_reflog"
  | "current_head"
  | "historical_mismatch"
  | "unknown";

export type WatchNotificationDeliveryStatus =
  | "delivered"
  | "rejected"
  | "suppressed"
  | "not_attempted";

export type WatchNotificationChannel =
  | "desktop"
  | "notice"
  | "phone"
  | "digest"
  | "callback"
  | "none";

export interface WatchNotificationDeliveryRecord {
  status: WatchNotificationDeliveryStatus;
  delivered: boolean;
  channel: WatchNotificationChannel;
  reason?: string;
  tellKey?: string;
  tellReason?: "failure" | "green_again" | "end" | "source_lost";
  /** The saved story a told failure card called back (C1 shared stories): its id, never its words. */
  storyId?: string;
  recordedAt: string;
}

export interface WatchTargetWatermark {
  /** Effective completion or log timestamp (epoch ms) of the newest accepted result. */
  at: number;
  /** Optional monotonic build revision for this `(branch, target)`. */
  buildRevision?: number;
  outcome: "failed" | "passed";
  run: string;
}

export interface UnresolvedTargetFailure {
  target: string;
  branch: string;
  chain: string;
  at: string;
  firstError?: WatchResultRecord["firstError"];
  fileLine?: string;
}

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
  target?: string;
  run: string;
  source: "editor" | "ubt";
  buildRevision?: number;
  logTimestampMs?: number;
  completedAtMs?: number;
  branchAttribution?: WatchBranchAttribution;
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
  /** Monotonic per-`(branch, target)` watermark preventing older failures from reopening newer passes. */
  targetWatermarks?: Record<string, WatchTargetWatermark>;
  /** Unresolved failing targets currently active on this commitment. */
  unresolvedTargets?: UnresolvedTargetFailure[];
  /** Honest notification delivery status for the most recent notification attempt/evaluation. */
  lastNotification?: WatchNotificationDeliveryRecord;
  notificationDeliveryStatus?: WatchNotificationDeliveryStatus;
  notificationDelivered?: boolean;
  notificationDeliveryReason?: string;
  endedAt?: string;
}

const FirstErrorSchema = lazySchema(() => z.object({
  file: z.string().optional(),
  line: z.number().optional(),
  phase: z.string().optional(),
  message: z.string(),
}));

const BranchAttributionSchema = lazySchema(() => z.enum([
  "explicit",
  "log_metadata",
  "git_reflog",
  "current_head",
  "historical_mismatch",
  "unknown",
]));

const DeliveryStatusSchema = lazySchema(() => z.enum(["delivered", "rejected", "suppressed", "not_attempted"]));

const NotificationDeliveryRecordSchema = lazySchema(() => z.object({
  status: DeliveryStatusSchema,
  delivered: z.boolean(),
  channel: z.enum(["desktop", "notice", "phone", "digest", "callback", "none"]),
  reason: z.string().optional(),
  tellKey: z.string().optional(),
  tellReason: z.enum(["failure", "green_again", "end", "source_lost"]).optional(),
  storyId: z.string().optional(),
  recordedAt: z.string(),
}));

const TargetWatermarkSchema = lazySchema(() => z.object({
  at: z.number(),
  buildRevision: z.number().optional(),
  outcome: z.enum(["failed", "passed"]),
  run: z.string(),
}));

const UnresolvedTargetFailureSchema = lazySchema(() => z.object({
  target: z.string(),
  branch: z.string(),
  chain: z.string(),
  at: z.string(),
  firstError: FirstErrorSchema.optional(),
  fileLine: z.string().optional(),
}));

const ResultSchema = lazySchema(() => z.object({
  at: z.string(),
  outcome: z.enum(["failed", "passed"]),
  branch: z.string(),
  target: z.string().optional(),
  run: z.string(),
  source: z.enum(["editor", "ubt"]),
  buildRevision: z.number().optional(),
  logTimestampMs: z.number().optional(),
  completedAtMs: z.number().optional(),
  branchAttribution: BranchAttributionSchema.optional(),
  firstError: FirstErrorSchema.optional(),
}));

const CommitmentSchema = lazySchema(() => z.object({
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
  targetWatermarks: z.record(z.string(), TargetWatermarkSchema).optional(),
  unresolvedTargets: z.array(UnresolvedTargetFailureSchema).optional(),
  lastNotification: NotificationDeliveryRecordSchema.optional(),
  notificationDeliveryStatus: DeliveryStatusSchema.optional(),
  notificationDelivered: z.boolean().optional(),
  notificationDeliveryReason: z.string().optional(),
  endedAt: z.string().optional(),
}));

export function targetWatermarkKey(branch: string, target: string): string {
  return `${branch}\u0000${target}`;
}

export function effectiveRecordTimestampMs(
  record: Pick<WatchResultRecord, "at" | "logTimestampMs" | "completedAtMs">,
): number {
  if (record.completedAtMs !== undefined && Number.isFinite(record.completedAtMs)) {
    return record.completedAtMs;
  }
  if (record.logTimestampMs !== undefined && Number.isFinite(record.logTimestampMs)) {
    return record.logTimestampMs;
  }
  return Date.parse(record.at);
}

/**
 * Enforces strict monotonic build ordering per `(branch, target)` so an older failure log can
 * never overwrite, resurrect, or reopen a newer successful build.
 */
export function checkTargetWatermarkOrder(
  watermark: WatchTargetWatermark | undefined,
  incoming: { atMs: number; buildRevision?: number; outcome: "failed" | "passed" },
): { accepted: true } | { accepted: false; reason: "stale_build_revision" | "stale_log_timestamp" } {
  if (!watermark) return { accepted: true };
  const inRev = incoming.buildRevision;
  const wmRev = watermark.buildRevision;
  const hasRevs = inRev !== undefined && wmRev !== undefined;
  if (hasRevs) {
    if (inRev < wmRev) {
      return { accepted: false, reason: "stale_build_revision" };
    }
    if (inRev === wmRev && watermark.outcome === "passed" && incoming.outcome === "failed") {
      return { accepted: false, reason: "stale_build_revision" };
    }
  }
  if (Number.isFinite(incoming.atMs) && Number.isFinite(watermark.at)) {
    if (incoming.atMs < watermark.at) {
      return { accepted: false, reason: "stale_log_timestamp" };
    }
    if (
      incoming.atMs === watermark.at &&
      watermark.outcome === "passed" &&
      incoming.outcome === "failed" &&
      !(hasRevs && inRev > wmRev)
    ) {
      return { accepted: false, reason: "stale_log_timestamp" };
    }
  }
  return { accepted: true };
}

/** Ensures unconfirmed notification records are never marked `"delivered"` or `delivered: true`. */
export function sanitizeNotificationDelivery(
  record: WatchNotificationDeliveryRecord,
): WatchNotificationDeliveryRecord {
  const confirmed = record.status === "delivered" && record.delivered === true;
  const status: WatchNotificationDeliveryStatus = confirmed
    ? "delivered"
    : record.status === "delivered"
      ? "rejected"
      : record.status;
  return {
    status,
    delivered: confirmed,
    channel: record.channel,
    ...(record.reason !== undefined ? { reason: record.reason } : {}),
    ...(record.tellKey !== undefined ? { tellKey: record.tellKey } : {}),
    ...(record.tellReason !== undefined ? { tellReason: record.tellReason } : {}),
    ...(record.storyId !== undefined ? { storyId: record.storyId } : {}),
    recordedAt: record.recordedAt,
  };
}

function applyDeliveryFields(c: Commitment, delivery: WatchNotificationDeliveryRecord): void {
  const clean = sanitizeNotificationDelivery(delivery);
  c.lastNotification = clean;
  c.notificationDeliveryStatus = clean.status;
  c.notificationDelivered = clean.delivered;
  if (clean.reason !== undefined) c.notificationDeliveryReason = clean.reason;
  else delete c.notificationDeliveryReason;
}

function normalizeLoadedCommitment(c: Commitment): Commitment {
  if (c.lastNotification) {
    applyDeliveryFields(c, c.lastNotification);
  } else if (c.notificationDeliveryStatus !== undefined || c.notificationDelivered !== undefined) {
    const confirmed =
      c.notificationDeliveryStatus === "delivered" && c.notificationDelivered === true;
    c.notificationDeliveryStatus = confirmed
      ? "delivered"
      : c.notificationDeliveryStatus === "delivered"
        ? "rejected"
        : (c.notificationDeliveryStatus ?? "not_attempted");
    c.notificationDelivered = confirmed;
  }
  return c;
}

const LedgerFileSchema = lazySchema(() => z.object({
  version: z.literal(1),
  commitments: z.array(CommitmentSchema),
  approvedWatchRoots: z.array(z.string()),
  ubtLogApproved: z.boolean(),
}));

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

export const COMMITMENTS_SEALED_FILE = "commitments.enc";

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
      ? new SealedDocument(options.file, options.encryptedStore, COMMITMENTS_SEALED_FILE)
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

  /**
   * Reads the saved record. A damaged or foreign file loads as empty; this never throws. A sealed
   * one she can't read is kept aside at the next save, not written over.
   */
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
        this.sealed?.keepAsideOnNextWrite();
        console.warn("[commitments] saved watches are in an unknown format; starting empty");
        return;
      }
      this.commitments = parsed.data.commitments.map(normalizeLoadedCommitment);
      this.roots = parsed.data.approvedWatchRoots;
      this.ubtApproved = parsed.data.ubtLogApproved;
      this.pruneEnded();
    } catch (error) {
      this.sealed?.keepAsideOnNextWrite();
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
    normalizeLoadedCommitment(draft);
    draft.history = draft.history.slice(-HISTORY_LIMIT);
    this.commitments[this.commitments.indexOf(target)] = draft;
    await this.persist();
    return copyOf(draft);
  }

  /**
   * Records a build result directly into the ledger while enforcing strict monotonic build
   * ordering (`buildRevision`, `completedAtMs`, `logTimestampMs`, `at`) per `(branch, target)` so
   * a late-arriving older failure log can never overwrite or reopen a newer successful build.
   */
  async recordBuildResult(
    id: string,
    record: WatchResultRecord,
  ): Promise<{
    accepted: boolean;
    reason?: "not_found" | "ended" | "stale_build_revision" | "stale_log_timestamp";
    commitment?: Commitment;
  }> {
    const target = this.commitments.find((c) => c.id === id);
    if (!target) return { accepted: false, reason: "not_found" };
    if (target.status === "ended") {
      return { accepted: false, reason: "ended", commitment: copyOf(target) };
    }
    const targetName = record.target ?? `${target.subject.projectName}Editor`;
    const key = targetWatermarkKey(record.branch, targetName);
    const existing = target.targetWatermarks?.[key];
    const atMs = effectiveRecordTimestampMs(record);
    const order = checkTargetWatermarkOrder(existing, {
      atMs,
      ...(record.buildRevision !== undefined ? { buildRevision: record.buildRevision } : {}),
      outcome: record.outcome,
    });
    if (!order.accepted) {
      return { accepted: false, reason: order.reason, commitment: copyOf(target) };
    }
    const draft = copyOf(target);
    const normalizedRecord: WatchResultRecord = {
      ...record,
      target: targetName,
    };
    const nextWatermark: WatchTargetWatermark = {
      at: Number.isFinite(atMs) ? atMs : this.now().getTime(),
      ...(record.buildRevision !== undefined ? { buildRevision: record.buildRevision } : {}),
      outcome: record.outcome,
      run: record.run,
    };
    draft.targetWatermarks = { ...(draft.targetWatermarks ?? {}), [key]: nextWatermark };
    draft.last = normalizedRecord;
    draft.history.push(normalizedRecord);
    draft.history = draft.history.slice(-HISTORY_LIMIT);
    this.commitments[this.commitments.indexOf(target)] = draft;
    await this.persist();
    return { accepted: true, commitment: copyOf(draft) };
  }

  /**
   * Records an honest notification delivery outcome on a commitment and persists it durably.
   * Unconfirmed, rejected, suppressed, or unattempted notifications are never marked `"delivered"`.
   */
  async recordNotificationDelivery(
    id: string,
    delivery: WatchNotificationDeliveryRecord,
  ): Promise<Commitment | undefined> {
    const target = this.commitments.find((c) => c.id === id);
    if (!target) return undefined;
    const draft = copyOf(target);
    applyDeliveryFields(draft, delivery);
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
